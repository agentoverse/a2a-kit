# Adapter patterns

What an adapter must do around the agent. It translates; it does not decide anything the agent decided before.

**With a template**, the points marked **T** are done; the others are yours, in the card and in `handle(turn)`. **Without a template**, build them all; the SDKs do not do the T points, and the template's source shows one way.

In brackets is where a rule comes from: *spec* (A2A v1.0.1) or *kit* (this kit's safety rule). Rules of a platform are in its own file, for example [Agentoverse](agentoverse.md).

## Card

- **T** Serve it at `/.well-known/agent-card.json`, without a key, in the 1.0 JSON form: JSON-RPC interface with `protocolVersion` `1.0`, and no internal form of an SDK such as `$case`. [spec]
- **T** The address in it comes from a setting, never from the address the server listens on. [kit]
- **T** It declares only what works: `streaming`, the key scheme, input and output types. [spec]
- A skill's `description` says what the skill does and what to send, in words the agent understands. Give one to three `examples`. **Send every example once, exactly as written.** In one trial project, 7 of 16 examples failed. [kit]
- An input that names something of the owner (a folder, a project): use a named sample in the example, and answer an unknown name with the names this caller may use. Real names do not belong in the public card.
- When a safety setting switches off something a skill needs, take the skill off the card. [kit]

## Several agents in one service

An A2A message has no field that names a skill, and one host has one well-known card. Choose in the plan:

- **One agent to the outside** (the usual choice): one card, one skill per capability. If the original has a router or a main agent, call that. Otherwise choose by a first word or a data part, never by a guess. The card explains it, and what a text without it does.
- **Several agents**: one host name for each, with its own card. A path prefix (`/billing/.well-known/agent-card.json`) works only for clients that are given the card's full address.

## Messages and tasks

- **T** Return a task, with an id the caller can ask about. States go from working to one final state, and a final task takes no more messages. [spec]
- **T** `returnImmediately: true` gets the task at once. A plain send waits for the end or for a question. [spec]
- **T** A message to a task that is still working gets a clear error. Never answer it with the result of the earlier message. [kit]
- **T** An empty message is refused with `-32602`, before any task exists. [kit]
- **T** A caller that hangs up does not stop the work. [kit]

## Files and data

- **T** A part of a type the card does not offer is refused with a clear error, also when it comes together with text. Never ignore part of a message: the caller would believe that the file was read. [kit]
- The same for text with fields (`city: Brno`): use every line, or refuse and name the line. When data comes with a text that you cannot use, do what the data says, and say that the text was not used. [kit]
- Offer other types only if the agent uses them: `application/json` for structured arguments, `image/png` and so on for files. Limit the size.
- A link is given to you as text and is not fetched. If the agent must fetch it, read [fetching addresses](security.md#fetching-addresses).
- Files the agent makes go back as files (`done(text, files=...)`, also with a question: `ask(..., files=...)`), not as a path on your server. In a git folder use `git diff --name-only -z` and `git ls-files -o -z`; without `-z`, some names come back changed.
- **Never cut a result or drop a part silently.** Larger than a limit: send it whole, or fail and say so. A cut patch or JSON is broken.
- Structured results go in `data`, and the text still says the same in words.

## The answer the user sees

- The text of the final status message is the whole answer, not "Done". Some clients show only that. **T** The template also adds it as an artifact. [kit]
- A result from several events: take the deltas or the complete message, not both, and compare a very short answer with the original.
- Send what a person can read. If the original makes HTML, terminal colours or its own markup, turn it into plain text or Markdown, with the project's own converter if there is one.

## Conversations

Messages with the same `contextId` belong to one conversation. [spec] The agent must remember what it remembers in the original, and nothing more:

- **T** Keep the state per **caller and** `contextId`. Two callers may use the same `contextId`. [kit]
- A **long-term memory of a user** is another thing. It belongs to `turn.caller` and outlives conversations: [state shared between callers](security.md#state-shared-between-callers).
- Give the agent a random id of your own as its session id, user id or folder name. The ids in a message are chosen by the caller. [kit]
- Check that the agent really uses the session id you give it. Some continue "the latest session", and then all callers share one.
- **T** One turn at a time in one conversation; others run in parallel. A lock of your own for all callers undoes this. [kit]
- **T** Kept conversations and sessions are limited in number and time. When one was dropped, the caller is told that the earlier conversation is gone. [kit]
- A failed turn does not end the conversation. Do not delete its history or folder, or say that it is gone.
- Do not cut the history shorter than the original does, or tell the caller.
- **T** Clean-up: `close()` of a [session](agent-shapes.md#something-that-stays-alive) or of a value in the conversation. Sessions in the agent's own store are yours to remove.
- An agent without memory stays without memory. Say so in the card. If the product keeps a list of messages around a function that forgets them, keep it too ([example](shapes/openai-endpoint.md)).

## Questions

When the agent needs an answer to go on, return `ask(question, state)`; the task becomes `TASK_STATE_INPUT_REQUIRED`, and the caller answers with the same `taskId`. [spec]

- Continue the same work. For an agent without memory, keep the unfinished request in `state` and build the complete request from it and the answer.
- **T** A question belongs to its task and its caller. A new task in the same conversation is not an answer to it. [kit]
- **T** A blank answer leaves the question open. An open question holds no lock and no running place, and it ends after a time limit. [kit]
- If the same step asks the same thing again right after a yes, the answer did not arrive. Return `failed` with that cause, not the question again.
- Ask only where the original asks. A chat that simply waits for the next message is finished (`done`), not asking.
- **T** When nobody can answer (`turn.interactive` is false), the task fails and says what was missing. If there is already a useful result and only the permission to act is missing, return the proposal as `done`, clearly marked as not carried out. [kit]
- "May I run this?" needs more care: [approval questions](security.md#approval-questions).

## Text the agent does not understand

For an agent with fixed commands: do no work, and return `done` with a short help text and two or three examples from the card. Return the help as `rejected` when it was an attempt at a command, such as one with wrong arguments: a workflow would take `done` for a result. Detect both from the original's own result (usage error, exit code, no match), not from guesses about words. A command that was understood and could not be carried out is a failure. [kit]

If the agent starts long work on any text, or asks something first, answer a bare greeting and `help` in the same way, and say so in the plan.

## Failures

- The work failed: `failed(text)`. The agent refuses on purpose: `rejected(text)`. Never `done` with an error text. [kit]
- **List every way the original reports an error**, and decide for each: exceptions, exit codes, a field in the result, an error printed as normal text with exit code 0, one that is only logged, a tool that failed inside a run that goes on, a model's error text as the answer or inside a finished report. In a run of several model calls, let each one fail once. Do not look for error words in what the caller or the model wrote; use the code path, a status or a field.
- **Each limit of the original** on its input (length, number, size, rate) is a refusal: `rejected`, with the number in the text and in the card. Send one message over it. It must not stay in the agent's history, because the caller will send it again.
- Say the real cause. When the original has a message for its user, send that, all lines that matter. The text of an exception goes to the log only: it may hold paths, accounts or keys.
- **T** An unexpected exception becomes `FAILED` with a general text. When a model or another service answered with an error status, the text says so. [kit]

## Errors on the A2A route

All **T**. Every request gets a JSON-RPC answer with the request's `id`, never an HTML page, a stack trace, a path or the text of a parser. [kit]

| Request | Answer |
|---|---|
| Not JSON / not JSON-RPC / unknown method / wrong parameters | `-32700` / `-32600` / `-32601` / `-32602` |
| A part of a type the card does not offer | `-32005` [spec] |
| Unknown task, or a task of another caller | `-32001` |
| `A2A-Version` missing or not `1.0` | `-32009` (a missing header means `0.3`) [spec] |
| Larger than the limit | a JSON-RPC error; count while reading, do not trust `Content-Length` |

Log a caller's mistake as one line, without a trace.

## Repeated messages

All **T**. A caller that got no answer sends the same `messageId` again. The work must be done once. The spec allows this check and does not describe it, so the details are the kit's.

- Claim the key (caller and `messageId`) **before** the work and before the SDK makes a task, in one step. Wrap the request handler: when an executor of the SDK runs, the task exists already.
- Same content: return the same task, while it runs and after. The repeat's own `returnImmediately` counts. Different content: `-32602`.
- Settle the claim on every way out, also when the SDK refuses the message or a stream cannot start. Otherwise the next retry waits forever.
- The table has a size cap and a time limit, and never drops work that is still running. The template keeps it in memory: the table is per process and empty after a restart.
- After a crash nobody knows whether the effect happened. Do not promise "exactly once".

## Cancel

`CancelTask` must stop the work, not only change the state.

- **T** Signal the work, wait up to 4 seconds for it to stop, then answer `CANCELED`. Nothing the work does later may change the task. A queued turn and an open question are cancelled at once. The request always answers within seconds, also when the work does not stop. [kit]
- Pass the signal to everything that accepts it: model calls, HTTP calls, `run_command`. Code in a Python thread must look at `turn.cancelled`.
- **Model clients try again inside one call**: those of OpenAI and Anthropic send it up to 3 times. In `async` Python the cancel ends that, in TypeScript `signal`. In a Python thread nothing does, not even closing the client: set `max_retries=0`, and try again in your own loop that looks at `turn.cancelled`. If you cannot reach the client, use a [child process](shapes/child-process.md).
- An agent that catches every exception also catches your cancel and goes on. Count its model or tool calls after a cancel, with a slow model and with a failing one.
- Cancel can come before the agent has started or while a program is just starting. Check again after the start; some libraries ignore a signal that came before it.
- If the agent's own stop call works per session, call it only for the turn that is running now.
- Code that was never cancelled before may leave locks or half-written state behind. If the next message goes wrong, end the session (`turn.drop_session()`).
- **The cancelled request may stay in the history**, and then the agent does it with the next message. A failed one may fail again. Try a new message in the same conversation after both, and count the model calls. A history on disk brings it back also in a new process. Take it out with the agent's own call (rewind, truncate), restore the history from before the turn (for a folder: copy it first), or begin a new one and tell the caller. A command such as `retry` or `resume` must not bring it back either.

If something cannot be stopped, say so in the plan, the README and the card, there with this sentence: "A cancel does not stop work that has begun." The tester looks for it ([work that cannot be stopped](writing-scenarios.md#work-that-cannot-be-stopped)).

## Progress and streaming

- `turn.progress(text)`: a short sentence about what is happening, without the model's notes or secrets.
- `turn.stream(piece)`: pieces of the answer as they come. If the original sends the whole text again each time, send only the new part. If it also changes what it sent before, do not stream.

## Long work

- **T** `A2A_TASK_SECONDS` limits the work.
- Blocking code must not run on the server's event loop: status and cancel of all callers would wait for it. Python: `await turn.in_thread(...)`. An `async` agent can block too; test `GetTask` while it works.
- A platform may have its own limit ([Agentoverse](agentoverse.md#time)).

## State and limits

- **T** Tasks, conversations and repeated messages are in memory: one process, and a restart forgets them. If that is not enough, write a store by hand that all processes share.
- **T** Limits on running and waiting work, on open sessions, on kept tasks and on the time of one turn. When full, refuse clearly. One of several callers cannot take the last place. [kit]
- **T** Shutdown cancels the work, stops the programs of `run_command` and closes the sessions. Things of the whole server start and end in `lifespan`, in TypeScript `onStart` and `onClose`. Children that the agent starts by itself are yours to stop.

## Start-up checks

**T** When the server listens on more than this computer, or runs in production mode, it refuses to start without a public `https` address, and without a key unless anonymous use was chosen. It names the missing setting and never prints a value. [kit]

When you add a server mode to an existing command, start it before the code for a person at a terminal (reading piped input, a banner, an update check). Do not let a web framework load settings from the agent's working folder ([configuration files](security.md#configuration-files-in-the-workspace)).
