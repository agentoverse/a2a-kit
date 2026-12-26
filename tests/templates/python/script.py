"""The scripted handler of test_work.py and test_answers.py."""

import asyncio
import threading
from collections import Counter

from support import SECONDS, Agent, Test  # first: it makes a2a_runtime importable
from a2a_runtime import File, approved, ask, done, failed, rejected


class Script:
    """The handler of these tests. A message is "<command> <argument>"."""

    def __init__(self):
        self.calls = Counter()
        self.late = []  # effects after a sleep
        self.running = self.most = 0
        self.turns = []
        self.gate = threading.Event()  # "hold", "stubborn" and "thread" work until a test opens it

    async def __call__(self, turn):
        self.turns.append(turn)
        self.calls[turn.text] += 1
        self.running += 1
        self.most = max(self.most, self.running)
        try:
            return await self.act(turn, *(turn.text + " ").split(" ", 1))
        finally:
            self.running -= 1

    async def act(self, turn, command, rest):
        rest = rest.strip()
        if turn.pending == "delete all":
            return done("deleted") if approved(turn) else ask("Delete all? Answer yes or no.", state="delete all")
        if turn.pending:
            return done(f"{turn.pending} + {turn.text}")
        if command == "sleep":
            await asyncio.sleep(float(rest))
            self.late.append(turn.task_id)
        elif command == "hold":
            while not self.gate.is_set():
                await asyncio.sleep(0.005)
            self.late.append(turn.task_id)
        elif command == "stubborn":  # swallows the cancel
            while not self.gate.is_set():
                try:
                    await asyncio.sleep(0.05)
                except asyncio.CancelledError:
                    turn.progress("still here")
            self.late.append(turn.task_id)
        elif command == "thread":
            await turn.in_thread(self.blocking, turn)
        elif command == "flood":
            await turn.in_thread(self.flood, turn)
        elif command == "ask":
            return ask("Which one?", state=rest)
        elif command == "delete":
            return ask("Delete all? Answer yes or no.", state="delete all")
        elif command in ("then-ask", "then-fail", "then-hold"):  # streams something first
            await turn.stream("thinking ")
            await asyncio.sleep(0.1)
            await turn.stream("aloud")
            if command == "then-hold":
                await self.act(turn, "hold", "")
            return ask("Which one?", state=rest) if command == "then-ask" else failed("No.")
        elif command == "note":  # reads, waits and writes back: two at the same time would lose one
            notes = list(turn.conversation.get("notes", []))
            await asyncio.sleep(0.05)
            turn.conversation["notes"] = [*notes, rest]
            return done(" ".join(turn.conversation["notes"]))
        elif command == "count":
            turn.conversation["n"] = turn.conversation.get("n", 0) + 1
            return done(str(turn.conversation["n"]))
        elif command == "new":
            return done(str(turn.conversation.is_new))
        elif command == "crash":
            raise RuntimeError("secret /path/file.py")
        elif command == "exit":
            raise SystemExit(3)
        elif command == "none":
            return None
        elif command == "failed":
            return failed("The printer is on fire.")
        elif command == "rejected":
            return rejected("Not my job.")
        elif command == "files":
            return done("", files=[File("a.txt", b"abc"), File("b", b"")], data={"n": [1, None]})
        elif command == "stream":
            for i in range(int(rest)):
                await turn.stream(f"{i} ")
                await asyncio.sleep(0.02)
            return done()
        elif command == "progress":
            turn.progress("half way")
            await asyncio.sleep(0.3)
        return done(f"did {turn.text}")

    def blocking(self, turn):
        turn.progress("from a thread")
        if not turn.cancelled.wait(SECONDS):
            self.late.append(turn.task_id)

    def flood(self, turn):
        while not turn.cancelled.is_set():
            turn.progress("one of very many")


class Case(Test):
    def agent(self, **env):
        self.script = Script()
        agent = Agent(self.script, **env)
        agent.__enter__()
        self.addCleanup(agent.__exit__)
        self.addCleanup(self.script.gate.set)
        return agent
