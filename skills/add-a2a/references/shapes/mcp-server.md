# An MCP server

An MCP server offers tools, not a conversation. Decide in the plan which tools **and which arguments** callers may use, one skill for each tool. An argument can name a file of the server or somebody else's session.

```python
from mcp import Client, StdioServerParameters  # package: mcp, version 2

SERVER = StdioServerParameters(command="my-mcp-server", args=[])  # name the variables it needs in env={...}
TOOLS = {"add": {"a", "b"}}
HELP = 'Send a data part such as {"tool": "add", "arguments": {"a": 1, "b": 2}}.'


def read(turn):
    """The tool and its arguments, or None when the message asks for nothing that is offered."""
    calls = [part.value for part in turn.parts if isinstance(part, Data)]
    call = calls[0] if len(calls) == 1 else None
    if not isinstance(call, dict) or call.get("tool") not in TOOLS:
        return None
    arguments = call.get("arguments") or {}
    return (call["tool"], arguments) if set(arguments) <= TOOLS[call["tool"]] else None


def answer(turn, result):
    text = "\n".join(item.text for item in result.content if item.type == "text")
    if result.is_error:
        return failed(text)
    if turn.text.strip():  # some clients send a text with every data part
        text += "\n\n(Only the data part was used, not the text of your message.)"
    return done(text, data=result.structured_content)


async def handle(turn: Turn):
    if not (call := read(turn)):
        return done(HELP) if not turn.parts else rejected(HELP)
    async with Client(SERVER) as client:  # one server process for each message
        return answer(turn, await client.call_tool(*call))
```

- **Settings.** The server gets only basic variables and those in `env`. List all that it reads (search its source and its example settings) and pass on each one that is set, above all the limits: allowed models, disabled tools, read only. A limit that is left out is switched off, and nothing says so. Start the bridge once with each limit on, and see that it holds. Name in the README what you leave out.
- The card must offer `application/json` in `defaultInputModes`. For callers that send only text, also accept the same JSON as text, or map simple commands to tools.
- Go through the MCP client, not to the tool's function: the server checks the arguments and wraps the errors.
- Some servers report a failure as a normal result, with a status field in the text. List the values, and give each its own text for the caller. "The message is too long, at most 60,000 characters" helps; "the tool failed" does not.
- **Orders for the model.** Some tools end their answer with text for the model that calls them ("You MUST now ...", "next steps", an id to send back). An A2A caller is not that model: remove such fixed parts, by their field or by the exact text in the source, or say in the card what they are.
- `mcp` version 1 has no `Client`: use `stdio_client(SERVER)` with `ClientSession(read, write)`, call `initialize()`, and read `isError` and `structuredContent`. An agent that pins version 1 shares its environment with the template only in this form.

## Tools that remember something

Keep one server for each conversation. The MCP client must be opened and closed by the same task, so it gets a task of its own:

```python
import asyncio


class Server:
    """One server process. The runtime calls close() when the conversation is idle or dropped, and at shutdown."""

    async def run(self, ready):
        try:
            async with Client(SERVER) as client:
                ready.set_result(client)
                await self.ended.wait()
        except Exception as e:
            if not ready.done():
                ready.set_exception(e)

    async def start(self):
        self.ended, ready = asyncio.Event(), asyncio.get_running_loop().create_future()
        self.thread = None  # the server's own id of the conversation, if it has one
        self.task = asyncio.create_task(self.run(ready))
        self.client = await ready
        return self

    @property
    def alive(self):  # when it is false, turn.session opens a new one
        return not self.task.done()

    async def close(self):
        self.ended.set()
        await asyncio.wait({self.task})


async def handle(turn: Turn):
    if not (call := read(turn)):
        return done(HELP) if not turn.parts else rejected(HELP)
    server = await turn.session(lambda: Server().start())
    try:
        return answer(turn, await server.client.call_tool(*call))
    except BaseException:  # cancelled, or the server died: only the end of the process stops a tool that blocks
        await turn.drop_session()
        raise
```

The tools use ids of their own for a conversation:

- The server keeps that conversation in its memory (the usual case): store the id **on the session**, `server.thread = ...`, not in `turn.conversation`. The two end at different times. After a cancel, an idle time or a crash there is a new process that does not know the id. A new `Server` has none, and the runtime tells the caller that the earlier conversation is gone.
- The server stores it on disk: then the id belongs into `turn.conversation`, and nothing is lost with the process. Say so by reading `turn.conversation.forgotten`.
- Take the id out of the answers, and do not accept one from the caller.
- If the server remembers longer than 15 minutes, give the session the same time: `turn.session(open, idle_seconds=...)`.

Many tools answer with JSON made for a model. A person reads your answer: put the part that matters into plain text, and add the whole object as `data`.
