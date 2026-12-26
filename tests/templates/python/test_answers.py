"""Guarantee 8 (conversations and limits), and what callers get for each result of handle()."""

import asyncio
import base64
import json
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

from script import Case
from support import CARD, Agent, answer, as_written, logs, params, runtime, state, until
from a2a_runtime import File, ask, done, failed
from starlette.exceptions import HTTPException


class Conversations(Case):
    def test_memory_belongs_to_one_context(self):
        agent = self.agent()
        first = agent.send("count")
        self.assertEqual(answer(agent.send("count", contextId=first["contextId"])), "2")
        self.assertEqual(answer(agent.send("count")), "1")
        self.assertEqual(answer(agent.send("new", contextId=first["contextId"])), "False")

    def test_one_turn_at_a_time_and_others_in_parallel(self):
        agent = self.agent()
        with ThreadPoolExecutor(8) as pool:
            tasks = list(pool.map(lambda i: agent.send(f"note {i}", contextId="same"), range(8)))
        self.assertEqual(({state(t) for t in tasks}, self.script.most), ({"COMPLETED"}, 1))
        notes = answer(agent.send("note last", contextId="same")).split()
        self.assertEqual(sorted(notes), [*"01234567", "last"])  # nothing is lost
        tasks = [agent.send("hold", now=True) for _ in range(6)]
        until(lambda: self.script.running == 6)
        self.script.gate.set()
        for task in tasks:
            agent.wait(task, "COMPLETED")

    def test_old_ones_are_forgotten(self):
        agent = self.agent(A2A_KEEP_MAX=3)
        for i in (0, 1, 0, 2):
            agent.send("count", contextId=f"c{i}")
        agent.send("count", contextId="c3")  # full: c1 is the longest unused
        self.assertEqual(answer(agent.send("count", contextId="c0")), "3")  # full, but c0 is one of them
        self.assertEqual(answer(agent.send("new", contextId="c1")), f"True\n\n{runtime.FORGOTTEN}")
        self.assertEqual(answer(agent.send("new", contextId="c0")), "False")
        agent.send("count", contextId="c")
        self.time_passes(agent)
        self.assertEqual(answer(agent.send("new", contextId="c")), f"True\n\n{runtime.FORGOTTEN}")

    def time_passes(self, agent):
        """Now everything that is kept is too old."""
        caller = agent.a2a.engine.callers["anonymous"]
        for talk in caller.talks.values():
            talk.used -= 10**6
        for task_id, question in caller.parked.items():
            caller.parked[task_id] = question._replace(since=-(10**6))

    def test_questions(self):
        agent = self.agent()
        task = agent.send("ask x")
        self.assertEqual((state(task), answer(task)), ("INPUT_REQUIRED", "Which one?"))
        self.assertEqual(agent.send("blue", taskId=task["id"], contextId="other")["code"], -32602)
        reply = agent.send("blue", taskId=task["id"])  # the contextId may be left out
        self.assertEqual((answer(reply), reply["id"], reply["contextId"]), ("x + blue", task["id"], task["contextId"]))
        self.assertEqual(agent.send("blue", taskId=task["id"])["code"], -32004)
        refused = agent.send("ask x", metadata={"agentoverse.non_interactive": True})
        self.assertEqual(state(refused), "FAILED")
        self.assertIn("Which one?", answer(refused))
        old = agent.send("ask x")
        self.time_passes(agent)
        agent.send("x")
        self.assertEqual((state(agent.get(old)), answer(agent.get(old))[:12]), ("CANCELED", "The question"))

    def test_a_blank_answer_leaves_the_question_open(self):
        agent = self.agent()
        task = agent.send("ask x")
        for blank in ([{"text": ""}], [{"text": " \n\t"}], [{"text": ""}, {"text": " "}]):
            for method in ("SendMessage", "SendStreamingMessage"):
                error = agent.rpc(method, params("", parts=blank, taskId=task["id"], messageId="m"))["error"]
                self.assertEqual(error["code"], -32602)
                self.assertIn("empty", error["message"])
        self.assertEqual(state(agent.get(task)), "INPUT_REQUIRED")
        self.assertEqual(answer(agent.send("blue", taskId=task["id"], messageId="m")), "x + blue")

    def test_a_question_belongs_to_its_task(self):
        agent = self.agent()
        first = agent.send("ask x")
        context = {"contextId": first["contextId"]}
        other = agent.send("blue", **context)  # no taskId: a new task, not the answer
        self.assertNotEqual(other["id"], first["id"])
        self.assertEqual(answer(other), "did blue")
        second = agent.send("ask y", **context)
        self.assertEqual(state(agent.cancel(second)), "CANCELED")
        third = agent.send("ask z", **context)
        self.assertEqual(state(agent.get(first)), "INPUT_REQUIRED")
        self.assertEqual(answer(agent.send("red", taskId=third["id"], **context)), "z + red")
        self.assertEqual(answer(agent.send("green", taskId=first["id"], **context)), "x + green")

    def test_an_open_question_holds_nothing(self):
        agent = self.agent(A2A_MAX_RUNNING=1, A2A_MAX_WAITING=0)
        questions = [agent.send("ask x", contextId="c") for _ in range(3)]
        for context in ({}, {"contextId": "c"}):
            self.assertEqual(state(agent.send("x", **context)), "COMPLETED")
        self.assertEqual(answer(agent.send("blue", taskId=questions[1]["id"])), "x + blue")

    def test_the_state_of_a_dropped_question_is_closed(self):
        closed = []

        class Session:
            def __init__(self, name):
                self.name = name

            def close(self):
                closed.append(self.name)
                raise RuntimeError("only for the log")

        gate = threading.Event()

        def handle(turn):
            if turn.text == "hold":
                gate.wait(60)
            return done(turn.pending.name) if turn.pending else ask("?", Session(turn.text))

        with Agent(handle, A2A_KEEP_MAX=5) as agent:
            self.assertEqual(answer(agent.send("x", taskId=agent.send("answered")["id"])), "answered")
            agent.cancel(agent.send("cancelled"))
            agent.send("nobody there", metadata={"agentoverse.non_interactive": True})
            queued = agent.send("queued", contextId="c")
            agent.send("hold", now=True, contextId="c")
            agent.cancel(agent.send("x", now=True, taskId=queued["id"]))
            self.assertEqual(closed, ["cancelled", "nobody there", "queued"])
            gate.set()
            for i in range(6):
                agent.send(f"many {i}")
            self.assertGreater(len(closed), 3)  # too many
            self.assertEqual(len(agent.a2a.engine.callers["anonymous"].parked), 5)
        self.assertEqual(
            sorted(closed), ["cancelled", "hold", *(f"many {i}" for i in range(6)), "nobody there", "queued"]
        )

    def test_only_a_clear_yes_approves(self):
        agent = self.agent(A2A_API_KEY="key-one")
        for says in ("yes", " Yes.", "Y", "APPROVE", "approved!\n"):
            self.assertEqual(answer(agent.send(says, taskId=agent.send("delete")["id"])), "deleted", says)
        task = agent.send("delete")
        no = ("no", "ok", "yes please delete only a", "yes\nno", "not yes", "ye", "yes?", "sure", "0", "ye\u017f", "ja")
        for says in no:
            self.assertEqual(state(agent.send(says, taskId=task["id"])), "INPUT_REQUIRED", says)
        self.assertEqual(answer(agent.send("yes", contextId=task["contextId"])), "did yes")  # answers no question
        self.assertEqual(state(agent.get(task)), "INPUT_REQUIRED")
        turn = self.script.turns[0]
        turn.text, turn.pending = "yes", "delete all"
        self.assertTrue(runtime.approved(turn))
        turn.pending = None
        self.assertFalse(runtime.approved(turn))
        turn.pending = "delete all"
        turn.parts = [runtime.Data({"but": "not all"})]
        self.assertFalse(runtime.approved(turn))

    def test_an_answered_question_is_not_ended_while_it_waits(self):
        agent = self.agent(A2A_KEEP_MAX=2)
        task = agent.send("ask x", contextId="c")
        agent.send("hold", now=True, contextId="c")
        agent.send("blue", now=True, taskId=task["id"])  # waits for its turn in the conversation
        agent.send("ask y")  # the second open question: the oldest one would have to go
        with agent.events("SubscribeToTask", {"id": task["id"]}) as events:
            next(events)
            agent.send("x", now=True)
            self.script.gate.set()
            self.assertEqual(state(list(events)[-1]["statusUpdate"]), "COMPLETED")

    def test_a_working_task_takes_no_message(self):
        agent = self.agent()
        task = agent.send("hold", now=True)
        self.assertEqual(agent.send("more", taskId=task["id"])["code"], -32004)


