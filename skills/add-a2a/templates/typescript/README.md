# TypeScript adapter

Two files that offer your agent over A2A 1.0. The official SDK `@a2a-js/sdk` does the protocol, `a2aRuntime.ts` does the rest, and you write `a2aAgent.ts`. Node 20 or newer. Compiles as ES modules and as CommonJS; checked with TypeScript 4.9, 6 and 7 and with `@types/node` 20.0, 22.13 and 26.

## Use it

1. Copy `a2aRuntime.ts` (leave it as it is) and `a2aAgent.ts` next to your source files.
2. `npm install --save-exact @a2a-js/sdk@1.3.0` and, for the compiler, `npm install --save-dev @types/node`. In a new project also `npm pkg set type=module`.
3. In `a2aAgent.ts` fill in the card and `handle(turn)`.
4. Compile as you do now, then start: `node dist/a2aAgent.js --host 127.0.0.1 --port 9000`. (`npx tsx a2aAgent.ts` works too.) If you rename the file, change the name in its last line.

If Node runs your `.ts` files itself (22.18 or newer), write `./a2aRuntime.ts` in the import of `a2aAgent.ts`, set `"allowImportingTsExtensions": true` and `"noEmit": true` in `tsconfig.json`, and start with `node a2aAgent.ts`.

