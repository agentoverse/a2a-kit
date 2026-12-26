# A function or a class you can import

```python
from my_agent import answer  # def answer(question: str) -> str


async def handle(turn: Turn):
    return done(await turn.in_thread(answer, turn.text))
```

An `async` function is awaited: `await answer(turn.text)`. If it is `async` but calls blocking code inside, it stops the whole server; use `turn.in_thread(asyncio.run, answer(turn.text))`.

An object that remembers goes into the conversation, one for each:

```python
from my_agent import Agent  # agent.ask(question) -> str


async def handle(turn: Turn):
    agent = turn.conversation.get("agent")
    if agent is None:
        agent = turn.conversation["agent"] = Agent()
    return done(await turn.in_thread(agent.ask, turn.text))
```

A function that takes the list of messages and forgets it: keep the list, as in [OpenAI-compatible](openai-endpoint.md). An object keeps a cancelled or failed request too: [take it out](../adapter-patterns.md#cancel). If it holds a process, a connection or a thread, use `turn.session` ([something that stays alive](../agent-shapes.md#something-that-stays-alive)).

- **Is it the whole agent?** Look at everything that calls this function in the original. Approvals, limits, retries and clean-up are often in the wrapper around it (a worker, a gateway, a chat handler). Call the wrapper, or say in the plan what happens to each of them.
- **What does not come back as the return value?** Agents with a message bus or a scheduler deliver results of sub-agents, files and later messages another way. Collect them before you return, or say in the card that they are missing. Switch off a tool that promises something for later (a reminder, a message to somebody) when nothing will deliver it: the model would go on promising it.
- Objects made once for the whole module (memory, a tool with variables, a shopping cart) are shared by all callers. Make one per conversation.
- `in_thread` uses a new thread for each call. A thing tied to one thread, such as a default `sqlite3` connection, breaks on the second message: open it inside the function, or keep one thread for each conversation:

```python
from concurrent.futures import ThreadPoolExecutor
from my_agent import Agent


class OneThread:
    """An agent that lives in one thread. The runtime calls close() when it is idle or dropped, and at shutdown."""

    def __init__(self):
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.agent = self.pool.submit(Agent).result()

    def ask(self, text):
        return self.pool.submit(self.agent.ask, text).result()

    def close(self):
        self.pool.shutdown(wait=False, cancel_futures=True)


async def handle(turn: Turn):
    one = await turn.session(OneThread)
    return done(await turn.in_thread(one.ask, turn.text))
```

## The module starts working when it is imported

Put the start behind a check, so that an import gives you the parts. This changes a file of the agent, so list it in the plan. Python: `if __name__ == "__main__": run()`. JavaScript modules:

```js
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

function startedDirectly() {
  try {
    // resolve() finds the file as Node does: `node src`, `node src/index` and a link in node_modules/.bin too
    return createRequire(import.meta.url).resolve(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}
if (startedDirectly()) main();
```

Not `import.meta.main`: older Node versions do not have it, and then the original silently does nothing. In CommonJS: `if (require.main === module)`. Start the original with every command that its `package.json`, README and Dockerfile use, and compare.

If you may not change the file, use a [child process](child-process.md) or its [command](command.md).
