# Python template: an A2A 1.0 server for your agent

| File | What you do with it |
|---|---|
| `a2a_runtime.py` | Copy it. Do not edit it. |
| `a2a_agent.py` | Copy it and edit it: the card and `handle(turn)`. |

The files are yours after the copy. The official SDK does the protocol. Python 3.10 or newer (tested on 3.10, 3.11 and 3.14 on macOS; not tested on Windows).

## Install

```bash
pip install "a2a-sdk[http-server]==1.4.1" "uvicorn==0.54.0" "sse-starlette>=3.3.0"   # or: uv add, with the same names
python a2a_agent.py --port 9000
```

A `uvicorn` that your project already has is fine from 0.23 on. Streaming needs a new `sse-starlette`, and that needs `starlette` 0.49.1 (FastAPI 0.120.1) or newer. If your project pins an older one, do not upgrade it: run the template as a bridge in its own environment. The runtime does not start with a package that is too old, and names it.

## handle(turn)

`async def handle(turn)` runs once per message. A plain `def` works too and runs in a thread. The same holds for every function you give to the runtime.

| `turn.` | |
|---|---|
| `text` | All text, one part per line. The address of a `url` part is given here as text and is never fetched. |
| `parts` | Files as `File(name, content, media_type)` and data as `Data(value)`, see [files and data](#files-and-data). A file name is untrusted, see `safe_path`. |
| `conversation` | Your dict for this caller and `contextId`. Store the history here, at the end of the turn: a failed or cancelled turn is not rolled back. `conversation.is_new` is true when it is empty, also after it expired. `conversation.forgotten`: see [sessions](#sessions). |
| `session(open)`, `drop_session()` | One live thing for each conversation, such as a process. See [sessions](#sessions). |
| `pending` | What the last `ask(question, state)` stored, when this message is the answer; else `None`. |
| `interactive` | False when nobody can answer. `ask()` then ends as a failure that says what was missing. |
| `caller`, `context_id`, `task_id`, `metadata` | `caller` is the name of the key's owner, or `anonymous`. |
| `progress(text)`, `stream(delta)` | A short status (when there are many, only the newest is sent); a piece of the answer. Both may be called from a thread. |
| `await in_thread(function, *args)` | Runs blocking code. Called directly in an `async` function, blocking code stops the whole server. |
| `cancelled` | A `threading.Event`. Async code gets `CancelledError` by itself. **Long code in a thread must check `turn.cancelled.is_set()`**; Python cannot stop a thread. |

Return one of:

- `done(text, files=[File(...)], data={...})`: `text` is the full answer. After `stream()`, `done()` is enough. **The streamed pieces must add up to the final text**: a caller that streams keeps the pieces, another one gets `text`. What is not part of the answer (which tool runs, thinking aloud) goes to `progress()`.
- `failed(text)`: the work failed; say the real cause. `rejected(text)`: the agent refuses on purpose.
- `ask(question, state, files=[...], data={...})`: the caller must answer first. `state` comes back as `turn.pending`, see [questions and approval](#questions-and-approval).

An exception becomes a failure with a general text; the details are only in the server log. For an error of a model library the text says that a service failed, with its HTTP status. If you know more, catch it and return `failed(...)`.

To run a program, use `await run_command(["tool", "--", turn.text], cwd=..., env={"NAME": "value"}, timeout=60)`. There is no shell, and a cancel stops the program and everything it started, also commands in a session of their own. Children that still run when the program ends by itself are stopped too, except those in a session of their own. It sees only basic variables such as `PATH` and `HOME`, so name the others it needs in `env`: its keys, and `HTTPS_PROXY` where you use a proxy. The result has `code`, `stdout`, `stderr`, `truncated` (stdout was too long: the answer is not complete) and `stderr_truncated` (only the end of a long log was kept).

Put text from callers in `input=`, or after `--`, or through `safe_arg(value)`. `safe_path(root, name)` gives a path inside a folder, or the folder itself for `.`. Both raise `ValueError`; catch it and return `rejected(...)`.

## Sessions

For an agent that lives on between messages: a process, a client, a thread, a folder. There is one for each caller and conversation.

```python
async def handle(turn: Turn):
    program = await turn.session(lambda: start_command(["my-agent", "chat"], env={"MODEL_API_KEY": KEY}))
    try:
        program.stdin.write(json.dumps({"text": turn.text}).encode() + b"\n")
        line = await program.stdout.readline()
    except BaseException:  # cancelled in the middle: nobody knows what state it is in
        turn.drop_session()
        raise
    if not line:
        turn.drop_session()
        return failed("The agent stopped unexpectedly.")
    return done(json.loads(line)["answer"])
```

- `turn.session(open, idle_seconds=900)` returns the session of this conversation, or awaits `open()` and keeps what it returns. Call it in `async def handle`; code in a thread gets the session as an argument.
- The runtime calls the session's `close()`, if it has one, when it was idle for `idle_seconds`, is dropped or replaced, and at shutdown, also after SIGTERM. `close()` may be `async` or plain, and has 3 seconds. When `open()` fails, programs that it started with `start_command` are stopped; other things it must clean up itself. If the session has `alive` (a value or a method) and it is false, the next `turn.session()` opens a new one.
- `turn.drop_session()` ends it at once: use it after a cancel or a crash.
- `start_command(argv, cwd=, env=)` starts a program that goes on running, with the rules of `run_command`. It has `stdin`, `stdout`, `alive` and `close()`. For a program that you call over a port, add `stdin=False`: some read a piped input to its end before they start.
- At most `A2A_MAX_SESSIONS` are open. When all places are taken, the longest unused session goes, but never one that works or waits for an answer. Then the oldest open question of the same caller goes. If that is not enough, the message is rejected with a clear text. With several callers, open questions of one of them hold only its share of the places; one more question ends its oldest one.
- While a session waits for the answer to a question, another message in the conversation is rejected by `turn.session()`.
- `turn.conversation.forgotten` is true when this caller used the `contextId` before, and what was stored or the session is gone. Read it after `turn.session()` and tell the caller. If you do not read it, the runtime adds one sentence to the answer. When nothing was lost, because the history is in `turn.conversation`, or because the agent opened its stored session again by its id, read it (`_ = turn.conversation.forgotten`) and say nothing. After a restart it cannot know.

Values in `turn.conversation` that have a `close()` are closed with it. For things of the whole server, such as a database, use `serve(CARD, handle, lifespan=open_all)`: a function that returns an async context manager. It is entered before the first message and left when all work has stopped. If there is only something to end, `on_close=` is enough. Code after `serve()` and `atexit` functions do not run after SIGTERM.

## Files and data

By default the agent takes text only. A message with a file, a link or data gets the error -32005 and nothing is done, because an agent that does not expect a file would answer as if it had read it. To take some, list the media types in `"defaultInputModes"` of the card, or in `"inputModes"` of a skill: for example `"image/png"`, `"image/*"`, or `"application/json"` for data. `"text/plain"` means text parts; for text files list `"text/*"`. A file without a media type counts as `application/octet-stream`. Then use `turn.parts` in `handle`. In data, send a whole number above 2^53 as text: JSON readers lose its last digits.

## Questions and approval

```python
if turn.pending:
    if not approved(turn):
        return rejected("Not approved. Nothing was done.")
    return done(await turn.in_thread(delete, turn.pending))
return ask(f"Delete {name}? Answer yes or no.", state=name)
```

`approved(turn)` is true only when the message answers an open question and is nothing but `yes`, `y`, `approve` or `approved`. Everything else is no. Do what you kept in the state, not what the answer says.

- A question belongs to its task. Only a message with that `taskId` answers it, and only once. An empty answer is refused, and the question stays open.
- A new message in the same conversation without the `taskId` is a new task with `turn.pending` = `None`. The old question stays open and can still be answered.
- An open question holds no place among the running tasks. It ends when it is cancelled, too old, or one of too many, and when its session was idle for too long.
- When a question ends without an answer, the runtime calls `close()` of its state. Without one, it ends the session, which may still wait for a yes. So to keep the session, give `ask` a state whose `close()` tells the agent "no".
- What was streamed before a question or a failure is taken back: such a task has no answer.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `HOST`, `PORT` | `127.0.0.1`, `9000` | Also `--host` and `--port`. |
| `A2A_PUBLIC_URL` | the local address | The address callers use, without `/a2a`. |
| `A2A_API_KEYS` | none | `name:key` pairs, separated by commas. Two keys with one name are one caller, for changing a key. |
| `A2A_API_KEY` | none | One key; the caller is `default`. |
| `A2A_API_KEYS_FILE` | none | A file with `name:key` lines. |
| `A2A_ALLOW_ANONYMOUS` | off | `1`: start in public without a key. Everybody can then use the agent, and all share one caller. |
| `A2A_ALLOW_NO_VERSION` | off | `1`: also accept callers that send no `A2A-Version` header. The A2A spec reads that as 0.3, so set it only when the log shows such calls refused |
| `A2A_PRODUCTION` | off | `1`: the public start checks on a local address too, as with `ENVIRONMENT`, `ENV` or `APP_ENV` = `production`. |
| `A2A_TASK_SECONDS` | 600 | Time limit for the work on one message, and for waiting for a free place. When the card declares the [Agentoverse task transport](../../references/agentoverse.md#time), the default is a little less than its budget. |
| `A2A_MAX_RUNNING`, `A2A_MAX_WAITING` | 8, 32 | When both are full, a message is refused and nothing is started. With several callers, one of them cannot take the last place (from 4 places on). |
| `A2A_MAX_SESSIONS` | 32 | Open [sessions](#sessions), all callers together. Each may be a process: look at its memory. |
| `A2A_MAX_BODY_BYTES` | 1048576; 10485760 when the card takes files | Largest request. Files arrive as base64, one third larger. |
| `A2A_KEEP_SECONDS`, `A2A_KEEP_MAX` | 86400, 1000 | How long, and how many per caller, finished tasks, conversations and open questions are kept. Large tasks go earlier: 64 MB are kept per caller. Seen `messageId`s: the same time, at most 10,000. |

When the host is not a loopback address, when `A2A_PUBLIC_URL` is a public `https` address (a tunnel or proxy), or in production, the server does not start without an `https` `A2A_PUBLIC_URL` and a key. Callers send `Authorization: Bearer <key>` or `X-Api-Key: <key>`. Make a key with `openssl rand -hex 24`, or [with Node](../../references/authentication.md#how-it-works-with-the-template) where there is no `openssl`.

The runtime reads the keys and removes them from the environment of the process, so that the agent's tools do not find them there. A tool that runs shell commands as the same user can still read the key file and the variables the process was started with. Against that, run the tools as another user or in a container.

A local agent without a key answers only when it is called as `localhost`, as a loopback address or as the host in `A2A_PUBLIC_URL`; otherwise any web page you open could call it. For Starlette's `TestClient`, use `base_url="http://localhost"`.

**One process.** Tasks, conversations and seen `messageId`s are in memory. A restart forgets them, and a second process or replica does not know them. So no `--workers`.

## In a server you already have

```python
from contextlib import asynccontextmanager
from fastapi import FastAPI
from a2a_runtime import A2A
from a2a_agent import CARD, handle

a2a = A2A(CARD, handle)  # on_close=... too

@asynccontextmanager
async def lifespan(app):
    yield
    await a2a.close()  # cancels running work, closes sessions

app = FastAPI(lifespan=lifespan)
app.router.routes.extend(a2a.routes)  # /.well-known/agent-card.json and /a2a
```

Starlette takes the same `a2a.routes`. The runtime cannot see the address of your server, so set `A2A_PUBLIC_URL` (for a local test `http://127.0.0.1:8000`), or pass the `host` and `port` you listen on to `A2A(...)`. Create `A2A(...)` only in the process that serves: with keys and uvicorn's `reload`, not also in the file that starts uvicorn. Start uvicorn with `--timeout-graceful-shutdown 10`, or a long task holds up the shutdown.

## Good to know

- The task comes back at once when the caller sets `returnImmediately`. A plain send waits for the end, or for a question.
- A repeated `messageId` returns the same task and does no work again. It waits or returns at once as the repeat asks, not as the first one did. The same `messageId` with other content is refused.
- One turn at a time per conversation; different conversations run in parallel. A turn that still waits is cancelled at once.
- If cancelled work does not stop within 4 seconds, the task is still `CANCELED`, but the log says that the work goes on. It keeps its place until it ends.
- Agentoverse waits 205 seconds for one message. For longer work declare its [task transport](../../references/agentoverse.md#time) in the card; else set `A2A_TASK_SECONDS=200`.
