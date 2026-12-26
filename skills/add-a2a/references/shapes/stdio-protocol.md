# A protocol on standard input and output

Many coding agents have a mode for editors: one JSON object per line, as JSON-RPC or events. It can stream, ask for permission and cancel, so prefer it to a terminal. This is the Agent Client Protocol (ACP) in version 1, compared with the schema in `@agentclientprotocol/sdk` 2.16.1. For another protocol change the names.

```python
import asyncio
import contextlib
import json
import logging
import re
import shutil
import tempfile
from pathlib import Path

log = logging.getLogger("agent")
ERRORS = re.compile(r"Error: the model answered HTTP \d+")  # the agent's own fixed error texts, from its source


class Home:
    """What outlives the process. The runtime calls close() when the conversation is dropped, and at shutdown."""

    def __init__(self):
        self.folder, self.session = Path(tempfile.mkdtemp(prefix="my-agent-")), None
        self.settings, self.work = self.folder / "settings", self.folder / "work"
        self.settings.mkdir()
        self.work.mkdir()

    def close(self):
        shutil.rmtree(self.folder, ignore_errors=True)


class Acp:
    """One agent process with one session. The runtime calls close() when it is idle or dropped, and at shutdown."""

    async def start(self, home):
        self.last_id, self.prompt, self.question, self.said, self.restored = 0, None, None, "", False
        env = {"HOME": str(home.settings)}  # not the folder it works in; and what the agent needs, by name
        self.program = await start_command(["my-agent", "acp"], cwd=home.work, env=env)
        try:
            can = await self.call("initialize", {"protocolVersion": 1, "clientCapabilities": {}})
            where = {"cwd": str(home.work), "mcpServers": []}
            if home.session and can.get("agentCapabilities", {}).get("loadSession"):
                with contextlib.suppress(RuntimeError):  # it no longer has the session
                    await self.call("session/load", {"sessionId": home.session, **where})  # skips the old messages it sends
                    self.restored = True
            if not self.restored:
                home.session = (await self.call("session/new", where))["sessionId"]
            self.session = home.session
        except BaseException:
            await self.close()
            raise
        return self

    @property
    def alive(self):  # when it is false, turn.session opens a new one
        return self.program.alive

    def send(self, **message):
        self.program.stdin.write(json.dumps({"jsonrpc": "2.0", **message}).encode() + b"\n")

    def request(self, method, params):
        self.last_id += 1
        self.send(id=self.last_id, method=method, params=params)
        return self.last_id

    async def read(self):
        if not (line := await self.program.stdout.readline()):
            raise RuntimeError("the agent process ended")
        return json.loads(line)

    async def call(self, method, params):
        wanted = self.request(method, params)
        while (message := await self.read()).get("id") != wanted or "method" in message:
            pass
        if "error" in message:
            raise RuntimeError(f"{method}: {message['error']}")
        return message["result"]

    def answer(self, kind):
        """Answers the open question with the option of this kind: allow_once or reject_once."""
        options = self.question["params"]["options"]
        option = next((o["optionId"] for o in options if o["kind"] == kind), None)
        outcome = {"outcome": "selected", "optionId": option} if option else {"outcome": "cancelled"}
        self.send(id=self.question["id"], result={"outcome": outcome})
        self.question = None

    async def close(self):
        if self.prompt and self.alive:  # ask first, so that the agent can clean up
            self.send(method="session/cancel", params={"sessionId": self.session})
            await asyncio.sleep(0.5)
        await self.program.close()  # stops its commands too


async def follow(turn, agent):
    """Reads until the agent has finished or asks."""
    while True:
        message = await agent.read()
        method = message.get("method")
        if method == "session/update":
            update = message["params"]["update"]
            if update["sessionUpdate"] == "agent_message_chunk" and update["content"]["type"] == "text":
                agent.said += update["content"]["text"]
                turn.stream(update["content"]["text"])
            elif update["sessionUpdate"] == "tool_call":
                agent.said = ""
                turn.progress(update["title"])
        elif method == "session/request_permission":
            agent.question = message
            call = message["params"]["toolCall"]
            if not allowed(call):
                agent.answer("reject_once")
                continue
            details = json.dumps(call.get("rawInput"), ensure_ascii=False)
            return ask(f"Allow this? Answer yes or no.\n{call.get('title') or ''}\n{details}")
        elif method and "id" in message:
            agent.send(id=message["id"], error={"code": -32601, "message": "not supported"})
        elif message.get("id") == agent.prompt:
            agent.prompt = None
            if "error" in message:
                log.error("the agent failed: %s", message["error"])
                return failed("The agent could not finish the request.")
            if ERRORS.fullmatch(agent.said.strip()):  # the whole last text, never a part of it
                return failed(agent.said.strip())
            reason = message["result"]["stopReason"]
            return done() if reason == "end_turn" else failed(f"The agent stopped early ({reason}).")


async def handle(turn: Turn):
    if "home" not in turn.conversation:
        turn.conversation["home"] = Home()
    home = turn.conversation["home"]
    agent = await turn.session(lambda: Acp().start(home))  # refuses a new message while a question is open
    if agent.restored:
        _ = turn.conversation.forgotten  # nothing is lost. Once read, the runtime does not say that it is
    try:
        if turn.pending:
            agent.answer("allow_once" if approved(turn) else "reject_once")
        else:
            prompt = [{"type": "text", "text": turn.text}]
            agent.said = ""
            agent.prompt = agent.request("session/prompt", {"sessionId": agent.session, "prompt": prompt})
        return await follow(turn, agent)
    except BaseException:  # cancelled or broken
        home.session = None  # many agents keep a cancelled request and do it with the next message
        await turn.drop_session()
        raise
```

- `allowed(call)` is yours: refuse what a caller may never do, such as a path outside the folder ([security](../security.md#approval-questions)). Try a harmless call too, such as listing the folder itself: a refused tool still ends as completed. `safe_path` accepts `.`, so refuse it for a tool that deletes. Built-in commands (`/...`) go through `session/prompt` too: refuse them.
- Log lines on standard output break the protocol. Skip lines that are not JSON only if the agent really prints such lines.
- There is also the kind `allow_always`. Never choose it.
- **Does it ask at all?** Look at `modes` in the answer to `session/new`: some agents begin in a mode that approves everything. Choose the one that asks with `session/set_mode`, and do not start without it. Some name the tool only in the `tool_call` update before the question: keep these by `toolCallId`, and refuse a question that you cannot match.
- The agent's own time limit for an answer, and a late yes: see [both](asks-while-running.md#both). If the agent simply ends after a no, return `rejected`.
- **A failed model call** may arrive as ordinary answer text with the stop reason `end_turn`: ACP has no field for it. Make the model fail through the protocol, not only through the command. If it is so, take the agent's fixed error texts from its source, as in `ERRORS`, and compare the whole last text. Never look for "error" inside an answer, and never hold back or drop a piece: "Error: 404 means that the page was not found" can be a right answer. Test one like it.
- **Two folders.** With one folder for both, a caller could let the agent write its own settings, plugins or hooks. Also look at what the agent loads from the folder it works in ([configuration files](../security.md#configuration-files-in-the-workspace)).
- **The memory.** After an idle time the session comes back with `session/load`, if the agent offers it. (`session/resume`, offered in `sessionCapabilities`, does the same without sending the old messages.) After a cancel the example begins a new session, and the runtime tells the caller. To keep the memory there too, leave out `home.session = None`, and test it: cancel, send another message, count the model calls. The cancelled work must not be done.
