# The tester

`scripts/verify.mjs` sends real A2A 1.0 requests to your agent and reports what passed. It needs Node.js 20 or newer and no packages. `<skill>` is the folder that holds `SKILL.md`.

```bash
node <skill>/scripts/verify.mjs --url http://127.0.0.1:<port> --scenarios a2a-kit/scenarios.json --report a2a-kit/report.json
```

Test keys, a free port, starting the agent: [local runs](local-runs.md#credentials-for-local-tests).

- Run it against the entry point that will be deployed, started the way it will be started. A pass for a test-only wrapper says nothing about the real one.
- After any change to code, card or settings, run it again before you claim the result.
- Do not pipe its output into `tail` or `grep`: that hides the exit code.
- Add `--allow-side-effects` when scenarios with a test account may run.

Then read `a2a-kit/report.json`: `exitCode`, `outcome`, each entry of `checks`, `limitations`, `warnings`, `notes` and `nextSteps`.

## Which rules: the profile

| Profile | Use it when |
|---|---|
| `a2a-1.0` (default) | You want an agent that any A2A 1.0 client can call. No platform is involved. |
| `agentoverse-1` | You want to register the agent on Agentoverse. Adds the rules of that platform. Choose it with `--profile agentoverse-1`. |

Every check says whose rule it is. The output shows it in brackets, the report as `origin`:

- `[spec]`: the A2A 1.0 specification requires it. The report names the section.
- `[platform]`: the platform of the chosen profile requires it.
- `[kit]`: this kit's own rule or advice. A2A does not require it. Tell the human so when such a check fails.

## Options

What to test:

| Option | Meaning |
|---|---|
| `--url <url>` | Base URL of the agent. |
| `--card-url <url>` | Address of the agent card, when it is not at `/.well-known/agent-card.json`. Then `--url` may be left out. Not with `agentoverse-1`. |
| `--scenarios <file>` | Scenario file ([how to write it](writing-scenarios.md)). Without it, the checks that need scenarios are `not_run`. |
| `--allow-side-effects` | Run scenarios that change something. They also need a `testAccount`. |
| `--report <file>` | Write a JSON report. It holds no credential. |
| `--work-count <local url>` | An `http` address on this computer that answers with a number that grows with the agent's work, such as its model calls. Shows whether a cancel really stops the work ([below](#does-a-cancel-stop-the-work)). |
| `--profile <id>` | `a2a-1.0` or `agentoverse-1`, see above. |
| `--profile-url <url>` | Read the published profile of `agentoverse-1` instead of the bundled copy: `https://api.agentoverse.com/api/Features/a2a-profiles` (this kit has not called it). |

Credentials. All can be repeated:

| Option | Meaning |
|---|---|
| `--header-file "Header-Name=path"` | Send a header whose value is in a file. |
| `--header-env "Header-Name=ENV_NAME"` | Send a header whose value is in an environment variable. |
| `--query-file "name=path"`, `--query-env "name=ENV_NAME"` | The same for an API key in the query string. |
| `--other-header-file "Header-Name=path"`, `--other-header-env "Header-Name=ENV_NAME"` | The credential of a second caller. |

Limits. Raise them for a slow agent:

| Option | Default | Meaning |
|---|---|---|
| `--task-seconds N` | 300 | Time for one message, from sending it until its final answer. Up to 7200. Not with `agentoverse-1`, because the platform sets this limit. |
| `--timeout-seconds N` | 30 | Time for one request that should be answered at once, such as `GetTask`. Up to 600. |
| `--run-seconds N` | 1800 | No new check starts after this time. Long-running scenarios do not count. |
| `--messages-per-minute N` | none | Send no more messages than this in any minute, for an agent (or a service behind it) with a limit of its own. Waiting counts against no time limit. Below 8, messages at the same moment are tested only in part. |
| `--max-reply-mb N` | 10 | Largest reply that is read. |
| `--big-body-mb N` | 5 | Size of the oversized request in `kit.oversized-body`. |

Connection:

| Option | Meaning |
|---|---|
| `--connect-to <local url>` | Send every request for the `--url` origin to this address on this computer instead ([below](#a-container-with-a-placeholder-address)). |
| `--allow-origin <origin>` | Another origin that may be called and receive the credentials. Repeatable. |
| `--allow-insecure-http <origin>` | Allow plain `http` to one private address ([below](#an-agent-on-another-machine)). Repeatable. |
| `--extension <uri>` | Send this URI in the `A2A-Extensions` header, for an agent whose card marks an extension as required. Repeatable. |

`--version` prints the version, `--help` a short overview.

## Credentials

```bash
node <skill>/scripts/verify.mjs --url http://127.0.0.1:<port> --header-file "Authorization=<path>" --scenarios a2a-kit/scenarios.json --report a2a-kit/report.json
```

- The value is the whole header value: `Bearer <key>` for a bearer key, the key alone for an API-key header such as `X-Api-Key`, `name=<key>` for `Cookie`. It must have 8 or more printable characters. Spaces and line breaks around it in the file are ignored.
- Keep the file outside the repo, or in a folder that git ignores.
- The key is never printed or saved. If a reply echoes it as plain text, JSON-escaped, URL-encoded, base64, hex or in another letter case, it is replaced by `[redacted]`. A key that the agent reverses, splits or hashes is not found.
- For an agent with OAuth or OpenID Connect, get a token yourself and pass it as `Authorization`. The tester does not sign in anywhere. It cannot present a client certificate (mutual TLS).

Add a second credential, of a caller who must not see the work of the first (`kit.caller-isolation`).

## An agent whose card is somewhere else

Callers look for the card at `/.well-known/agent-card.json` on the host root first. A2A also allows you to give callers the full address. So with the plain profile:

- If `--url` has a path, such as `https://host/agents/chat`, the tester tries `https://host/agents/chat/.well-known/agent-card.json` first, then the host root.
- `--card-url` names any other address.

## A container with a placeholder address

A container started for a local test has a placeholder public address, for example `PUBLIC_URL=https://agent.example.invalid`, and its card advertises that address. A run with `--url http://127.0.0.1:<port>` then finds the interface on another origin and does not call it. Use:

```bash
node <skill>/scripts/verify.mjs --url https://agent.example.invalid --connect-to http://127.0.0.1:<port> --scenarios a2a-kit/scenarios.json --report a2a-kit/report-container.json
```

- Every request whose URL is on the `--url` origin (the card, every call, a same-origin redirect) is sent to the `--connect-to` address. The request path stays as it was.
- The card checks use the URLs as written: the card's interface URL is compared with `--url`, not with the local address. A redirect to the local address itself counts as another origin and is not followed.
- `--connect-to` must be on this computer (`127.0.0.1`, `::1` or `localhost`), or a private address that you also name with `--allow-insecure-http`. It has no path.
- Credentials go with a request only when its URL as written is on the `--url` origin or on an `--allow-origin` origin. A request for an `--allow-origin` origin goes to that origin itself.
- The public address, its TLS certificate and any proxy are not tested so. Run the tester against the public address once the agent is deployed.

## Does a cancel stop the work?

A task can say `TASK_STATE_CANCELED` while the agent goes on calling the model, and nobody sees it from outside. If the work passes something that you can count, give the tester that number:

```bash
node <skill>/scripts/verify.mjs --url http://127.0.0.1:<port> --work-count http://127.0.0.1:<count-port>/calls --scenarios a2a-kit/scenarios.json --report a2a-kit/report.json
```

- The address answers a plain `GET` with one whole number and nothing else, for example `12`. Best is the number of calls that began plus the number of calls that ran to their end: it also shows a single long call that was not stopped. A stand-in for the model that you use for local tests, or a small proxy in front of it, can count this.
- It must be `http` on this computer, and not the agent itself. Never add a counter to the agent for this. Only the command line can name it; a scenario file cannot. The tester sends no credential there and follows no redirect.
- Used in `cancel` scenarios for running work. The tester reads the number before the job, before the cancel, when the task is cancelled, and after `settleSeconds`. Nothing else may use the counter during the run.

| After the cancel the number | Result |
|---|---|
| stays | What the number counts has stopped. A pass, also without a `probe`. A command or a tool that was running is not seen: give the scenario a `probe` for it. |
| goes up by 1 | `LIMITED`, with a warning: the step that was running came to its end, and no more was counted. If the job had only this step, nothing was shown about a next one: use a job with two or more. |
| goes up by 2 or more | Failed: the work goes on. `LIMITED` when the card says that a cancel does not stop the work ([work that cannot be stopped](writing-scenarios.md#work-that-cannot-be-stopped)). |
| did not change during the job either | It does not see this work, so it proves nothing. The report says so. |

Set `settleSeconds` at least as long as the rest of the job. Work that ends later is not seen.

## An agent on another machine

The tester accepts `https`, and `http` for this computer. For a test agent in another container or on your own network that has no TLS yet, name its address:

```bash
node <skill>/scripts/verify.mjs --url http://192.168.1.20:8080 --allow-insecure-http http://192.168.1.20:8080
```

This works only for private addresses and local names (such as `10.x`, `192.168.x`, a container name, `host.docker.internal`). Nothing is encrypted then, so use a test key.

## Exit codes and results

| Code | Meaning |
|---|---|
| `0` | Every required check passed. |
| `1` | At least one required check failed. |
| `2` | Incomplete: a required check did not run, the published profile could not be read, or the kit is outdated. |
| `3` | Bad usage, for example a bad scenario file. |

When both 1 and 2 apply, the code is 1. Each check ends as `pass`, `pass_limited`, `fail`, `not_run` or `not_applicable`. A check that did not run is never shown as a pass. `pass_limited` (printed `LIMITED`) means the check passed only part of what it normally proves; the part left out is in `limitations`. It does not fail the run.

A failed check that is not required is printed as `WARN` (a recommendation) or `NOTE`. It does not change the exit code. A check can also pass and carry a warning, printed as a `WARN:` line under it. The report lists all of them in `warnings` and `notes`, and `summary` counts them.

`limitations` lists what this run did not prove, and is never empty. The tester prints the same list under "Not checked:". Tell the human about each line. `nextSteps` says what to do after a full pass. `generatedAt` is a UTC time, for `lastVerified`.

If the agent refuses the first message or does not answer it, all later checks are `not_run`. Fix `call.send` first.

## What it checks

Every check is required, except where the table says "recommended" or "optional". The differences on Agentoverse are [below](#agentoverse).

A check of the kit's own fails when the agent breaks down, does not answer, or lets the caller believe something that is not true. Where A2A leaves the choice to the agent, every clear answer passes.

### The card

| Check | Rule of | What must be true |
|---|---|---|
| `card.fetch` | spec | The card can be read without a credential. |
| `card.parse` | spec | It is valid 1.0 JSON: required fields, right types. An extension marked as required gives a warning, because most callers are then refused. |
| `card.identity` | spec | `name`, `description` and `version` are filled in. |
| `card.interface` | spec | One interface has `protocolBinding` `JSONRPC`, `protocolVersion` `1.0` and an absolute `https` URL. An agent with only gRPC or REST is valid A2A, but this tester cannot check it: `not_run`. |
| `card.skills` | spec | At least one skill, each with id, name, description and one tag or more. |
| `card.modes` | spec | `defaultInputModes` and `defaultOutputModes` are filled in. |
| `card.security` | spec | Every security scheme has the 1.0 JSON form, with one direct key such as `httpAuthSecurityScheme` and no `$case` wrapper, and every requirement names a declared scheme. Any kind of scheme is fine. |

### The first message

The tester sends a greeting the way most programs do: with `returnImmediately: true`, then `GetTask` until the task is final or needs the caller. It sends it once more as a plain send.

| Check | Rule of | What must be true |
|---|---|---|
| `call.version` | spec | The agent accepts `A2A-Version: 1.0`. |
| `call.send` | spec | HTTP 200 and a JSON-RPC result. |
| `call.shape` | spec | A valid task or message. A leftover 0.3 `kind` field, or `null` in an optional field, is a warning. A time must be UTC and end in `Z`. |
| `call.task` | spec | `GetTask` returns an unfinished task until it ends. |
| `call.outcome` | kit | The greeting ends `COMPLETED` or `INPUT_REQUIRED`, or gets a message. |
| `call.reply` | kit, recommended | The answer has content. |
| `kit.blocking-send` | spec | A plain send, without `returnImmediately`, waits and comes back with a finished task, or one that needs the caller. |

The greeting is "Hello. This is a harmless connection test. Please reply with a short greeting." If your agent only understands commands, answer unknown text with a help text, or set [`greeting`](writing-scenarios.md#greeting).

### Errors and broken requests

| Check | Rule of | What must be true |
|---|---|---|
| `kit.version-rejected` | spec | Versions `0.3`, `1.1` and `99.0` get the error -32009, unless the card declares them for the same address. Some SDKs let a version through; then add a small check in front. A call without the version header should be refused too (warning). |
| `kit.unknown-method` | spec | -32601. |
| `kit.unknown-task` | spec | -32001. |
| `kit.request-id` | spec | The answer has the `id` of its request, unchanged: a text, `0`, and a large whole number (9007199254740991). Many clients use the time in milliseconds, which does not fit into 32 bits. Asked with `GetTask`, so no work starts. |
| `kit.broken-json` | kit | A body that is not JSON gets a clean answer. |
| `kit.wrong-params` | spec | Missing parameters get a clean answer, best -32602. |
| `kit.oversized-body` | kit | A request of 5 MB gets a clean answer, best HTTP 413, and the agent keeps working. The request has no message, so an agent that takes any size does not hand it to a paid model. |

A clean answer to a broken request is a JSON-RPC error or HTTP 4xx. It never shows a stack trace, a file path of the server or a debug page. The tester also looks inside `error.message` and `error.data`. Web frameworks often show such details in development mode: switch that mode off.

The raw text of a parser in an error is a warning. The Python SDK (`a2a-sdk` 1.4.1) sends one on its own, as `parseError` in `error.data`. It names inner types and does not help the caller. Remove `error.data` for such errors in the adapter.

### Messages the agent did not expect

| Check | Rule of | What must be true |
|---|---|---|
| `kit.empty-text` | kit | A message with an empty text, or only spaces, is answered: with a help text, a rejected task or an error such as -32602. -32603 (internal error), HTTP 5xx and a stack trace fail. |
| `kit.blank-answer` | kit | An empty answer to a question of the agent does not break it. Best, the question stays open. If the task ends and says why, or the agent goes on, that is a warning. It fails when the `followUp` of the scenario is a yes and the empty answer has the same effect: an empty answer must never count as a yes. Needs a `needs-input` scenario. |
| `kit.unsupported-part` | kit, recommended | A text together with a file or data part that the card does not declare is refused, best with -32005, or the answer says that the part was not read. See below. |
| `kit.running-task` | kit | A new message with the `taskId` of a running task gets an error or is answered. It fails when the agent accepts the message and gives back only the result of the first one. Needs a slow enough job and a second `behaviour` scenario, both without side effects and with a text in `expect`. Without them a `cancel` job shows at least whether the message is refused. |
| `kit.text-parts` | kit, recommended | Every text part of a message is read. The tester sends the messages of two `behaviour` scenarios without side effects as two text parts of one message. A warning when only the first is answered, or only the second, in either order, unless the agent answers one text with both lines in the same way. A `behaviour` scenario with two text parts in a message replaces this. |
| `kit.refused-retry` | kit | A message that was refused gets an answer when it is sent again with the same `messageId`, also as a stream. The tester sends a message for a task that does not exist, twice. |

### Callers that leave

| Check | Rule of | What must be true |
|---|---|---|
| `kit.hang-up` | kit | The tester closes the connection of a plain send and sends the same `messageId` again. It must get the task or its result. It fails on -32603, on a task that stays `TASK_STATE_WORKING` for ever, and on a second task for the same message (a warning for an agent with `noSideEffects`). A task that ended because of the hang-up, and says so, is a warning. Uses the greeting or a scenario without side effects when they take 0.3 seconds or more, else a `cancel` scenario for running work. |
| `kit.open-question` | kit | While a task waits for an answer, the greeting in another conversation (and of the second caller, if you gave a second credential) is answered, and the question is still open afterwards. It fails when others get no answer, or when their message is taken as the answer. A clear refusal is a warning. If the scenario has no side effects, the tester also sends a message without `taskId` in the same conversation: when the task then still says `TASK_STATE_INPUT_REQUIRED` but no longer takes its answer, that is a warning. Needs a `needs-input` scenario. |

**Why `kit.unsupported-part` is only a warning.** An agent that ignores a file lets the caller believe it was read. But nobody can see from outside whether the file was read. The tester looks for a refusal, or for a word about the part in the answer (its file name, "file", "text only"). An answer that says it in other words, or in another language, gets the warning too. Read the answer yourself.

### Streaming

| Check | Rule of | What must be true |
|---|---|---|
| `kit.streaming` | spec | When the card has `capabilities.streaming: true`: `SendStreamingMessage` answers with `text/event-stream`. The stream is one message, or begins with the task, goes on until the task has ended, and then closes. Without it in the card: not applicable. |

### Who may call

| Check | Rule of | What must be true |
|---|---|---|
| `kit.auth-required` | spec | When the card requires a credential: `SendMessage`, `GetTask` and `CancelTask` are refused without one and with a wrong one, best with HTTP 401, and no work starts. |
| `kit.caller-isolation` | spec | A second caller cannot read, list or cancel a task of the first. Needs a second credential. Best answer: -32001. |
| `auth.scheme-case` | kit, recommended | The word `Bearer` is accepted in any letter case. |

### Your scenarios

| Check | Rule of | Kind of scenario |
|---|---|---|
| `kit.cancel` | kit | `cancel`. The cancel is sent when the agent has been working for a moment, or waits for an answer. The report says how long the task had run. `CancelTask` must be answered within `--timeout-seconds`; more than 6 seconds is a warning. Without a `probe` and without `--work-count` the result is `LIMITED`: only the task state was seen, not whether the work stopped. Work that goes on fails, or is `LIMITED` when the [card says so](writing-scenarios.md#work-that-cannot-be-stopped). |
| `kit.cancel-queued` | kit | `cancel` for running work. The message is sent twice in one conversation, and the second task is cancelled while the first runs. The cancel must not wait until the first is over. An agent may refuse the second message. |
| `kit.failure` | kit | `failure`. A text that shows a path of the server is a warning, here and in `kit.needs-input`. `LIMITED` when every scenario was refused (a rejected task, or a JSON-RPC error for the request): then no failure of the agent's own work was seen. |
| `kit.needs-input` | kit | `needs-input` |
| `kit.non-interactive` | kit, optional | `non-interactive` |
| `kit.duplicate` | kit | `duplicate`. Required for an agent with [side effects](writing-scenarios.md#side-effects): lasting changes, not model calls. With a probe the effects are counted. Without one the check compares tasks and answers and is `LIMITED`. With `noSideEffects` in the scenario file it is a recommendation. |
| `kit.repeat-mode` | spec | `cancel` for running work, else `long-running`. A slow message sent with `returnImmediately` is repeated as a plain send. The repeat must wait, whatever the first send asked for. The other way round, a repeat that is held is a warning. |
| `kit.behaviour` | kit | `behaviour`, also with several turns in one conversation. |
| `kit.parallel-turns` | kit | `behaviour` with `turns`. The turn with the fact and one more message are sent at the same moment in one conversation, then the last turn. An agent may refuse one of the two; a refused fact is sent again. When the last answer does not meet its `expect`, the tester sends the same messages one by one and compares. It fails only when the answer is right there. When `expect` does not hold there either, the result is `LIMITED`: [write it so](writing-scenarios.md#a-conversation) that it names only the fact. Two tries; a race can still be missed. |
| `kit.parallel-contexts` | kit | `behaviour` without side effects. Four messages, different ones as far as the file has them, are sent at the same moment in different conversations. Each must get its own answer. A wrong one is sent again alone, to tell a mix-up from a scenario that no longer holds. It also fails when a message gets no answer at all and none alone afterwards. A clear refusal is a warning. So is an agent that works on them one after the other although each takes 0.3 seconds or more, or that lets the greeting wait for a slow job in another conversation. |
| `kit.next-turn` | kit | `cancel` for running work, and `failure`. After a cancelled turn and after a failed one, the next message in the same conversation must be answered. It fails when that message gets no answer within 30 seconds (or three times its usual time), -32603, ends failed or cancelled itself, or gets the answer to the cancelled message. Warnings: it took much longer than usual, it failed in the same words as the message before it, the agent says that the conversation is over, or, with `turns` in the file, it no longer knows what was said before and has no words about it, or says that the conversation is gone and still knows it. See [below](#is-the-cancelled-request-out-of-the-conversation). |
| `kit.caller-memory` | kit | `behaviour` with [`otherCaller`](writing-scenarios.md#memory-and-other-callers). A second caller asks in a new conversation, and once more with the `contextId` of the first. The fact must not be in the answers. Needs a second credential, else `not_run`. With a second credential and no such scenario, `limitations` says that this was not tested. |
| `kit.time-limit` | kit | `long-running`. The job ends within `--task-seconds`. When it runs longer than 5 seconds, a plain repeat of the message must wait until the end too; some SDKs stop waiting after a fixed time such as 30 seconds (only for an agent that passed `kit.repeat-mode`). If it ends failed, `limitations` says that success was not shown. |
| `kit.card-examples` | kit, recommended | Every entry of `examples` in the card is [shown to work by a scenario](writing-scenarios.md#the-examples-of-the-card). The warning names the others, each with the reason. |

A check that finds nothing to work with, because the file has no such scenario or every job is over at once, is `not_applicable` and says why.

An agent that asks before it acts is no exception: a job with [`followUp`](writing-scenarios.md#an-agent-that-asks-before-it-acts) is started with its approval, and then the check does its work.

**One answer in two places.** When the status message and an artifact hold the same text, the tester counts it once. An answer that holds the same text twice in one place is a warning under `kit.behaviour`.

#### Is the cancelled request out of the conversation?

An agent may send a cancelled request to its model again with the next message. The tester sees only answers, so it compares: the next message after the cancel, and the same messages without it. An answer that speaks of the cancelled request, or in which only a number differs (a stand-in for the model that counts its messages shows this), is a warning. When the agent words every answer anew, `limitations` says that nothing could be seen. Then look by hand at what goes to the model after a cancel.

## Agentoverse

With `--profile agentoverse-1` the tester uses `profiles/agentoverse-1.json`, a copy of the published profile made on 2026-12-07. It can be out of date. What the platform wants is in [Agentoverse](agentoverse.md). All `kit.` checks above run too. These things differ:

| Check | On Agentoverse |
|---|---|
| `card.fetch` | The card must be on the host root. |
| `card.interface-origin` | Only here. A warning when the interface is on another origin than the card. The tester does not call another origin unless you pass `--allow-origin`, so the call checks are then `not_run`. |
| `card.auth-scheme` | Only here, required. Every scheme must be one the platform can send in a header, because users cannot store a key for another one. |
| `card.security` | A warning. Required for what makes a user's key unusable: a `$case` wrapper, two kinds in one scheme, `internal` or `agentoverse` in a scheme name. |
| `card.task-transport` | Only here. A note when the card does not declare `urn:agentoverse:extensions:task-transport:v1`. Required when it names a `stepBudgetSeconds` that the platform ignores: anything but a whole number from 1 to 1500 without a point. `900.0` is ignored; look at the card as it is served. |
| `card.modes`, `call.reply` | A warning. `call.reply` wants text. |
| `call.send`, `call.task` | The platform's own limits: 30 seconds for the first answer, 60 seconds in total, 262144 bytes. No option changes them. More than 40 seconds is a warning. |
| `call.outcome` | The greeting goes out as the platform sends it: as a run in which nobody can answer. An agent that then fails, because it must ask first, is not accepted. Let a greeting complete, for example with a help text. |
| `call.shape` | A leftover `kind` field fails. |
| `auth.scheme-case` | Required for the word that the platform sends: `Bearer` and `Basic` in that spelling, any other word as the card writes it. Other spellings are a warning. |
| `kit.non-interactive` | Required. The tester adds `agentoverse.non_interactive: true` to the metadata of the request. |
| `kit.time-limit` | Without the task transport the answer must be final within 205 seconds. With it, within the card's `stepBudgetSeconds` (1 to 1500, default 600) plus 60 seconds, and the send must be answered at once. |

`escalated` in the report marks a check that the platform rates lower but the tester counts as required.

A full pass prints "Local checks passed. Agentoverse compatibility is not confirmed." The report's `platformCompatibility` stays `not_confirmed` until a run with `--profile-url` passes; then it is `profile_matched`. If the published profile is one this kit does not know, the report says `kit_outdated` and the exit code is 2. Registration is the real test ([register](agentoverse.md#register)).

## Safety

- It only sends HTTP requests, and never runs anything from a scenario file or a reply. It reads only the files you name.
- Credentials go only to the origin of `--url` and to origins named with `--allow-origin`. `localhost` and `127.0.0.1` with the same port count as one place.
- A redirect to another origin is never followed. A redirect on a call is not followed at all.
- Without scenarios it sends about 40 requests. Up to 12 of them make the agent answer (more than the greeting only if it answers empty messages or reads files). Some checks use your scenarios again, see [what a scenario costs](writing-scenarios.md#what-a-scenario-costs).

## What it does not check

`limitations` in the report has the list for your run. Besides:

- The 0.3 side of an agent that serves two versions.
- What happens when a caller hangs up during a stream.
- Security requirements of a single skill.
- Whether old routes of the agent (a REST API next to A2A) are protected.
