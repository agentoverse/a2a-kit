"""Guarantees 5 (duplicates), 6 (waiting) and 7 (cancel)."""

import asyncio
import inspect
import time
import unittest
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

from google.protobuf.json_format import ParseDict
from script import Case
from support import SECONDS, answer, logs, params, runtime, state, until


class Duplicates(Case):
    def test_every_way_of_sending_works_once(self):
        agent = self.agent()
        for text in ("sleep 0.3", "quick", "ask x"):
            for now in (True, False):
                with self.subTest(text, now=now), ThreadPoolExecutor(8) as pool:
                    self.script.calls.clear()
                    message = {"messageId": f"{text}-{now}"}
                    sends = [pool.submit(agent.send, text, now if i % 2 else not now, **message) for i in range(8)]
                    tasks = [send.result() for send in sends]
                    self.assertEqual(len({task["id"] for task in tasks}), 1)
                    self.assertEqual(self.script.calls[text], 1)
                    final = "INPUT_REQUIRED" if "ask" in text else "COMPLETED"
                    self.assertEqual([state(t) for i, t in enumerate(tasks) if bool(i % 2) != now], [final] * 4)
                    self.assertEqual(state(agent.send(text, **message)), final)  # after the end
                    self.assertEqual(self.script.calls[text], 1)

    def test_streams(self):
        agent = self.agent()

        def stream(_):
            with agent.events("SendStreamingMessage", params("stream 15", messageId="s")) as events:
                return list(events)

        with ThreadPoolExecutor(5) as pool:
            streams = list(pool.map(stream, range(5)))
        streams.append(stream(0))
        self.assertEqual(self.script.calls["stream 15"], 1)
        self.assertEqual(len({events[0]["task"]["id"] for events in streams}), 1)
        for events in streams:
            last = events[-1].get("statusUpdate") or events[-1]["task"]
            self.assertEqual((state(last), answer(last)), ("COMPLETED", "".join(f"{i} " for i in range(15))))
        self.assertEqual(agent.send("stream 15", messageId="s")["id"], streams[0][0]["task"]["id"])

    def test_different_content(self):
        agent = self.agent()
        first = agent.send("a", messageId="m", contextId="c")
        for text, fields in (("b", {"contextId": "c"}), ("a", {"contextId": "d"}), ("a", {})):
            self.assertEqual(agent.send(text, messageId="m", **fields)["code"], -32602)
        for trace in ({"metadata": {"trace": "2"}}, {"request_metadata": {"trace": "3"}}):
            self.assertEqual(agent.send("a", messageId="m", contextId="c", **trace)["id"], first["id"])
        self.assertEqual(sum(self.script.calls.values()), 1)

    def test_an_answer_to_a_question_counts_once(self):
        agent = self.agent()
        task = agent.send("ask x")
        reply = {"taskId": task["id"], "contextId": task["contextId"], "messageId": "answer"}
        with ThreadPoolExecutor(6) as pool:
            tasks = list(pool.map(lambda _: agent.send("blue", **reply), range(6)))
        self.assertEqual({(t["id"], answer(t)) for t in tasks}, {(task["id"], "x + blue")})
        self.assertEqual(self.script.calls["blue"], 1)

    def test_a_repeated_answer_never_returns_the_old_question(self):
        agent = self.agent()
        with ThreadPoolExecutor(6) as pool:
            for i in range(10):
                task = agent.send("ask x")
                reply = {"now": True, "taskId": task["id"], "messageId": f"answer-{i}"}
                states = {state(t) for t in pool.map(lambda _: agent.send("blue", **reply), range(6))}
                self.assertLessEqual(states, {"WORKING", "COMPLETED"})

    def test_a_refused_message_can_be_sent_again(self):
        agent = self.agent()
        self.assertEqual(agent.send("a", messageId="m", taskId="none")["code"], -32001)
        self.assertEqual(state(agent.send("a", messageId="m")), "COMPLETED")

    def test_every_repeat_waits_as_it_asks(self):
        agent = self.agent()
        first = agent.send("hold", now=True, messageId="m")
        with ThreadPoolExecutor(2) as pool:
            plain = pool.submit(agent.send, "hold", messageId="m")
            for _ in range(3):
                self.assertIn(state(agent.send("hold", now=True, messageId="m")), ("SUBMITTED", "WORKING"))
            self.assertFalse(plain.done())
            self.script.gate.set()
            self.assertEqual((plain.result()["id"], state(plain.result())), (first["id"], "COMPLETED"))
        self.assertEqual(self.script.calls["hold"], 1)

    def test_a_refused_stream_leaves_no_claim(self):
        agent = self.agent()
        done = agent.send("a")
        for wrong in (
            {"taskId": "none"},
            {"taskId": done["id"]},
            {"taskId": agent.send("ask x")["id"], "contextId": "c"},
        ):
            for method in ("SendStreamingMessage", "SendMessage", "SendStreamingMessage"):
                self.assertIn("error", agent.rpc(method, params("a", messageId="m", **wrong)))
        # Refused by the SDK, after the claim.
        request = params("a", messageId="m")
        request["configuration"]["historyLength"] = -1
        for method in ("SendStreamingMessage", "SendMessage", "SendStreamingMessage"):
            self.assertIn("error", agent.rpc(method, request))
        self.assertFalse(agent.a2a.engine.runs)
        self.assertEqual(state(agent.send("a", messageId="m")), "COMPLETED")

    def loop(self, agent):
        """The event loop of the server."""
        agent.send("loop")
        return self.script.turns[-1]._run.loop

    def test_a_request_that_ends_before_the_work_begins_leaves_no_claim(self):
        agent = self.agent()
        handler, caller = agent.a2a.handler, agent.a2a.engine.callers["anonymous"]
        setup, reached = handler._setup_active_task, asyncio.Event()

        async def slow_setup(*arguments):
            reached.set()
            await asyncio.sleep(0.1)
            return await setup(*arguments)

        async def hang_up(method):
            request = ParseDict(params(method, messageId=method), runtime.SendMessageRequest())
            context = runtime.ServerCallContext(user=caller)
            reached.clear()
            handler._setup_active_task = slow_setup
            call = getattr(handler, method)(request, context)
            work = asyncio.ensure_future(call if inspect.iscoroutine(call) else anext(call))
            await reached.wait()
            work.cancel()
            await asyncio.wait({work})
            handler._setup_active_task = setup

        for method in ("on_message_send_stream", "on_message_send"):
            with self.subTest(method):
                asyncio.run_coroutine_threadsafe(hang_up(method), self.loop(agent)).result(SECONDS)
                self.assertEqual(answer(agent.send(method, messageId=method)), f"did {method}")
                self.assertEqual(self.script.calls[method], 1)
        self.assertFalse(agent.a2a.engine.runs)

    def test_bounded(self):
        agent = self.agent(A2A_KEEP_MAX=5)
        old, runtime.MAX_SEEN = runtime.MAX_SEEN, 10
        self.addCleanup(setattr, runtime, "MAX_SEEN", old)
        running = agent.send("hold", now=True, messageId="running")
        first = agent.send("a", messageId="first")
        for _ in range(6):
            agent.send("b")
        self.assertEqual(agent.get(first)["code"], -32001)  # only 5 finished tasks are kept
        self.assertEqual(agent.send("a", messageId="first")["code"], -32001)  # but it is not done again
        self.assertEqual(self.script.calls["a"], 1)
        for _ in range(12):
            agent.send("b")
        self.assertLessEqual(len(agent.a2a.handler._active_task_registry._active_tasks), 3)
        self.assertEqual(state(agent.send("a", messageId="first")), "COMPLETED")  # forgotten: a new request
        self.assertEqual(agent.send("hold", now=True, messageId="running")["id"], running["id"])
        self.script.gate.set()
        self.assertEqual(state(agent.wait(running, "COMPLETED")), "COMPLETED")