`handle(turn)` gets `text`, `parts` (files, data and links, see [files and data](#files-and-data); a link is never fetched), `caller`, `contextId`, `taskId`, `conversation` (`data` is yours to change, `isNew` says that nothing was stored, `forgotten`: see [sessions](#sessions)), `session(open)` and `dropSession()`, `pending`, `interactive`, `metadata`, `signal`, `progress(text)` and `stream(delta)`. It returns one of:

- `done(text, { files, data })`: finished. The text is the whole answer. Without a text, what you gave to `turn.stream()` is the answer. **The streamed pieces must add up to the final text**: a caller that streams keeps the pieces, another one gets the text. What is not part of the answer (which tool runs, thinking aloud) goes to `progress()`.
- `failed(text)`: say the real cause. `rejected(text)`: refused on purpose.
- `ask(question, state, { files, data })`: the caller must answer. The answer comes as a new turn with your `state` in `turn.pending`. When nobody can answer, the runtime turns it into a failure. See [questions and approval](#questions-and-approval).

An exception becomes a failure with a general text; the details go to the log only. For an error of a model library the text says that a service failed, with its HTTP status. If you know more, catch it and return `failed(...)`.

Pass `turn.signal` to everything that accepts it. If your work ignores it, a cancelled task ends, but the work goes on, and the log says so.

Two helpers: `runCommand(argv, { input, cwd, env, timeoutSeconds })` runs a program without a shell and stops it on cancel with everything it started, also commands in a session or process group of their own. Children that still run when the program ends by itself are stopped too, except those in a session or process group of their own. It gets only basic variables such as `PATH`; name others in `env`: its keys, and `HTTPS_PROXY` where you use a proxy. The result has `code`, `stdout`, `stderr`, `truncated` (stdout was too long: the answer is not complete) and `stderrTruncated` (only the end of a long log was kept). Give text from callers in `input`, after `"--"`, or through `safeArg(value)`. `safePath(root, name)` keeps a file name from a caller inside a folder; `.` is the folder itself. Both throw.

## Sessions

For an agent that lives on between messages: a process, a client, a folder. There is one for each caller and conversation.

```ts
async function handle(turn: Turn): Promise<Result> {
  const program = await turn.session(() => startCommand(["my-agent", "chat"], { env: { MODEL_API_KEY: process.env.MODEL_API_KEY } }));
  const stop = () => void turn.dropSession(); // Cancelled in the middle: nobody knows what state it is in.
  turn.signal.addEventListener("abort", stop, { once: true });
  program.stdin.write(JSON.stringify({ text: turn.text }) + "\n");
  const line = await program.readLine(); // undefined when the program has ended
  turn.signal.removeEventListener("abort", stop);
  if (line === undefined) {
    void turn.dropSession();
    return failed("The agent stopped unexpectedly.");
  }
  return done(JSON.parse(line).answer);
}
```

- `turn.session(open, { idleSeconds: 900 })` returns the session of this conversation, or awaits `open()` and keeps what it returns.
- The runtime calls the session's `close()`, if it has one, when it was idle for `idleSeconds`, is dropped or replaced, and at shutdown, also after SIGTERM. `close()` may return a promise, and has 3 seconds. When `open()` fails, programs that it started with `startCommand` are stopped; other things it must clean up itself. If the session has `alive` (a value or a method) and it is false, the next `turn.session()` opens a new one.
- `turn.dropSession()` ends it at once: use it after a cancel or a crash.
- `startCommand(argv, { cwd, env })` starts a program that goes on running, with the rules of `runCommand`. It has `pid`, `stdin`, `stdout`, `readLine()`, `alive` and `close()`. For a program that you call over a port, add `stdin: false`: some read a piped input to its end before they start.
- At most `A2A_MAX_SESSIONS` are open. When all places are taken, the longest unused session goes, but never one that works or waits for an answer. Then the oldest open question of the same caller goes. If that is not enough, the message is rejected with a clear text. With several callers, open questions of one of them hold only its share of the places; one more question ends its oldest one.
- While a session waits for the answer to a question, another message in the conversation is rejected by `turn.session()`.
- `turn.conversation.forgotten` is true when this caller used the `contextId` before, and what was stored or the session is gone. Read it after `turn.session()` and tell the caller. If you do not read it, the runtime adds one sentence to the answer. When nothing was lost, because the history is in `turn.conversation.data`, or because the agent opened its stored session again by its id, read it and say nothing. After a restart it cannot know.

Values in `turn.conversation.data` that have a `close()` are closed with it. For things of the whole server, such as a database, use `serveIfMain(agent, "a2aAgent", { onStart, onClose })`, and the same for `serve`: `onStart` runs before the first message, `onClose` when all work has stopped. `createA2A` takes `onClose`.

## Files and data

By default the agent takes text only. A message with a file, a link or data gets the error -32005 and nothing is done, because an agent that does not expect a file would answer as if it had read it. To take some, list the media types in `inputModes` of the card, or of a skill: for example `"image/png"`, `"image/*"`, or `"application/json"` for data. `"text/plain"` means text parts; for text files list `"text/*"`. A file without a media type counts as `application/octet-stream`. Then use `turn.parts` in `handle`. In data, send a whole number above 2^53 as text: JSON readers lose its last digits.

## Questions and approval

```ts
if (turn.pending) {
  if (!approved(turn)) return rejected("Not approved. Nothing was done.");
  return done(await deleteItem(turn.pending, turn.signal));
}
return ask(`Delete ${name}? Answer yes or no.`, name);
```

`approved(turn)` is true only when the message answers an open question and is nothing but `yes`, `y`, `approve` or `approved`. Everything else is no. Do what you kept in the state, not what the answer says.

- A question belongs to its task. Only a message with that `taskId` answers it, and only once. An empty answer is refused, and the question stays open.
- A new message in the same conversation without the `taskId` is a new task with no `turn.pending`. The old question stays open and can still be answered.
- An open question holds no place among the running tasks. It ends when it is cancelled, too old, or one of too many, and when its session was idle for too long.
- When a question ends without an answer, the runtime calls `close()` of its state. Without one, it ends the session, which may still wait for a yes. So to keep the session, give `ask` a state whose `close()` tells the agent "no".
- What was streamed before a question or a failure is taken back: such a task has no answer.

## Settings

| Variable | Meaning | Default |
|---|---|---|
| `HOST`, `PORT`, or `--host`, `--port` | Address to listen on | `127.0.0.1`, `9000` |
| `A2A_PUBLIC_URL` | The address callers use, without `/a2a` | the local address |
| `A2A_API_KEY` | The key of a single caller | none |
| `A2A_API_KEYS` | `name:key` pairs, separated by commas | none |
| `A2A_API_KEYS_FILE` | A file with one `name:key` per line | none |
| `A2A_ALLOW_ANONYMOUS` | `1` lets everybody in. Without keys all callers count as one | off |
| `A2A_ALLOW_NO_VERSION` | `1` also accepts callers that send no `A2A-Version` header. The A2A spec reads that as 0.3, so set it only when the log shows such calls refused | off |
| `A2A_PRODUCTION` | `1` turns the start-up checks on, as `NODE_ENV=production` does | off |
| `A2A_TASK_SECONDS` | Time limit of one turn. Agentoverse waits 205 seconds: set 200, or for longer work declare its [task transport](../../references/agentoverse.md#time) in the card | 600; with the task transport a little less than its budget |
| `A2A_MAX_RUNNING`, `A2A_MAX_WAITING` | Turns at the same time, and turns in the queue. When both are full, a message is refused. With several callers, one of them cannot take the last place (from 4 places on) | 8, 32 |
| `A2A_MAX_SESSIONS` | Open [sessions](#sessions), all callers together. Each may be a process: look at its memory | 32 |
| `A2A_MAX_BODY_BYTES` | Largest request | 1048576; 10485760 when the card takes files |
| `A2A_KEEP_SECONDS`, `A2A_KEEP_MAX` | How long, and how many, tasks and conversations are kept per caller | 86400, 1000 |

In production, when the server listens on another address than this computer's own, or when `A2A_PUBLIC_URL` is a public `https` address (a tunnel or proxy), it does not start without an https `A2A_PUBLIC_URL` and a key. Make a key with `openssl rand -hex 24`, or [with Node](../../references/authentication.md#how-it-works-with-the-template) where there is no `openssl`. Callers send `Authorization: Bearer <key>` or `X-Api-Key: <key>`.

The runtime reads the keys and removes them from the environment of the process, so that the agent's tools do not find them there. A tool that runs shell commands as the same user can still read the key file and the variables the process was started with. Against that, run the tools as another user or in a container.

A local agent without a key answers only when it is called as `localhost`, as a loopback address or as the host in `A2A_PUBLIC_URL`; otherwise any web page you open could call it.

Fixed limits: 64 MB of kept tasks per caller; the last 100 messages of a task, `progress()` included; 100 levels and 20000 objects of JSON in a message.

**One process.** Tasks, conversations and the table of repeated messages (10000 per caller) are in memory. Run one replica; a restart forgets them.

## In an existing server

`createA2A(agent).handler` is a plain `(req, res)` handler for `/a2a` and `/.well-known/agent-card.json`. Set `A2A_PUBLIC_URL` (for a local test `http://127.0.0.1:<port>`), or pass the `host` and `port` you listen on as options. Add it before body parsers and before your own login check. Call `await a2a.close()` when your server stops.

```ts
import { createA2A } from "./a2aRuntime.js";
import { agent } from "./a2aAgent.js";
const a2a = createA2A(agent);

// node:http
createServer((req, res) => a2a.handler(req, res));

// Express 4 and 5
app.use(a2a.handler);

// Fastify
app.register(async (scope) => {
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser("*", (_req, _body, next) => next(null)); // The handler reads the body itself.
  const serve = (req, reply) => { reply.hijack(); a2a.handler(req.raw, reply.raw); };
  scope.get("/.well-known/agent-card.json", serve);
  scope.all("/a2a", serve);
});

// Hono on Node. RESPONSE_ALREADY_SENT is from "@hono/node-server/utils/response".
const serve = (c) => { a2a.handler(c.env.incoming, c.env.outgoing); return RESPONSE_ALREADY_SENT; };
app.get("/.well-known/agent-card.json", serve);
app.all("/a2a", serve);
```

## What it takes care of

The card with the right address and key scheme; keys on every method; each caller sees only its own tasks; clean errors; a repeated `messageId` is done once; `returnImmediately`, plain sends and streams; a cancel waits up to 4 seconds until the work has stopped; one turn at a time per conversation; shutdown stops running work.

Not included: push notifications, 0.3 clients. Stopping commands on Windows uses `taskkill` and was not tested there.
