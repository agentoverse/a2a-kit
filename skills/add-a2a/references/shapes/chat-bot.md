# A Discord, Slack or Telegram bot

Call the function that handles a message, with stand-ins for the platform's objects. Do not connect to the platform, and do not send A2A messages through it. If the import starts the client: [a module that starts at import](function.md#the-module-starts-working-when-it-is-imported).

First list what the handler does around the agent: retries, limits, admin commands, buttons, files, clean-up. Say in the plan for each whether it is kept.

## The handler gets a message object

```python
import uuid
from types import SimpleNamespace
from bot import on_message  # async def on_message(message)

JOIN = ""  # what the bot took away where it split a long answer, see below


async def handle(turn: Turn):
    replies = []

    async def send(text="", **others):
        if others:
            raise NotImplementedError(f"the stand-in cannot send {sorted(others)}")
        reply = SimpleNamespace(content=text)

        async def edit(content):  # bots that stream edit their message again and again
            reply.content = content

        reply.edit = edit
        replies.append(reply)
        return reply

    own_id = turn.conversation.setdefault("id", uuid.uuid4().hex)  # bots remember by channel or by user
    channel = SimpleNamespace(id=own_id, send=send)
    author = SimpleNamespace(id=own_id, name=turn.caller, bot=False)
    await on_message(SimpleNamespace(content=turn.text, author=author, channel=channel, reply=send))
    text = JOIN.join(reply.content for reply in replies if reply.content)
    return done(text) if text else failed("The bot gave no answer.")
```

## The handler is synchronous and gets a client

Such a bot often reads its history from the platform. The stand-in then keeps the messages, and with them the memory:

```python
from bot import handle_message  # def handle_message(event, client): reads the channel, posts, edits by id

JOIN = ""  # what the bot took away where it split a long answer, see below


class Client:
    """Only the calls that the handler makes. One for each conversation."""

    def __init__(self):
        self.messages = []  # oldest first

    def add(self, user, text):
        self.messages.append({"ts": f"{len(self.messages) + 1:06}", "user": user, "text": text})
        return self.messages[-1]

    def conversations_history(self, *, channel, limit=100):
        return {"messages": [dict(m) for m in reversed(self.messages[-limit:])]}

    def chat_postMessage(self, *, channel, text):
        return {"ts": self.add("BOT", text)["ts"]}

    def chat_update(self, *, channel, ts, text):
        next(m for m in self.messages if m["ts"] == ts)["text"] = text


async def handle(turn: Turn):
    client = turn.conversation.get("client")
    if client is None:
        client = turn.conversation["client"] = Client()
    before = len(client.messages) + 1
    event = {"channel": "D1", **client.add("CALLER", turn.text)}
    await turn.in_thread(handle_message, event, client)
    text = JOIN.join(m["text"] for m in client.messages[before:] if m["user"] == "BOT" and m["text"])
    return done(text) if text else failed("The bot gave no answer.")
```

## Both

- **Long answers come in several messages**, because the platform has a limit. Find the code that splits, and set `JOIN` so that the text is the same again: `""` when it cuts anywhere, `"\n"` when it drops the line end. Separate messages (a note, then the answer) need a blank line. Compare one answer over the limit with what the model wrote.
- **What the handler reads besides the message**: the bot's own name or id (without a login it is empty), "typing", the channel's history. Give the stand-in a made-up user, and keep the messages for a handler that reads them.
- After a cancel or a failure, remove the messages of that turn, and what the handler stored for them: a lock that stays closed blocks the next message.
- **Errors look like answers.** Chat handlers often catch every exception, also that of a missing method in your stand-in, and post it as a message. Find the lines that do this. Recognise them by the code path (another method, a missing field, a log record), not by the words of the reply: the model can write the same words. Return `failed`. Then make the model fail once and look at the state.
- No reply can mean "not understood" or a swallowed error. Look which ([text the agent does not understand](../adapter-patterns.md#text-the-agent-does-not-understand)).
- Buttons are questions: return `ask(question, state, files=...)`. Files the bot sends go into `done(text, files=...)`.
- If the bot starts background work, wait for it before you return.
- Block admin commands in the message text ([built-in commands](../security.md#built-in-commands)). Turn mentions and the platform's formatting into plain text.
- The handler waits on a button or an approval: [an agent that asks while it runs](asks-while-running.md).