class Waiting(Case):
    def test_now_or_wait(self):
        agent = self.agent()
        task = agent.send("hold", now=True)
        self.assertIn(state(task), ("SUBMITTED", "WORKING"))
        with ThreadPoolExecutor(1) as pool:
            plain = pool.submit(agent.send, "hold")
            until(lambda: self.script.running == 2)
            self.assertFalse(plain.done())
            self.script.gate.set()
            self.assertEqual(state(plain.result()), "COMPLETED")
        agent.wait(task, "COMPLETED")

    def test_the_stream_of_an_answer_begins_with_the_task(self):
        agent = self.agent()
        with agent.events("SendStreamingMessage", params("blue", taskId=agent.send("ask x")["id"])) as events:
            events = list(events)
        self.assertEqual(state(events[0]["task"]), "WORKING")
        self.assertEqual(answer(events[-1]["statusUpdate"]), "x + blue")

    def test_hanging_up_does_not_stop_the_work(self):
        agent = self.agent()
        with self.assertRaises(TimeoutError):
            agent.rpc("SendMessage", params("hold", messageId="gone"), timeout=0.5)
        with agent.events("SendStreamingMessage", params("hold on")) as events:
            task = next(events)["task"]
        self.script.gate.set()
        self.assertEqual(state(agent.wait(task, "COMPLETED")), "COMPLETED")
        self.assertEqual(state(agent.send("hold", messageId="gone")), "COMPLETED")
        self.assertEqual(self.script.calls["hold"], 1)


