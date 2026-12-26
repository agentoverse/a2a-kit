# An agent that asks while it runs, in process

The run stops in the middle, for an approval or a missing fact, and goes on with the answer. Keep the live run in `turn.session`, return `ask()`, and let the next turn answer it. While the question is open, `turn.session` refuses every other message of the conversation; when the question is cancelled or too old, the runtime ends the session. Read [approval questions](../security.md#approval-questions) too.

## The agent blocks: a thread

```python
import asyncio
import queue
import threading
from my_agent import Agent  # Agent(approve).run(task) -> str; it calls approve(action) -> bool and waits


class Stop(BaseException):
    """Ends the thread. Not an Exception, so that the agent does not catch it and go on."""


class Live:
    """One agent with its history. The runtime calls close() when it is idle or dropped, and at shutdown."""

    def __init__(self):
        self.loop, self.events, self.answers = asyncio.get_running_loop(), asyncio.Queue(), queue.Queue()
        self.agent, self.closed = Agent(self.approve), False

    def start(self, task):
        threading.Thread(target=self.run, args=(task,), daemon=True).start()

    def run(self, task):
        try:
            self.tell("done", self.agent.run(task))
        except Stop:
            pass
        except Exception as e:
            self.tell("error", e)

    def tell(self, kind, value):
        self.loop.call_soon_threadsafe(self.events.put_nowait, (kind, value))

    def approve(self, action):  # in the agent's thread
        if not self.closed:
            self.tell("question", action)
            answer = self.answers.get()
        if self.closed:
            raise Stop
        return answer

    def close(self):
        self.closed = True
        self.answers.put(False)


async def open_live():
    return Live()


async def handle(turn: Turn):
    live = await turn.session(open_live)
    if turn.pending:
        live.answers.put(approved(turn))
    else:
        live.start(turn.text)
    try:
        kind, value = await live.events.get()
    except asyncio.CancelledError:
        await turn.drop_session()  # the thread ends at its next approve()
        raise
    if kind == "question":
        return ask(f"Allow this? Answer yes or no.\n{value}")
    if kind == "error":
        log.error("the run failed", exc_info=value)
        return failed("The agent failed.")  # better: the service and the status code
    return done(value)
```

Python cannot stop a thread. Put the `if self.closed: raise Stop` into every hook that the agent offers: before a model call, before a tool, in its log function. Kill a command that is running in `close()`. If that leaves too much, use a [child process](child-process.md).

## The agent sends events

```ts
import { Agent } from "./myAgent.js"; // new Agent(onEvent) with send(text), answer(id, yes) and stop()

type AgentEvent = { type: "question" | "answer" | "error"; text: string; id?: string };

/** One agent with its history. The runtime calls close() when it is idle or dropped, and at shutdown. */
class Live {
  question?: string; // the id of the question that waits for the caller
  private events: AgentEvent[] = [];
  private wake = () => {};
  agent = new Agent((event: AgentEvent) => {
    this.events.push(event);
    this.wake();
  });

  async next(signal: AbortSignal): Promise<AgentEvent> {
    while (!this.events.length) {
      signal.throwIfAborted();
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    return this.events.shift()!;
  }

  close() {
    this.agent.stop();
  }
}

async function handle(turn: Turn): Promise<Result> {
  const live = await turn.session(() => new Live());
  let note = "";
  if (turn.pending) {
    const taken = live.agent.answer(live.question!, approved(turn));
    if (!taken) note = "The question had expired, so nothing was approved.\n\n";
  } else {
    live.agent.send(turn.text);
  }
  try {
    const event = await live.next(turn.signal);
    if (event.type === "error") return failed(event.text);
    if (event.type === "answer") return done(note + event.text);
    live.question = event.id;
    return ask(`${event.text}\nAnswer yes or no.`);
  } catch (error) {
    await turn.dropSession();
    throw error;
  }
}
```

## Both

- **The agent's own time limit.** Some agents take silence as a no after a few minutes and go on, while the A2A question stays open. Set that limit as long as the session lives. If you cannot, open the session with a shorter time (`idle_seconds` / `idleSeconds`), so that the question ends first, and name the time in it.
- **A run that waits may hold a place in the agent**: a slot, a worker, a lock. Then a few open questions stop everybody. Set `A2A_MAX_SESSIONS` below the agent's limit, and try a quick request while that many questions are open. `close()` must end the wait too, and free the place.
- An agent that asks for a fact and not for a yes gets `turn.text`.
- When nobody can answer, the runtime turns `ask()` into a failure. If the agent can do useful work without the permission, answer no by yourself when `turn.interactive` is false, and go on.
