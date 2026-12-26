"""Sessions: turn.session(), turn.drop_session(), what is forgotten, and what is closed."""

import asyncio
import contextlib
import gc
import os
import random
import sys
import threading
import time
import unittest
import weakref
from concurrent.futures import ThreadPoolExecutor

from support import SECONDS, Agent, Test, answer, logs, params, runtime, state, until
from a2a_runtime import ask, done, failed, start_command

TWO = {"A2A_API_KEYS": "ann:key-ann,bob:key-bob"}
NOTE = f"\n\n{runtime.FORGOTTEN}"


class Live:
    """A session that sees when it is misused."""

    all: list = []
    lock = threading.Lock()

    def __init__(self, name=""):
        self.name, self.lines, self.closed, self.working, self.alive = name, [], 0, False, True
        self.wrong = []
        with Live.lock:
            Live.all.append(self)

    async def say(self, line, seconds=0.0):
        if self.closed or self.working:
            self.wrong.append("used after close()" if self.closed else "two turns at once")
        self.working = True
        try:
            await asyncio.sleep(seconds)
            self.lines.append(line)
            return " ".join(self.lines)
        finally:
            self.working = False

    def close(self):
        if self.working:
            self.wrong.append("closed while it worked")
        self.closed += 1


class Sessions(Test):
    def setUp(self):
        Live.all = []
        self.gate = threading.Event()

    def agent(self, handle=None, **env):
        agent = Agent(handle or self.handle, **env)
        agent.__enter__()
        self.addCleanup(self.check_all_closed)
        self.addCleanup(agent.__exit__)
        self.addCleanup(self.gate.set)
        return agent

    def check_all_closed(self):
        for live in Live.all:
            self.assertEqual((live.name, live.closed, live.wrong), (live.name, 1, []))

    async def handle(self, turn):
        """hold: works until the gate opens; ask: asks; crash, drop: end the session; else: says all lines so far."""
        if turn.text == "without":
            return done("without")
        session = await turn.session(lambda: Live(turn.context_id), idle_seconds=60)
        if turn.text == "hold":
            while not self.gate.is_set():
                await session.say("hold", 0.005)
            return done("held")
        if turn.text == "ask":
            await session.say("ask")
            return ask("Sure?", state=session)
        if turn.text == "crash":
            turn.drop_session()
            return failed("It crashed.")
        return done(await session.say(turn.text))

    def open(self):
        return [live.name for live in Live.all if not live.closed]

    def test_one_for_each_caller_and_conversation(self):
        agent = self.agent(**TWO)
        for key in ("key-ann", "key-bob"):
            self.assertEqual(answer(agent.send("a", key=key, contextId="c")), "a")
            self.assertEqual(answer(agent.send("b", key=key, contextId="c")), "a b")
            self.assertEqual(answer(agent.send("a", key=key, contextId="d")), "a")
        self.assertEqual(self.open(), ["c", "d", "c", "d"])

    def test_every_way_to_open(self):
        opened = []

        def plain():
            opened.append(threading.current_thread() is not turns[0])
            return Live()

        async def on_the_loop():
            return Live(asyncio.get_running_loop().__class__.__name__)

        async def broken():
            raise RuntimeError("secret")

        ways = {"class": Live, "plain": plain, "async": on_the_loop, "lambda": lambda: on_the_loop()}
        turns = []

        async def handle(turn):
            turns[:] = [threading.current_thread()]
            if turn.text == "broken":
                return done(await turn.session(broken))
            if turn.text == "nothing":
                return done(await turn.session(lambda: None))
            both = await asyncio.gather(turn.session(ways[turn.text]), turn.session(ways[turn.text]))
            return done(str(both[0] is both[1]))

        agent = self.agent(handle, A2A_MAX_SESSIONS=4)
        for text in ("broken", "nothing"):
            for _ in range(5):  # more than there are places: a failed open() takes none
                self.assertEqual(state(agent.send(text)), "FAILED")
        for text in ways:
            self.assertEqual(answer(agent.send(text)), "True", text)
        self.assertEqual((len(Live.all), opened), (4, [True]))

    def test_from_a_thread(self):
        def blocking(turn, session):
            with self.assertRaisesRegex(RuntimeError, "async def"):
                turn.session(Live)
            turn.drop_session()
            return session.name

        async def handle(turn):
            session = await turn.session(lambda: Live("x"))
            return done(await turn.in_thread(blocking, turn, session))

        agent = self.agent(handle)
        self.assertEqual(answer(agent.send("x")), "x")
        until(lambda: Live.all[0].closed)

    def test_many_conversations_against_the_cap(self):
        agent = self.agent(A2A_MAX_SESSIONS=3)
        for i in (0, 1, 2, 0):
            agent.send("a", contextId=f"c{i}")
        agent.send("a", contextId="c3")  # c1 is unused for the longest time, although c0 is the oldest
        self.assertEqual(sorted(self.open()), ["c0", "c2", "c3"])
        for i in range(30):
            agent.send("a", contextId=f"many {i}")
            self.assertEqual(len(self.open()), 3)
        with ThreadPoolExecutor(8) as pool:
            tasks = list(pool.map(lambda i: agent.send("a", contextId=f"parallel {i}"), range(40)))
        self.assertLessEqual({state(t) for t in tasks}, {"COMPLETED", "REJECTED"})
        self.assertLessEqual(len(self.open()), 3)
        self.assertEqual(answer(agent.send("b", contextId="c0")), "b" + NOTE)
        self.assertEqual(answer(agent.send("c", contextId="c0")), "b c")  # it is said once

    def test_a_busy_session_is_never_closed(self):
        agent = self.agent(A2A_MAX_SESSIONS=2)
        tasks = [agent.send("hold", now=True, contextId=c) for c in "ab"]
        until(lambda: len(Live.all) == 2)
        for _ in range(5):
            refused = agent.send("x")
            self.assertEqual((state(refused), "Too many conversations" in answer(refused)), ("REJECTED", True))
        self.assertEqual(self.open(), ["a", "b"])
        self.gate.set()
        for task in tasks:
            agent.wait(task, "COMPLETED")
        self.assertEqual(state(agent.send("x")), "COMPLETED")

    def test_only_an_own_question_makes_room(self):
        agent = self.agent(A2A_MAX_SESSIONS=4, **TWO)  # a share of 2 for each
        for c in "xyz":
            agent.send("a", key="key-ann", contextId=c)  # more than her share, but they only rest
        first, second = (agent.send("ask", key="key-ann", contextId=c) for c in "ab")
        bobs = [agent.send("ask", key="key-bob", contextId=c) for c in "cd"]
        self.assertEqual(self.open(), ["a", "b", "c", "d"])
        third = agent.send("ask", key="key-ann", contextId="e")
        self.assertEqual(self.open(), ["b", "c", "d", "e"])
        ended = agent.get(first, key="key-ann")
        self.assertEqual((state(ended), "too many" in answer(ended)), ("CANCELED", True))
        for task, key in ((second, "key-ann"), (third, "key-ann"), (bobs[0], "key-bob"), (bobs[1], "key-bob")):
            self.assertEqual(state(agent.get(task, key=key)), "INPUT_REQUIRED")
            self.assertEqual(answer(agent.send("yes", key=key, taskId=task["id"])), "ask yes")

    def test_the_open_questions_of_one_caller_take_only_its_share(self):
        agent = self.agent(A2A_MAX_SESSIONS=9, **TWO)  # a share of 4 for each
        asked = [agent.send("ask", key="key-ann", contextId=c) for c in "abcdef"]
        for task in asked[:2]:
            until(lambda t=task: state(agent.get(t, key="key-ann")) == "CANCELED")
        until(lambda: self.open() == list("cdef"))
        for task in asked[2:]:
            self.assertEqual(answer(agent.send("yes", key="key-ann", taskId=task["id"])), "ask yes")

    def test_the_same_when_all_are_asked_at_once(self):
        together = threading.Barrier(8)

        async def handle(turn):
            await turn.session(lambda: Live(turn.context_id))
            if turn.text == "ask":
                await turn.in_thread(together.wait, SECONDS)
                return ask("Sure?")
            return done("x")

        agent = self.agent(handle, A2A_MAX_SESSIONS=8, A2A_MAX_RUNNING=9, **TWO)  # a share of 4 for each
        for _ in range(3):
            with ThreadPoolExecutor(8) as pool:
                list(pool.map(lambda _: agent.send("ask", key="key-ann"), range(8)))
        until(lambda: len(self.open()) == 4)
        self.assertEqual(state(agent.send("x", key="key-bob")), "COMPLETED")

    def test_one_caller_cannot_push_out_another(self):
        agent = self.agent(A2A_MAX_SESSIONS=4, **TWO)
        agent.send("a", key="key-bob", contextId="bob")
        for i in range(10):
            agent.send("a", key="key-ann", contextId=f"ann {i}")
        self.assertEqual(answer(agent.send("b", key="key-bob", contextId="bob")), "a b")

    def test_idle(self):
        async def handle(turn):
            session = await turn.session(lambda: Live(turn.context_id), idle_seconds=0.3)
            return ask("?", session) if turn.text == "ask" else done(await session.say(turn.text))

        agent = self.agent(handle)
        agent.send("a", contextId="a")
        task = agent.send("ask", contextId="b")
        until(lambda: not self.open())
        self.assertEqual(answer(agent.wait(task, "CANCELED")), runtime.UNANSWERED)
        self.assertEqual(answer(agent.send("b", contextId="a")), "b" + NOTE)

    def test_dropped_after_a_cancel_or_a_crash(self):
        async def handle(turn):
            try:
                return await self.handle(turn)
            except asyncio.CancelledError:
                await turn.drop_session()
                raise

        agent = self.agent(handle)
        for i, text in enumerate(("hold", "crash")):
            agent.send("a", contextId=text)
            task = agent.send(text, now=True, contextId=text)
            if text == "hold":
                until(lambda: Live.all[-1].working)
                self.assertEqual(state(agent.cancel(task)), "CANCELED")
                self.assertTrue(Live.all[-1].closed)  # before the answer came
            agent.wait(task, "CANCELED", "FAILED")
            self.assertEqual(answer(agent.send("without", contextId=text)), "without" + NOTE)
            self.assertEqual(answer(agent.send("b", contextId=text)), "b", i)
        agent.send("crash", contextId="new")  # the first message of a conversation: also lost
        self.assertEqual(answer(agent.send("b", contextId="new")), "b" + NOTE)

    def test_a_dead_one_is_replaced(self):
        agent = self.agent()
        agent.send("a", contextId="c")
        Live.all[0].alive = False
        self.assertEqual(answer(agent.send("b", contextId="c")), "b" + NOTE)
        Live.all[1].alive = lambda: False
        self.assertEqual(answer(agent.send("c", contextId="c")), "c" + NOTE)
        Live.all[2].alive = lambda: 1 / 0  # else no message of this conversation would get through again
        self.assertEqual(answer(agent.send("d", contextId="c")), "d" + NOTE)

    def test_a_new_one_waits_until_the_old_one_is_closed(self):
        busy, wrong = set(), []

        class Folder:
            def __init__(self, name):
                wrong.extend(busy & {name})
                self.name = name
                busy.add(name)

            async def close(self):
                await asyncio.sleep(0.5)
                busy.discard(self.name)

        async def handle(turn):
            await turn.session(lambda: Folder(turn.context_id))
            return done("x")

        for limit in ("A2A_KEEP_MAX", "A2A_MAX_SESSIONS"):  # the conversation goes, or only its session
            agent = self.agent(handle, **{limit: 1})
            for c in "aba":
                agent.send("x", contextId=c)
            agent.__exit__()
            self.assertEqual((wrong, busy, agent.a2a.engine.callers["anonymous"].closing), ([], set(), {}))

    def test_a_retry_in_the_first_turn_forgets_nothing(self):
        async def handle(turn):
            await turn.session(Live)
            turn.drop_session()
            return done(await (await turn.session(Live)).say(turn.text))

        agent = self.agent(handle)
        self.assertEqual(answer(agent.send("a", contextId="c")), "a")
        self.assertEqual(answer(agent.send("b", contextId="c")), "b" + NOTE)

    def test_the_agent_says_it_itself(self):
        async def handle(turn):
            before = turn.conversation.forgotten
            session = await turn.session(Live)
            if turn.text == "stream":
                turn.stream("one ")
                await asyncio.sleep(0.1)
                turn.stream("two")
                return done()
            if turn.text == "ask":
                return ask("Sure?", session)
            if turn.text == "quiet":
                return done("quiet")
            return done(f"{before} {turn.conversation.forgotten} {turn.conversation.is_new}")

        agent = self.agent(handle)

        def die():
            Live.all[-1].alive = False

        self.assertEqual(answer(agent.send("a", contextId="c")), "False False True")
        die()
        self.assertEqual(answer(agent.send("a", contextId="c")), "False True True")
        self.assertEqual(answer(agent.send("a", contextId="c")), "False False True")
        die()
        with agent.events("SendStreamingMessage", params("stream", contextId="c")) as events:
            events = list(events)
        text = "".join(e["artifactUpdate"]["artifact"]["parts"][0]["text"] for e in events if "artifactUpdate" in e)
        self.assertEqual(text, "one two" + NOTE)
        self.assertEqual(answer(events[-1]["statusUpdate"]), text)
        die()
        self.assertEqual(answer(agent.send("quiet", contextId="c")), "quiet" + NOTE)
        die()
        task = agent.send("ask", contextId="c")
        self.assertEqual(answer(task), f"{NOTE.strip()}\n\nSure?")  # not after what the caller is asked to approve
        agent.cancel(task)

    def test_ids_of_forgotten_conversations_are_bounded(self):
        old, runtime.MAX_SEEN = runtime.MAX_SEEN, 5
        self.addCleanup(setattr, runtime, "MAX_SEEN", old)
        agent = self.agent(A2A_MAX_SESSIONS=1)
        for i in range(20):
            agent.send("a", contextId=f"c{i}")
        self.assertEqual(len(agent.a2a.engine.callers["anonymous"].forgotten), 5)
        self.assertEqual(answer(agent.send("b", contextId="c18")), "b" + NOTE)
        self.assertEqual(answer(agent.send("b", contextId="c0")), "b")

    def test_a_waiting_session_takes_only_the_answer(self):
        agent = self.agent()
        task = agent.send("ask", contextId="c")
        other = agent.send("yes", contextId="c")
        self.assertEqual((state(other), "still open" in answer(other)), ("REJECTED", True))
        self.assertEqual(Live.all[0].lines, ["ask"])
        self.assertEqual(answer(agent.send("yes", taskId=task["id"])), "ask yes")
        self.assertEqual(answer(agent.send("more", contextId="c")), "ask yes more")

    def test_a_dropped_question(self):
        told = []

        class Question:
            def __init__(self, fails):
                self.fails = fails

            async def close(self):
                await asyncio.sleep(0.05)
                told.append(self.fails)
                if self.fails:
                    raise RuntimeError("only for the log")

        async def handle(turn):
            session = await turn.session(lambda: Live(turn.context_id))
            states = {"session": session, "plain": "x", "own": Question(False), "own fails": Question(True)}
            return ask("?", states[turn.text]) if turn.text in states else done(await session.say(turn.text))

        agent = self.agent(handle)
        for text, stays in (("session", False), ("plain", False), ("own", True), ("own fails", False)):
            for end in ("cancel", "nobody there"):
                with self.subTest(text, end=end):
                    context = f"{text} {end}"
                    agent.send("a", contextId=context)
                    if end == "cancel":
                        self.assertEqual(state(agent.cancel(agent.send(text, contextId=context))), "CANCELED")
                    else:
                        nobody = {"agentoverse.non_interactive": True}
                        self.assertEqual(state(agent.send(text, contextId=context, metadata=nobody)), "FAILED")
                    self.assertEqual(answer(agent.send("b", contextId=context)), "a b" if stays else "b" + NOTE)
        self.assertEqual(told, [False, False, True, True])

    def test_an_answer_that_is_cancelled_in_the_queue(self):
        agent = self.agent(A2A_MAX_RUNNING=1)
        task = agent.send("ask", contextId="c")
        agent.send("hold", now=True)
        agent.send("yes", now=True, taskId=task["id"])
        self.assertEqual(state(agent.cancel(task)), "CANCELED")
        self.assertTrue(Live.all[0].closed)

    def test_values_of_a_conversation_are_closed(self):
        async def handle(turn):
            if not turn.conversation:
                live = Live(turn.context_id)
                turn.conversation.update(a=live, b=live)  # closed once, although it is there twice
                turn.conversation["c"] = "no close()"
            return done(turn.text)

        agent = self.agent(handle, A2A_KEEP_MAX=2)
        for c in "abc":
            agent.send("x", contextId=c)
        until(lambda: self.open() == ["b", "c"])
        self.assertEqual(answer(agent.send("x", contextId="a")), "x" + NOTE)
        agent.__exit__()
        self.assertEqual(self.open(), [])

    def test_nothing_of_a_dropped_conversation_stays_in_memory(self):
        class Thing:
            def close(self):
                pass

        things = []

        async def handle(turn):
            turn.conversation["history"] = Thing()
            session = await turn.session(Thing)
            things.extend(map(weakref.ref, (turn.conversation["history"], session)))
            if turn.text == "drop":
                await turn.drop_session()
            return done(turn.text)

        agent = self.agent(handle, A2A_KEEP_MAX=2, A2A_MAX_SESSIONS=2)
        for i in range(20):
            agent.send("drop" if i % 2 else "x")
        until(lambda: gc.collect() is not None and sum(thing() is not None for thing in things) <= 6)

    def test_old_state_goes_although_nobody_calls(self):
        old, runtime.SWEEP_SECONDS = runtime.SWEEP_SECONDS, 0.05
        self.addCleanup(setattr, runtime, "SWEEP_SECONDS", old)

        async def handle(turn):
            turn.conversation["x"] = Live()
            return ask("?", Live()) if turn.text == "ask" else done()

        agent = self.agent(handle, A2A_KEEP_SECONDS=1)
        agent.send("x")
        task = agent.send("ask")
        until(lambda: len(Live.all) == 3 and not self.open())
        agent.wait(task, "CANCELED")

    def test_a_close_that_hangs_or_fails(self):
        old, runtime.CLOSE_SECONDS = runtime.CLOSE_SECONDS, 0.3
        self.addCleanup(setattr, runtime, "CLOSE_SECONDS", old)
        never = threading.Event()
        self.addCleanup(never.set)

        async def hang():
            with contextlib.suppress(asyncio.CancelledError):  # it even ignores the first cancel
                await asyncio.sleep(SECONDS)
            await asyncio.sleep(SECONDS)

        async def fail():
            raise RuntimeError("only for the log")

        closes = {"hangs": hang, "blocks": never.wait, "fails": fail, "exits": sys.exit}

        class Bad:
            def __init__(self, close):
                self.close = close

        async def handle(turn):
            await turn.session(lambda: Bad(closes[turn.context_id.split()[0]]))
            return done("fine")

        with logs() as records, Agent(handle, A2A_MAX_SESSIONS=1) as agent:
            for i in range(2):
                for name in closes:
                    self.assertEqual(answer(agent.send("x", contextId=f"{name} {i}")), "fine")
            begun = time.monotonic()
        self.assertLess(time.monotonic() - begun, 5)
        said = "\n".join(records)
        self.assertEqual((said.count("did not end within"), said.count("of Bad failed")), (4, 4), said)

    def test_a_slow_open_that_is_cancelled(self):
        opened = threading.Event()

        def slow():
            opened.set()
            self.gate.wait(SECONDS)
            return Live("late")

        async def handle(turn):
            await turn.session(slow)
            return done("x")

        agent = self.agent(handle)
        task = agent.send("x", now=True)
        opened.wait(SECONDS)
        threading.Timer(0.1, self.gate.set).start()
        self.assertEqual(state(agent.cancel(task)), "CANCELED")
        until(lambda: Live.all and Live.all[0].closed)
        self.assertFalse(agent.a2a.engine.live)

    def test_a_program(self):
        code = "import sys\nfor line in sys.stdin: print(line.strip().upper(), len(sys.argv), flush=True)"

        async def handle(turn):
            program = await turn.session(lambda: start_command([sys.executable, "-c", code]))
            if turn.text == "kill":
                program.process.kill()
                await program.process.wait()
                return failed("killed")
            program.stdin.write(f"{turn.text}\n".encode())
            return done(f"{program.process.pid} {(await program.stdout.readline()).decode().strip()}")

        agent = self.agent(handle, A2A_MAX_SESSIONS=2)
        first, second = (answer(agent.send(text, contextId="c")).split() for text in ("a", "b"))
        self.assertEqual((first[1:], second[1:], first[0]), (["A", "1"], ["B", "1"], second[0]))
        agent.send("kill", contextId="c")
        self.assertIn(runtime.FORGOTTEN, answer(agent.send("a", contextId="c")))
        for c in "defg":
            agent.send("a", contextId=c)
        until(lambda: len(runtime._commands) == 2)
        agent.__exit__()
        self.assertFalse(runtime._commands)

    def test_no_program_is_left_behind(self):
        code = (
            "import subprocess, sys\n"
            "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)'])\n"
            "print(child.pid, flush=True)\n"
            "input()\n"
            "print('bye', flush=True)"
        )
        pids = []

        async def start(fails):
            program = await start_command([sys.executable, "-c", code])
            pids.extend((program.process.pid, int(await program.stdout.readline())))
            if fails:
                raise RuntimeError("no handshake")
            return program

        async def handle(turn):
            program = await turn.session(lambda: start(turn.text == "fails"))
            program.stdin.write(b"\n")
            # The child holds the output open. Without its end, the second line would never come.
            return done(f"{await program.stdout.readline()} {await program.stdout.readline()}")

        def running():
            for pid in pids:
                with contextlib.suppress(OSError):
                    os.kill(pid, 0)
                    yield pid

        agent = self.agent(handle)
        self.assertEqual(answer(agent.send("x")), "b'bye\\n' b''")
        until(lambda: not list(running()))
        self.assertEqual(state(agent.send("fails")), "FAILED")
        self.assertEqual(len(pids), 4)
        until(lambda: not list(running()) and not runtime._commands)

    def test_eviction_cancel_and_new_turns_at_the_same_time(self):
        async def handle(turn):
            session = await turn.session(lambda: Live(turn.context_id), idle_seconds=random.choice((0.01, 60)))
            try:
                await session.say(turn.text, random.random() / 50)
            except asyncio.CancelledError:
                if random.random() < 0.7:
                    turn.drop_session()
                    return ask("?", session)  # too late, and with a session that is closed already
                raise
            if turn.text == "drop":
                turn.drop_session()
            return ask("?", session) if turn.text == "ask" else done("x")

        agent = self.agent(handle, A2A_MAX_SESSIONS=4, A2A_MAX_WAITING=1000, **TWO)
        most = []

        def once(i):
            key = "key-ann" if i % 3 else "key-bob"
            text = ("a", "ask", "drop", "ask", "a")[i % 5]
            task = agent.send(text, now=i % 2 == 0, key=key, contextId=f"c{i % 7}")
            most.append(len(agent.a2a.engine.live))
            if i % 4 == 0:
                agent.cancel(task, key=key)
            elif state(task) == "INPUT_REQUIRED" and i % 4 == 1:
                agent.send("yes", key=key, taskId=task["id"])
            return key, task

        with ThreadPoolExecutor(12) as pool:
            tasks = list(pool.map(once, range(400)))
        for key, task in tasks:
            until(lambda k=key, t=task: state(agent.get(t, key=k)) not in ("SUBMITTED", "WORKING"))
        self.assertLessEqual(max(most), 4)
        self.assertGreater(len(Live.all), 20)
        engine = agent.a2a.engine
        self.assertFalse(engine.runs)
        until(lambda: len(self.open()) == len(engine.live))
        with ThreadPoolExecutor(2) as pool:  # nobody is locked out in the end
            for key in ("key-ann", "key-bob"):
                self.assertEqual(state(pool.submit(agent.send, "a", key=key).result()), "COMPLETED")


if __name__ == "__main__":
    unittest.main()
