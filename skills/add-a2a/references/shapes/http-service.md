# An HTTP service, with or without SSE

```ts
const AGENT = process.env.AGENT_URL ?? "http://127.0.0.1:8000";

const post = (path: string, body: object, signal?: AbortSignal) =>
  fetch(AGENT + path, { method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function handle(turn: Turn): Promise<Result> {
  const session = (turn.conversation.data.session ??= crypto.randomUUID());
  const response = await post("/chat", { session, message: turn.text }, turn.signal);
  if (!response.ok || !response.body) return failed(`The agent answered HTTP ${response.status}.`);
  const whole: string[] = [];
  let pieces = "", buffer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const events = (buffer += chunk).split(/\r?\n\r?\n/);
    buffer = events.pop()!; // not complete yet
    for (const event of events) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
      if (!data) continue;
      if (data === "[DONE]") return done(whole.join("\n\n") || pieces);
      const { type, text } = JSON.parse(data);
      if (type === "error") return failed(String(text));
      if (type === "message") whole.push(text); // the complete text of what the deltas said
      if (type === "delta") {
        pieces += text;
        turn.stream(text);
      }
    }
  }
  return failed("The agent closed the connection before the answer was complete.");
}
```

For a plain JSON API, replace the loop with `done((await response.json()).answer)`.

- **Read the event types of the original**, and compare the result with what its own client shows. Many services send deltas and then the whole message again; added together, "42" becomes "4242". In an agent with tools, a whole message may also be a remark before a tool call: show the ones that the original's client shows as the answer, and do not stream the others.
- Many services answer HTTP 200 with an error inside, also after the stream has begun.
- **Sign-in.** If the service has users, decide in the plan which account the bridge uses ([the agent's own users](../authentication.md#the-agents-own-users)). Get a fresh token before a long stream: a stream that ends with 401 cannot simply be sent again.
- **Limits of that account** (messages per day, conversations, length) now count for all callers together. Wait for a limit per minute if the time is short, with `turn.progress`; return the others as `rejected` with the reason, and check that the refused message is not in the service's history: the caller will send it again. Give the tester `--messages-per-minute`.
- The agent's old routes stay as open or closed as they were ([routes the agent already had](../authentication.md#routes-the-agent-already-had)). After the start, look at which address the service itself listens on: only a private one. If you start it with `start_command`, add `stdin=False` (`{ stdin: false }`): some programs wait for the end of a piped input.

## Work that goes on after a disconnect

Try it: start a long request, close the connection, and look at the service's log or count its model calls. If the work goes on, a cancel by `turn.signal` only hides it, and the next message runs into the old one. Then do not give the signal to the request. Ask the service to stop, and read on until it has ended:

```ts
const stop = () => void post("/stop", { session }).catch(() => {});
turn.signal.addEventListener("abort", stop, { once: true });
const response = await post("/chat", { session, message: turn.text }); // no signal
```

- A stop that comes before the service knows the run may do nothing. Read its answer, and try again for a moment.
- No stop call: leave the listener out and read on all the same. The next steps of the run then still start, cost money and act, although the task says cancelled. If a run has several such steps, a [child process](child-process.md) with the service's library can be ended; else let the human decide in the plan, and say it in the card ([work that cannot be stopped](../writing-scenarios.md#work-that-cannot-be-stopped)).

## A run that you start and then ask for

The start call answers with an id, sometimes only after the first step. A cancel may come before that. So the start gets no signal, and the stop waits for the id. This service can also wait for an approval in the middle:

```ts
const get = async (path: string) => (await fetch(AGENT + path)).json();
const stopRun = (id: string) => post(`/runs/${id}/stop`, {});

async function handle(turn: Turn): Promise<Result> {
  const open = turn.pending as { id: string; step: string } | undefined;
  const start = async (): Promise<string> => {
    const response = await post("/runs", { message: turn.text }); // no signal: the service starts the run all the same
    if (!response.ok) throw Object.assign(new Error("no start"), { status: response.status }); // the runtime names the status
    return (await response.json()).id;
  };
  const started = open ? Promise.resolve(open.id) : start();
  const stop = () => void started.then(stopRun).catch(() => {});
  if (turn.signal.aborted) stop();
  else turn.signal.addEventListener("abort", stop, { once: true });
  const id = await started;
  if (open && !approved(turn)) {
    await stopRun(id);
    return rejected("Not approved. The run was stopped.");
  }
  if (open) await post(`/runs/${id}/answer`, { step: open.step, yes: true });
  for (const answered = Date.now(); ; await new Promise((wait) => setTimeout(wait, 500))) {
    const run = await get(`/runs/${id}`); // also after a cancel, until the run has ended
    if (run.state === "finished") return done(run.answer);
    if (run.state === "failed" || run.state === "stopped") return failed(run.error ?? "The run was stopped.");
    if (run.state !== "waiting") continue;
    if (run.step !== open?.step) return ask(`${run.question}\nAnswer yes or no.`, { id, step: run.step, close: () => stopRun(id) });
    if (Date.now() - answered > 10_000) return failed("The service did not take the answer.");
  }
}
```

- The runtime calls `close()` of the state when the question ends without an answer, so the run does not wait for ever.
- **Does the service's own "no" work?** Send it once and look: in one service the next step ran all the same. The example stops the run instead.
- **Two starts at the same moment.** If the service makes the same id for both or mixes them ([inspecting](../inspecting-an-agent.md#run-it)), let one start call wait for the other. Only the start, not the whole run.
- Python: `run = asyncio.ensure_future(start())`, then `await asyncio.shield(run)`, as in [a queue](job-queue.md). Without `shield`, the cancel ends the request.
