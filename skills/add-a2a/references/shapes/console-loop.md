# A console loop

First choice: **call what is inside the loop**, one message at a time, and keep the loop's variables in the conversation. A framework that owns the loop often has such a call too: one that takes the history and gives one reply, or a limit of one turn. Then use the [function](function.md) recipe.

If the loop itself holds the logic, run one loop for each conversation in its own thread. This needs a place where the loop reads its next line: a `read` argument, or the **input hook** of the framework (a method such as `get_human_input` that you override).

```python
import asyncio
import queue
import threading
from console_agent import chat  # chat(read, write): the original loop


class Stop(BaseException):
    """Ends the thread. Not an Exception, so that the loop does not catch it and go on."""


class Loop:
    """The original loop. The runtime calls close() when it is idle or dropped, and at shutdown."""

    def __init__(self):
        self.loop, self.turns, self.lines = asyncio.get_running_loop(), asyncio.Queue(), queue.Queue()
        self.said, self.closed, self.alive = [], False, True  # when alive is false, turn.session opens a new one
        threading.Thread(target=self.run, daemon=True).start()

    def run(self):
        try:
            chat(self.read, self.write)
            self.alive = False
            self.tell()
        except Stop:
            pass
        except Exception as e:
            log.error("the loop failed", exc_info=e)
            self.alive = False
            self.tell(broken=True)

    def tell(self, broken=False):
        text, self.said = "\n".join(self.said), []
        self.loop.call_soon_threadsafe(self.turns.put_nowait, (text, broken))

    def write(self, text):
        if self.closed:
            raise Stop
        self.said.append(str(text))

    def read(self, prompt=""):
        self.tell()  # the loop wants the next line: its answer is complete
        line = self.lines.get()
        if self.closed:
            raise Stop
        return line

    def close(self):
        self.closed = True
        self.lines.put("")


async def open_loop():
    loop = Loop()
    await loop.turns.get()  # the greeting
    return loop


async def handle(turn: Turn):
    loop = await turn.session(open_loop)
    loop.lines.put(" ".join(turn.text.split()))  # one message is one line
    try:
        text, broken = await loop.turns.get()
    except asyncio.CancelledError:
        await turn.drop_session()  # the thread ends at its next read() or write()
        raise
    return failed("The agent stopped with an error.") if broken else done(text or "Goodbye.")
```

- **The greeting** before the first question is left out here. If it says something useful or costs a model call, say in the plan what happens to it.
- Take the messages from the framework's history or events, not from printed text with colours and frames.
- When the hook asks for an approval and not for the next message, return `ask()`: [an agent that asks while it runs](asks-while-running.md).
- A loop that calls `input()` and `print()` directly cannot serve several callers in one process: [interactive command](interactive-command.md).
