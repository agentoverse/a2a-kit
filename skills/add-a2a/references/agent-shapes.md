# Agent shapes

Find how the agent takes a request today, then read **only that recipe**. Each one is a `handle(turn)` for the [Python](../templates/python/README.md) or [TypeScript](../templates/typescript/README.md) template; the template README explains `turn`. The language of an example is not a rule: a TypeScript bridge can start a Python command, and the other way round.

| What the agent looks like | Recipe | Watch for |
|---|---|---|
| A function or class you can import | [Function](shapes/function.md) | blocking code, shared state, a wrapper with the approvals |
| The same, but it cannot be stopped, disturbs a second run, or its packages conflict | [Child process](shapes/child-process.md) | output mixed with log lines |
| It asks its user in the middle of a run (approval callback, permission event) | [Asks while it runs](shapes/asks-while-running.md) | the run waits; its own time limit |
| It asks, and keeps the pause in its own store (LangGraph `interrupt()`) | [Stored pause](shapes/stored-pause.md) | the next message taken as the answer |
| A `while` loop with `input()` or `readline`, or a framework that owns the loop | [Console loop](shapes/console-loop.md) | one loop per conversation |
| A command that answers and exits | [Command](shapes/command.md) | options, "the latest session", shared files |
| A command that talks at a terminal | [Interactive command](shapes/interactive-command.md) | prompts, line breaks |
| A command that speaks JSON lines, JSON-RPC or ACP | [Protocol on standard input and output](shapes/stdio-protocol.md) | permission requests |
| Its own HTTP API, with or without SSE | [HTTP service](shapes/http-service.md) | work that goes on after a disconnect |
| `/chat/completions` or a similar API | [OpenAI-compatible](shapes/openai-endpoint.md) | you must keep the history |
| A WebSocket | [WebSocket](shapes/websocket.md) | how you know the answer is complete |
| A Discord, Slack or Telegram bot | [Chat bot](shapes/chat-bot.md) | errors that look like answers |
| Streamlit, Gradio or another web page | [Web page](shapes/web-page.md) | logic mixed with the page |
| MCP tools | [MCP server](shapes/mcp-server.md) | which tools, which arguments |
| A queue, or jobs that take minutes | [Queue or long job](shapes/job-queue.md) | cancel, progress |
| Hosted or no-code, no source | [Hosted agent](shapes/hosted.md) | whose key and whose bill |
| Fixed commands or rules, no model | [Rule-based](shapes/rule-based.md) | text it does not understand |

**More than one fits**: first the rule for [inside the process or a bridge](choosing-an-sdk.md#inside-the-process-or-a-bridge). Then take the entry closest to the agent's own logic that still has all of its behaviour: a function before a command, a protocol or an API before a terminal, everything before a web page. Between a command and an API, take the one that can ask for approval and be stopped.

## In every recipe

- Use a **random id you store in the conversation** as the agent's session, user or channel id. Never use the `contextId` alone: the caller chooses it, and two callers may choose the same one.
- Examples that take only text are for cards that offer only text.
- Check how the original reports an error before you copy the error lines. Some examples pass the agent's own error text on. Do that only when it is written for its users; it must not hold paths, accounts or keys ([failures](adapter-patterns.md#failures)).

## Something that stays alive

Texts, ids and settings go into `turn.conversation`. A process, a client, a thread or an open agent session goes into `await turn.session(open)`. It returns the one of this conversation, or what `open()` makes. Do not build a table with timers of your own.

- The runtime closes it when it is idle, when its place is needed, and at shutdown; the rules are in the template README ([Python](../templates/python/README.md#sessions), [TypeScript](../templates/typescript/README.md#sessions)). Give it a `close()`, and a field `alive` if it can end by itself.
- After a cancel or a crash in the middle of the work: `await turn.drop_session()` / `turn.dropSession()`.
- A folder or another value that only lies there can stay in `turn.conversation`, which lives longer. If it has a `close()`, the runtime calls it when the conversation is dropped and at shutdown.
- Something that all callers share (a database pool, a browser) belongs to the server: open and close it with `serve(..., lifespan=...)`, in TypeScript `onStart` and `onClose`.

Each example ran on 2026-12-26 with the templates, against a small stand-in for the agent, not against the products named here.