class Limits(Case):
    def test_running_and_waiting(self):
        agent = self.agent(A2A_MAX_RUNNING=2, A2A_MAX_WAITING=1)
        tasks = [agent.send("hold", now=True) for _ in range(3)]
        full = agent.send("x", messageId="m")
        self.assertEqual(full["code"], -32603)
        self.assertIn("busy", full["message"])
        self.assertEqual(state(agent.get(tasks[2])), "SUBMITTED")
        self.script.gate.set()
        for task in tasks:
            agent.wait(task, "COMPLETED")
        self.assertEqual(self.script.most, 2)
        self.assertEqual(state(agent.send("x", messageId="m")), "COMPLETED")

    def test_one_caller_cannot_take_the_last_place(self):
        agent = self.agent(A2A_MAX_RUNNING=4, A2A_MAX_WAITING=3, A2A_API_KEYS="ann:key-ann,bob:key-bob")
        tasks = [agent.send("hold", now=True, key="key-ann") for _ in range(6)]
        self.assertIn("busy", agent.send("hold", key="key-ann")["message"])
        self.assertEqual(state(agent.send("x", key="key-bob")), "COMPLETED")
        self.assertEqual(state(agent.get(tasks[3], key="key-ann")), "SUBMITTED")
        self.script.gate.set()
        for task in tasks:
            until(lambda t=task: state(agent.get(t, key="key-ann")) == "COMPLETED")

    def test_large_tasks_do_not_fill_the_memory(self):
        old, runtime.KEEP_BYTES = runtime.KEEP_BYTES, 100_000
        self.addCleanup(setattr, runtime, "KEEP_BYTES", old)
        agent = self.agent()
        done = [agent.send("x " + "y" * 15_000) for _ in range(6)]  # its text is three times in a task
        self.assertEqual([state(agent.get(task)) for task in done[-2:]], ["COMPLETED"] * 2)
        self.assertEqual(agent.get(done[0])["code"], -32001)
        asked = [agent.send("ask " + "y" * 30_000) for _ in range(6)]
        self.assertEqual(state(agent.get(asked[-1])), "INPUT_REQUIRED")
        self.assertLess(len(self.script.turns[0]._run.caller.parked), 6)
        big = agent.send("x " + "y" * 200_000)  # larger than the limit: the newest task is kept
        self.assertEqual(state(agent.get(big)), "COMPLETED")

    def test_time_limit(self):
        agent = self.agent(A2A_TASK_SECONDS=1)
        for text in ("hold", "thread"):
            task = agent.send(text)
            self.assertEqual(state(task), "FAILED")
            self.assertIn("time limit of 1 seconds", answer(task))
        self.assertEqual(self.script.late, [])