class Cancel(Case):
    def test_work_stops_and_stays_stopped(self):
        agent = self.agent()
        for text in ("hold", "thread"):
            with self.subTest(text):
                task = agent.send(text, now=True)
                until(lambda: self.script.running)
                self.assertEqual(state(agent.cancel(task)), "CANCELED")
                self.assertEqual(self.script.running, 0)  # it had stopped before the answer came
        self.script.gate.set()
        time.sleep(0.1)
        self.assertEqual((state(agent.get(task)), self.script.late), ("CANCELED", []))
        self.assertEqual(agent.cancel(task)["code"], -32002)  # it has ended

    def test_everybody_who_waits_hears_of_it(self):
        agent = self.agent()
        with ThreadPoolExecutor(4) as pool:
            blocked = pool.submit(agent.send, "hold", messageId="m")
            until(lambda: self.script.running)
            again = pool.submit(agent.send, "hold", messageId="m")
            task = agent.send("hold", now=True, messageId="m")
            with agent.events("SubscribeToTask", {"id": task["id"]}) as events:
                next(events)
                cancels = [pool.submit(agent.cancel, task) for _ in range(2)]
                self.assertEqual(state(list(events)[-1]["statusUpdate"]), "CANCELED")
            for reply in (blocked, again):
                self.assertEqual(state(reply.result()), "CANCELED")
            outcomes = [c.result() for c in cancels]
            self.assertTrue(all(o.get("code") == -32002 or state(o) == "CANCELED" for o in outcomes), outcomes)

    def test_work_that_ignores_the_signal(self):
        old, runtime.STOP_SECONDS = runtime.STOP_SECONDS, 0.4
        self.addCleanup(setattr, runtime, "STOP_SECONDS", old)
        agent = self.agent()
        task = agent.send("stubborn", now=True, contextId="c")
        until(lambda: self.script.running)
        with logs() as records:
            self.assertEqual(state(agent.cancel(task)), "CANCELED")
        self.assertTrue(any("ignores the cancel" in record for record in records))
        next_one = agent.send("x", now=True, contextId="c")  # waits until the old work is really over
        self.assertEqual((state(agent.get(next_one)), self.script.calls["x"]), ("SUBMITTED", 0))
        self.script.gate.set()
        agent.wait(next_one, "COMPLETED")
        self.assertEqual(self.script.late, [task["id"]])
        self.assertEqual(state(agent.get(task)), "CANCELED")
        self.assertNotIn("still here", str(agent.get(task)))

    def test_an_open_question(self):
        agent = self.agent()
        task = agent.send("ask x")
        self.assertEqual(state(agent.cancel(task)), "CANCELED")
        self.assertEqual(agent.send("blue", taskId=task["id"])["code"], -32004)
        self.assertFalse(agent.a2a.engine.runs)
        caller = self.script.turns[0]._run.caller
        self.assertFalse(caller.parked)

    def test_an_answer_and_a_cancel_at_the_same_moment(self):
        agent = self.agent()
        with ThreadPoolExecutor(6) as pool:
            for i in range(60):
                task = agent.send("ask x")
                sends = [lambda: agent.cancel(task), lambda: agent.send("blue", now=i % 2 == 0, taskId=task["id"])]
                for reply in pool.map(lambda send: send(), sends[:: 1 if i % 3 else -1]):
                    self.assertIn(reply.get("code"), (None, -32002, -32004), reply)
                agent.wait(task, "CANCELED", "COMPLETED")
        time.sleep(0.1)
        self.assertFalse(agent.a2a.handler._active_task_registry._active_tasks)
        self.assertFalse(agent.a2a.engine.runs)

    def test_a_flood_of_progress_does_not_hold_up_a_cancel(self):
        agent = self.agent()
        task = agent.send("flood", now=True)
        time.sleep(0.6)
        self.assertEqual(state(agent.cancel(task)), "CANCELED")
        self.assertLess(len(agent.get(task)["history"]), 10)

    def test_a_waiting_turn_is_cancelled_at_once(self):
        agent = self.agent(A2A_MAX_RUNNING=2)
        first = agent.send("hold", now=True, contextId="c")
        question = agent.send("ask x", contextId="d")
        second = agent.send("hold", now=True, contextId="d")
        waiting = [
            agent.send("count", now=True, contextId="c"),  # for its conversation
            agent.send("count", now=True),  # for a free place
            agent.send("blue", now=True, taskId=question["id"]),  # an answer
        ]
        for task in waiting:
            self.assertEqual(state(agent.cancel(task)), "CANCELED")
        self.assertEqual((state(agent.get(first)), state(agent.get(second))), ("WORKING", "WORKING"))
        self.script.gate.set()
        agent.wait(first, "COMPLETED")
        self.assertEqual(self.script.calls["count"] + self.script.calls["blue"], 0)

    def test_cancel_at_any_moment(self):
        agent = self.agent()

        def once(i):
            task = agent.send(("ask x", "sleep 0.02", "stream 3")[i % 3], now=True)
            time.sleep(i % 7 / 100)
            reply = agent.cancel(task)
            self.assertNotIn(reply.get("code"), (-32603, -32602), reply)
            end = agent.wait(task, "CANCELED", "COMPLETED")
            time.sleep(0.05)
            self.assertEqual(state(agent.get(task)), state(end))
            return state(end)

        with ThreadPoolExecutor(6) as pool:
            ends = Counter(pool.map(once, range(60)))
        self.assertGreater(ends["CANCELED"], 0)
        self.assertFalse(agent.a2a.engine.runs)


if __name__ == "__main__":
    unittest.main()