class Answers(Case):
    def test_states_and_text(self):
        agent = self.agent()
        for text, wanted, says in (
            ("x", "COMPLETED", "did x"),
            ("failed", "FAILED", "The printer is on fire."),
            ("rejected", "REJECTED", "Not my job."),
            ("crash", "FAILED", runtime.GENERIC_FAILURE),
            ("exit", "FAILED", runtime.GENERIC_FAILURE),
            ("none", "FAILED", runtime.GENERIC_FAILURE),
        ):
            with self.subTest(text), logs() as records:
                task = agent.send(text)
                self.assertEqual((state(task), answer(task)), (wanted, says))
                self.assertNotIn("secret", str(task))
                self.assertEqual("secret" in "".join(records), text == "crash")

    def test_files_and_data(self):
        task = self.agent().send("files")
        text, first, second, data = task["artifacts"][0]["parts"]
        self.assertEqual(text["text"], answer(task))
        self.assertIn('"n"', answer(task))  # never empty
        self.assertEqual(base64.b64decode(first["raw"]), b"abc")
        self.assertEqual((first["filename"], first["mediaType"]), ("a.txt", "text/plain"))
        self.assertEqual((second["mediaType"], data["data"]), ("application/octet-stream", {"n": [1, None]}))

    def test_files_and_data_with_a_question(self):
        async def handle(turn):
            if turn.pending:
                return done(turn.pending)
            await turn.stream("thinking")
            await asyncio.sleep(0.1)
            return ask("Is this right?", "state", files=[File("a.txt", b"abc")], data={"n": 1})

        with Agent(handle) as agent:
            with agent.events("SendStreamingMessage", params("x")) as events:
                task = next(events)["task"]
                for event in events:
                    if "statusUpdate" in event and state(event["statusUpdate"]) == "INPUT_REQUIRED":
                        break
            for asked, wanted in (
                (agent.get(task), "INPUT_REQUIRED"),
                (agent.send("x"), "INPUT_REQUIRED"),
                (agent.send("x", metadata={"agentoverse.non_interactive": True}), "FAILED"),  # it is not lost
            ):
                self.assertEqual(state(asked), wanted)
                [[file, data]] = [artifact["parts"] for artifact in asked["artifacts"]]
                self.assertEqual((base64.b64decode(file["raw"]), file["filename"]), (b"abc", "a.txt"))
                self.assertEqual(data["data"], {"n": 1})
            answered = agent.send("yes", taskId=task["id"])
            self.assertEqual([a["name"] for a in answered["artifacts"]], ["files", "answer"])

    def test_the_failure_of_a_service_is_told_and_its_text_is_not(self):
        def error(name="Error", base=Exception, cause=None, **fields):
            error = type(name, (base,), {})("secret")
            error.__dict__.update(fields)
            error.__cause__ = cause
            return error

        busy, down, asks = "answered with HTTP 429. Try again", "answered with HTTP 503. Try again", "with HTTP 400."
        cases = {
            "openai": (error(status_code=429), busy),
            "google": (error(code=429, status="RESOURCE_EXHAUSTED"), busy),
            "requests": (error(response=SimpleNamespace(status_code=503)), down),
            "wrapped": (error(cause=error(cause=error(status_code=503))), down),
            "wrong": (error(status_code=400), asks),
            "silent": (error("APIConnectionError"), "did not answer"),
            "refused": (ConnectionRefusedError("secret"), "did not answer"),
            "own": (HTTPException(404, "secret"), "internal error (HTTP 404)."),
            "fine": (error(status_code=200), "internal error."),
            "text": (error(status_code="500"), "internal error."),
            "pipe": (BrokenPipeError("secret"), "internal error."),
        }

        def handle(turn):
            raise cases[turn.text][0]

        with Agent(handle) as agent, logs() as records:
            for text, (_, wanted) in cases.items():
                task = agent.send(text)
                self.assertEqual(state(task), "FAILED")
                self.assertIn(wanted, answer(task), text)
                self.assertNotIn("secret", answer(task))
        self.assertIn("secret", str(records))

    def test_another_text_than_the_streamed_one_is_reported(self):
        async def handle(turn):
            turn.stream("one ")
            turn.stream("two")
            return done(turn.text)

        with Agent(handle) as agent, logs() as records:
            agent.send("one two\n")
            self.assertNotIn("differs", str(records))
            self.assertEqual(agent.send("two")["artifacts"][0]["parts"], [{"text": "two"}])
            self.assertIn("differs", str(records))

    def test_data_that_cannot_be_sent(self):
        deep = 1
        for _ in range(40):
            deep = {"a": deep}

        async def handle(turn):
            return done("x", data={"nan": float("nan"), "deep": deep, "ok": (1, "a")}[turn.text])

        with Agent(handle) as agent:
            for text, wanted in (("nan", "FAILED"), ("deep", "FAILED"), ("ok", "COMPLETED")):
                task = agent.send(text)
                self.assertEqual(state(task), wanted)
                self.assertEqual(state(agent.get(task)), wanted)
        self.assertEqual(task["artifacts"][0]["parts"][1]["data"], [1, "a"])

    def test_whole_numbers_stay_whole_on_the_wire(self):
        data = {
            "n": 900,
            "deep": [{"x": [-3, 0, 2**53, 10**18]}],
            "real": [0.5, 1e-7, 1e300],
            "text": "1.0",
            "yes": True,
        }
        seen = []

        async def handle(turn):
            seen.append((turn.parts[0].value, turn.metadata["m"]))
            return done("x", data=data)

        def numbers(task):
            """All data of the task: the message in its history, and the answer."""
            parts = [part for item in (*task["history"], *task["artifacts"]) for part in item["parts"]]
            return [part["data"] for part in parts if "data" in part]

        with Agent(handle, card={**CARD, "defaultInputModes": ["application/json"]}) as agent:

            def ask_for(method, request):
                body = json.dumps({"jsonrpc": "2.0", "id": 7, "method": method, "params": request})
                return agent.request(body)[2]

            message = params("", parts=[{"data": data}], metadata={"m": 7})
            task = as_written(ask_for("SendMessage", message))["result"]["task"]
            self.assertEqual(numbers(task), [as_written(json.dumps(data))] * 2)
            self.assertEqual(as_written(ask_for("GetTask", {"id": task["id"]}))["result"], task)
            listed = as_written(ask_for("ListTasks", {"includeArtifacts": True}))["result"]
            self.assertEqual(numbers(listed["tasks"][0]), numbers(task))
            message["message"]["messageId"] = "other"
            events = ask_for("SendStreamingMessage", message).splitlines()
            events = [as_written(line[5:])["result"] for line in events if line.startswith("data:")]
            first = [event["task"]["history"][0]["parts"][0]["data"] for event in events if "task" in event]
            last = [
                event["artifactUpdate"]["artifact"]["parts"][1]["data"] for event in events if "artifactUpdate" in event
            ]
            self.assertEqual(first + last, numbers(task))
        for value, number in seen:
            self.assertEqual((value, number), (data, 7))
            self.assertEqual([type(n) for n in (value["n"], *value["deep"][0]["x"], number)], [int] * 6)

    def test_a_number_that_loses_digits_is_reported(self):
        async def handle(turn):
            return done("x", data={"ids": [int(turn.text)]})

        with Agent(handle) as agent, logs() as records:
            agent.send(str(2**60))  # large, but exact
            self.assertNotIn("digits", str(records))
            agent.send(str(2**53 + 1))
            self.assertIn("loses digits", str(records))

    def test_streaming(self):
        agent = self.agent()
        whole = "".join(f"{i} " for i in range(20))
        with agent.events("SendStreamingMessage", params("stream 20")) as stream:
            events = list(stream)
        self.assertEqual(state(events[0]["task"]), "SUBMITTED")
        updates = [event["artifactUpdate"] for event in events if "artifactUpdate" in event]
        self.assertGreater(len(updates), 1)
        self.assertEqual("".join(u["artifact"]["parts"][0]["text"] for u in updates), whole)
        self.assertEqual([u.get("append", False) for u in updates], [False] + [True] * (len(updates) - 1))
        self.assertEqual(len({u["artifact"]["artifactId"] for u in updates}), 1)
        self.assertEqual((state(events[-1]["statusUpdate"]), answer(events[-1]["statusUpdate"])), ("COMPLETED", whole))
        for task in (agent.get(events[0]["task"]), agent.send("stream 20")):
            self.assertEqual([part["text"] for part in task["artifacts"][0]["parts"]], [whole])

    def test_streamed_text_does_not_stay_without_an_answer(self):
        agent = self.agent()
        for text, wanted in (("then-ask x", "INPUT_REQUIRED"), ("then-fail", "FAILED"), ("then-hold", "CANCELED")):
            with self.subTest(text), agent.events("SendStreamingMessage", params(text)) as events:
                pieces, last = {}, None
                for event in events:
                    if "task" in event:
                        task = event["task"]
                    elif "artifactUpdate" in event:
                        update = event["artifactUpdate"]
                        piece = update["artifact"]["parts"][0]["text"]
                        known = pieces.get(update["artifact"]["artifactId"], "") if update.get("append") else ""
                        pieces[update["artifact"]["artifactId"]] = known + piece
                        if text == "then-hold" and piece == "aloud":
                            agent.cancel(task)
                    else:
                        last = event["statusUpdate"]
                        if state(last) == wanted:
                            break
                self.assertEqual((state(last), list(pieces.values())), (wanted, [""]))
                self.assertNotIn("artifacts", agent.get(task))
                if wanted == "INPUT_REQUIRED":
                    task = agent.send("blue", taskId=task["id"])
                    self.assertEqual([[p["text"] for p in a["parts"]] for a in task["artifacts"]], [["x + blue"]])

    def test_progress(self):
        agent = self.agent()
        with agent.events("SendStreamingMessage", params("progress")) as events:
            updates = [event["statusUpdate"] for event in events if "statusUpdate" in event]
        texts = [answer(update) for update in updates if "message" in update["status"]]
        self.assertEqual(texts, ["half way", "did progress"])

    def test_text_that_cannot_be_sent(self):
        async def handle(turn):
            turn.stream("half \ud83d")
            turn.stream(None)
            turn.progress(5)
            return {"done": done, "ask": lambda x: ask(x, 1), "failed": failed}[turn.text]("bad \ud800")

        with Agent(handle) as agent:
            for text, wanted in (("done", "COMPLETED"), ("ask", "INPUT_REQUIRED"), ("failed", "FAILED")):
                task = agent.send(text)
                self.assertEqual((state(task), answer(task)), (wanted, "bad ?"))
                streamed = [a["parts"][0]["text"] for a in task.get("artifacts", [])]
                self.assertEqual(streamed, ["bad ?"] if text == "done" else [])

    def test_a_plain_function(self):
        names = []

        def handle(turn):
            names.append(threading.current_thread().name)
            turn.conversation["n"] = turn.conversation.get("n", 0) + 1
            return done(str(turn.conversation["n"]))

        with Agent(handle) as agent:
            first = agent.send("x")
            self.assertEqual(answer(agent.send("x", contextId=first["contextId"])), "2")
        self.assertTrue(names[0].startswith("a2a-"))

    def test_a_decorated_async_function(self):
        async def handle(turn):
            return done("fine")

        with Agent(lambda turn: handle(turn)) as agent:
            self.assertEqual(answer(agent.send("x")), "fine")

    def test_blocking_code_is_reported(self):
        async def handle(turn):
            time.sleep(2.1)
            return done()

        with Agent(handle) as agent, logs() as records:
            agent.send("x")
            time.sleep(0.1)
        self.assertEqual(sum("in_thread" in record for record in records), 1, records)


if __name__ == "__main__":
    unittest.main()
