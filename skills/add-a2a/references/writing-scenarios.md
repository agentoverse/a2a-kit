# Writing scenarios

A scenario file tells the tester what to send and what must come back. It is JSON data. The tester only sends HTTP requests; it never runs anything from the file.

```json
{
  "schemaVersion": 1,
  "greeting": "count notes",
  "notApplicable": { "cancel": "The agent has no step that can be stopped." },
  "scenarios": [
    {
      "id": "behaviour-count",
      "kind": "behaviour",
      "message": "count notes with zzz-none",
      "sideEffects": false,
      "expect": { "states": ["TASK_STATE_COMPLETED"], "contains": ["zzz-none\": 0"], "notContains": [] }
    },
    {
      "id": "failure-missing",
      "kind": "failure",
      "message": "find note 99999",
      "sideEffects": false,
      "expect": { "states": ["TASK_STATE_FAILED"], "contains": ["No note with id 99999"], "notContains": [] }
    },
    {
      "id": "duplicate-add",
      "kind": "duplicate",
      "message": "add note dup-{scenario}",
      "sideEffects": true,
      "testAccount": "local-demo",
      "expect": { "states": ["TASK_STATE_COMPLETED"], "contains": ["Added note"] },
      "probe": {
        "message": "count notes with dup-{scenario}",
        "expect": { "states": ["TASK_STATE_COMPLETED"], "contains": ["dup-{scenario}\": 1"] },
        "expectAfterNewMessageId": { "states": ["TASK_STATE_COMPLETED"], "contains": ["dup-{scenario}\": 2"] },
        "expectAfterConcurrent": { "states": ["TASK_STATE_COMPLETED"], "contains": ["dup-{scenario}\": 3"] }
      }
    }
  ]
}
```

Top level: `schemaVersion` (always `1`), optional `greeting`, optional `notApplicable` and `noSideEffects` (each with a written reason of 10 to 500 characters), and `scenarios` (1 to 50, of at least three different kinds; two are enough with `noSideEffects`). A real file has a scenario for every kind the agent supports.

Scenario fields: `id`, `kind`, `message`, `sideEffects` (true or false, see [side effects](#side-effects)), `expect`, and optional `metadata`, `testAccount`, `note`, [`followUp`](#an-agent-that-asks-before-it-acts) and [`otherCaller`](#memory-and-other-callers). Some kinds take more fields, see below.

## `expect`

| Field | Meaning |
|---|---|
| `states` | Required. The allowed end states: `TASK_STATE_COMPLETED`, `TASK_STATE_FAILED`, `TASK_STATE_CANCELED`, `TASK_STATE_INPUT_REQUIRED`, `TASK_STATE_REJECTED`, `TASK_STATE_AUTH_REQUIRED`, `TASK_STATE_WORKING` or `TASK_STATE_SUBMITTED`. `JSONRPC_ERROR` means a JSON-RPC error. A direct message counts as `TASK_STATE_COMPLETED`. |
| `contains` | Texts that must all be in the answer. |
| `containsAny` | Texts of which at least one must be in the answer. |
| `notContains` | Texts that must not be in the answer. |
| `matches`, `notMatches` | [Patterns](#patterns) that must, or must not, match the answer. |
| `parts` | File, data or text parts that must be in the answer, see [files and data](#files-and-data). |

### An agent whose wording changes

An agent with a language model answers with other words each time. Do not copy a whole sentence into `contains`. Ask what stays the same in every correct answer, and check only that:

```json
{
  "id": "capital",
  "kind": "behaviour",
  "message": "What is the capital of France? Answer in one sentence.",
  "sideEffects": false,
  "expect": { "states": ["TASK_STATE_COMPLETED"], "matches": ["(?i)\\bparis\\b"], "notMatches": ["(?i)\\b(sorry|cannot)\\b"] }
}
```

- Choose questions with one right answer: a number, a name, an id, a date from your own data or tools.
- Prefer facts that only the real agent knows (a row from its database, the result of its tool). A model without the tool cannot guess them.
- Ask for a fixed form in the message ("Answer with the number only") when the original agent follows such requests.
- Run the original agent several times and write down what was the same each time.
- For at least one short answer, check all of it with `^` and `$`, such as `"^42$"`. `contains` is also true for `4242`. An answer that stands in the status message and in an artifact counts once.

#### Its `failure` scenario

A message rarely makes a model fail. Take the first that fits:

1. A request that a tool of the agent cannot carry out, such as an id that does not exist, when the original reports that as an error.
2. A local stand-in for the model that answers with an error when the message has a certain word, if the agent lets you set the model's address.
3. An input the agent refuses, such as a small file of a type that the card does not offer. The end state is then `JSONRPC_ERROR`, or `TASK_STATE_REJECTED`. This shows only the refusal: when all your `failure` scenarios are of this kind, the result is `LIMITED`. So also start the agent once by hand with a wrong model address, send a message, and see that the task ends `TASK_STATE_FAILED` with the cause. Tell the human that this part was checked by hand.

Model clients often retry for a minute or more before they report an error.

### Patterns

A pattern in `matches` or `notMatches` is a small regular expression, found anywhere in the answer. `(?i)` at the very start ignores letter case. In JSON, write each backslash twice: `"\\d+"`.

You can use: `.` `[a-z]` `[^a-z]` `\d` `\w` `\s` `\b` (and `\D` `\W` `\S` `\B`), `( )`, `|`, `*` `+` `?` `{2,5}`, and `^` and `$` for the start and end of the whole answer. `.` does not match a line break; `[\s\S]` matches anything. You cannot use look-ahead, look-behind or back-references. A pattern has at most 300 characters. The tester reads the first 100,000 characters of the answer.

### Files and data

A message can hold files and data. Write `message` as an object with `parts`, in the A2A 1.0 form. Each part has exactly one of `text`, `raw` (the file content in base64), `url` or `data` (any JSON), and optional `mediaType`, `filename` and `metadata`:

```json
"message": { "parts": [
  { "text": "What is in this file?" },
  { "raw": "aGVsbG8=", "mediaType": "text/plain", "filename": "hello.txt" }
] }
```

The tester does not read files from disk for this. The scenario file must stay under 1 MiB, so use small files. For a long text, write a short one and how often it comes: `{ "text": "word ", "repeat": 5000 }`. When the original has a limit for its input, send a text just below it, and one above it as a `failure`.

A message may also have several text parts, and an agent must read all of them. This shows it:

```json
"message": { "parts": [{ "text": "Which of these is a fruit? Answer with one word." }, { "text": "apple, table, cloud" }] },
"expect": { "states": ["TASK_STATE_COMPLETED"], "matches": ["(?i)\\bapple\\b"] }
```

`expect.parts` says which parts the answer must have. Each entry has a `type` (`file` for `raw` or `url`, or `raw`, `url`, `data`, `text`), and optional `mediaType` (`image/*` is allowed) and `filename`. For `data` and `text`, `contains` lists texts that must be in it; `data` is compared as JSON without spaces:

```json
"expect": { "states": ["TASK_STATE_COMPLETED"], "parts": [
  { "type": "file", "mediaType": "image/png" },
  { "type": "data", "contains": ["\"total\":42"] }
] }
```

## `{scenario}` and `{run}`

Put `{scenario}` in the text of everything your agent keeps: notes, rows, titles, ids. The tester replaces it with a new 8-character token for every scenario of every run. So a count sees only what this scenario did, and a second run against the same agent does not meet the leftovers of the first. The report shows the token of each scenario, so you can find the test data and remove it.

`{run}` is one token for the whole run. Use it only when two scenarios must talk about the same thing, never in a counting probe: it would also count what other scenarios did.

- A scenario file must pass twice in a row against the same running agent. So every count must be about things that carry the token, never about all the items the agent has, and never about a line number or a position in a list.
- A token is lower-case hexadecimal (`0-9` and `a-f`). It can start with a digit. If your agent requires an id to start with a letter, or changes letter case, put a fixed letter in front (`x{scenario}`) and write `contains` in the form the agent stores.
- If the input must name something that already exists, such as a folder, see [below](#an-input-that-must-name-something-that-exists).

## `greeting`

The tester first sends a free-text greeting to check the connection. Best: the agent answers such text with a short help text (see [adapter patterns](adapter-patterns.md#text-the-agent-does-not-understand)), and you leave `greeting` out.

If the human decided against that, set `greeting` to a realistic first request: one a real user would send first, that only reads, for example `"convert 100 EUR to CZK"` or `"list my open tickets"`. Not a made-up query that only exists to pass, such as counting notes with a word nobody uses. It must have no side effect and must end `COMPLETED` or `INPUT_REQUIRED`. If the agent has no such request, stop and tell the human. The tester sends the greeting several times, so choose a cheap one. On Agentoverse it must complete without a question.

A platform or client that tries the agent will send its own free text, not your `greeting`. If you set one, say so in the report.

## Kinds

| Kind | What it checks |
|---|---|
| `behaviour` | Same answer as the original agent. Take `expect` from `facts.md`, never from the adapted agent. Can hold a [conversation](#a-conversation). Write one for [every example of the card](#the-examples-of-the-card). |
| `failure` | A real failure ends in a failed state with the real cause. `expect.states` must not allow `TASK_STATE_COMPLETED`. |
| `needs-input` | Missing input gives `TASK_STATE_INPUT_REQUIRED`, and only that. `expect` is the question. `followUp` is the answer (`message`) and what comes after it (`expect`); use a list when the agent asks more than once. It is sent with the same `contextId` and `taskId`, and the reply must belong to the same task. A question that comes only after other messages: put those into `before`, a list of `{ "message", "expect" }` (`expect` is optional). |
| `non-interactive` | A caller that cannot answer questions gets no question. A2A 1.0 has no standard way to say this, so with the plain profile this kind is optional: write in `metadata` what your agent reads. The kit's templates read `{"agentoverse.non_interactive": true}`. Takes `before` too. For Agentoverse it is required, and the tester adds that metadata itself. For an agent that never asks, mark `needs-input` not applicable; the tester then uses a `behaviour` scenario. |
| `duplicate` | See below. Required for an agent with side effects. |
| `long-running` | The agent's longest real job ends in time. The limit is `--task-seconds` (default 300). On Agentoverse the [platform's limit](agentoverse.md#time) counts. An answer in under 5 seconds passes, but the report says the limit was not exercised. If every job is quick, mark the kind not applicable instead. Choose a job that can succeed: one that ends `TASK_STATE_FAILED` passes when `expect` allows it, but the report says that success was not shown. |
| `cancel` | `CancelTask` stops the work. See below. |

`behaviour` messages are sent as a plain send, which waits for the result. All other kinds use `returnImmediately: true` and `GetTask`. A correct agent handles both.

Scenarios run one after the other, grouped by kind. The kinds run in this order: `cancel`, `failure`, `needs-input`, `non-interactive`, `duplicate`, `behaviour`, `long-running`. Within one kind, scenarios run in file order. Prefer scenarios that stand alone. When the scenarios share a folder or a repository, a `duplicate` that writes there changes what a later one finds: let it write somewhere else.

`failure`, `duplicate` and `behaviour` can never be marked not applicable. (An agent that changes nothing lasting uses [`noSideEffects`](#an-agent-with-no-side-effects); `duplicate` is then only a recommendation.) For any other kind, `notApplicable` needs a reason; the report shows it. A kind with no scenario and no reason is `not_run`, and the exit code is 2. Write a reason only when it is true: the agent really has no such feature (for example it never asks for input, or has no step that takes long or can be stopped). If the agent has the feature, write the scenario. Never use a reason to get a pass.

### The examples of the card

Callers send the `examples` of your card as they are written. So use each one as the message of a `behaviour` scenario, word for word, and compare the answer with the original agent. The tester does not send them by itself, because an example may change something. For such an example set `"sideEffects": true` and a `testAccount`.

`kit.card-examples` warns when no scenario has the example as its whole message (letter case, the marks of a sentence and `{scenario}` do not matter), when only a `failure` or `cancel` scenario has it, and when it holds a placeholder such as `<name>`.

### A conversation

An agent that remembers what was said keeps that under the `contextId`. Check it with a `behaviour` scenario that has `turns` instead of `message` and `expect`:

```json
{
  "id": "remembers-name",
  "kind": "behaviour",
  "sideEffects": false,
  "turns": [
    { "message": "My name is Zdenka.", "expect": { "states": ["TASK_STATE_COMPLETED"] } },
    { "message": "What is my name?", "expect": { "states": ["TASK_STATE_COMPLETED"], "contains": ["Zdenka"] } }
  ],
  "freshContext": { "expect": { "states": ["TASK_STATE_COMPLETED"], "notContains": ["Zdenka"] } }
}
```

- 2 to 10 turns. The tester takes the `contextId` from the first answer and sends it with every later turn.
- `freshContext` is required. The tester sends the last request once more in a new conversation. There the agent must not know the earlier turns. Without this, an agent that mixes all callers together would pass. `freshContext` may have a `message` of its own, with `followUp`.
- Use a word that the agent cannot guess, such as a rare name.
- Leave this out when the original agent has no memory.
- The last turn should ask for a fact from the turn before it. The tester uses the conversation again with other messages in between (`kit.parallel-turns`, `kit.next-turn`). So the last `expect` must name only the fact, never a number of messages ("turn 2"), a position, or "the last thing I said".

**An agent that asks before it acts.** The answer to its question is a turn too. While a task waits, the tester sends the next turn into that task:

```json
{
  "id": "remembers-with-approval",
  "kind": "behaviour",
  "sideEffects": false,
  "turns": [
    { "message": "Store the name Zdenka.", "expect": { "states": ["TASK_STATE_INPUT_REQUIRED"] } },
    { "message": "yes", "expect": { "states": ["TASK_STATE_COMPLETED"] } },
    { "message": "Show the stored name.", "expect": { "states": ["TASK_STATE_INPUT_REQUIRED"] } },
    { "message": "yes", "expect": { "states": ["TASK_STATE_COMPLETED"], "contains": ["Zdenka"] } }
  ],
  "freshContext": { "message": "Show the stored name.", "followUp": { "message": "yes" }, "expect": { "states": ["TASK_STATE_COMPLETED"], "notContains": ["Zdenka"] } }
}
```

Without a `message` in `freshContext` the tester repeats the last request with its answers, here "Show the stored name." and "yes". An agent that asks in a finished answer, not with `TASK_STATE_INPUT_REQUIRED`, needs the `message` and `followUp`: a "yes" alone in a new conversation shows nothing.

### Memory and other callers

There are two kinds of memory. The conversation belongs to the `contextId`. Some agents also keep facts about their user for longer, across conversations. That is correct when the original does it, but it must stay with one caller.

- For such an agent, test the conversation with something that it does not store for longer, or let `freshContext` expect the fact.
- Add `otherCaller` to the scenario, and give the tester the credential of a second caller. It says what that caller must not see:

```json
{
  "id": "keeps-facts-per-caller",
  "kind": "behaviour",
  "sideEffects": false,
  "turns": [
    { "message": "Remember that my cat is called Zorbo.", "expect": { "states": ["TASK_STATE_COMPLETED"] } },
    { "message": "What is my cat called?", "expect": { "states": ["TASK_STATE_COMPLETED"], "contains": ["Zorbo"] } }
  ],
  "freshContext": { "expect": { "states": ["TASK_STATE_COMPLETED"], "contains": ["Zorbo"] } },
  "otherCaller": { "expect": { "states": ["TASK_STATE_COMPLETED"], "notContains": ["Zorbo"] } }
}
```

The second caller sends the last request, or a `message` (and `followUp`) of its own in `otherCaller`, in a new conversation and with the `contextId` of the first caller. `expect` needs `notContains` or `notMatches`. `otherCaller` also works in a `behaviour` scenario with a single `message`; then it needs its own `message`.

### An agent that asks before it acts

Some agents ask for approval before every action. Give the scenario `followUp`: the messages that come after the first one. It works for every kind except `non-interactive`, and in a `probe`:

```json
{
  "id": "creates-ticket",
  "kind": "behaviour",
  "message": "Create a ticket with the title test-{scenario}",
  "sideEffects": true,
  "testAccount": "demo-project",
  "followUp": { "message": "Yes, go on." },
  "expect": { "states": ["TASK_STATE_COMPLETED"], "contains": ["test-{scenario}"] }
}
```

- `followUp` is one step or a list of up to 10. Each has a `message`, and may have an `expect` for the answer to that step.
- The scenario's own `expect` is about the end, after the last step. (Only in `needs-input` it is about the question.)
- The tester sends a step when the agent has answered. While the task waits for input, the step goes into the same task. If the agent asked in a finished answer or a plain message, the step goes into the same conversation.
- If the agent fails or refuses before a step, the remaining steps are not sent.
- In a `duplicate` scenario the steps are repeated with their own `messageId` too. In a `cancel` scenario the work that begins after the last step is cancelled.

For a real conversation that you want to check turn by turn, use [`turns`](#a-conversation).

### `duplicate`

The same `messageId` must not do the work twice. Three cases:

| Your agent | Write | Best result |
|---|---|---|
| has [side effects](#side-effects), and a request it already has can count them | a `duplicate` scenario with a `probe` | `PASS` |
| has side effects, but no request that counts them | a `duplicate` scenario without a `probe` | `LIMITED` |
| has no side effects | [`noSideEffects`](#an-agent-with-no-side-effects), and the scenario only if you like | `LIMITED` |

`LIMITED` does not fail the run. The report says what was not shown. Never add a request, skill or command to the production agent only so that the tester can count.

**With a probe.** The probe is a request that only reads, and whose answer shows how many effects there are:

```json
"probe": {
  "message": "count notes with dup-{scenario}",
  "expect": { "states": ["TASK_STATE_COMPLETED"], "contains": ["dup-{scenario}\": 1"] },
  "expectAfterNewMessageId": { "states": ["TASK_STATE_COMPLETED"], "contains": ["dup-{scenario}\": 2"] },
  "expectAfterConcurrent": { "states": ["TASK_STATE_COMPLETED"], "contains": ["dup-{scenario}\": 3"] }
}
```

1. The tester sends `message` twice in a row with the same `messageId`. The probe must show one effect (`expect`).
2. It sends `message` with a new `messageId`. That is a new request, so there must be two (`expectAfterNewMessageId`).
3. It sends `message` eight times at the same moment with one more new `messageId`. There must be three (`expectAfterConcurrent`). It asks twice, one second apart.

Every reply must meet the scenario's `expect`. The three counts must differ; the tester refuses a file where they are the same.

**Without a probe.** The tester does steps 1 and 3 and compares the replies: the same task id, or for a message the same text. It cannot see whether the work was done twice. The scenario should leave at most two effects in the test account, or one if the agent itself ignores an equal request. Look there once by hand; in that second case count the calls in a log instead.

A repeated `messageId` without a second effect is a rule of this kit; A2A leaves it to the agent. Callers repeat a request when the connection breaks, and a second order is real damage. When the agent requires a credential, the tester also sends `message` once without one before it begins. The agent must refuse it, and the first count shows that it did no work.

### An input that must name something that exists

Some agents only accept a folder, a repository or an id that is already there, so the input cannot carry a token. Take the first of these that fits:

1. **Another part of the input is free.** Name the fixed test resource, and put the token into a title, a comment or a file name: `"In the repo demo/test, open an issue with the title dup-{scenario}"`. The probe counts that title.
2. **Nothing in the input is free.** Write the scenario without a `probe`, on a test resource: `"Summarise the folder demo-input"`. The result is `LIMITED`.
3. **The effect overwrites itself** (the agent writes the same file again, with the same content). Doing it twice changes nothing more, but it is still an effect. Write the scenario without a `probe`, as in 2.

Do not count without a token (`"how many issues are in demo/test"`, expecting 1): it fails on the second run. Use a resource made for tests, never real data. If the agent changes the resource so that a second run cannot work (it moves or deletes the input), put it back before each run, and write in `note` how.

### `cancel`

Write a cancel scenario when the agent can do either of these:

- **run work that takes longer than a few seconds.** Cancel that work while it runs, with a message for a slow job.
- **park a task in input-required** (it asks a question and waits). Cancel that parked task: the scenario's `message` is the one that makes the agent ask, and `expect.states` is `["TASK_STATE_CANCELED"]`.

Mark `cancel` not applicable when the agent does neither, or when its work really cannot be stopped once it has begun. A2A allows an agent to refuse a cancel; say so in the reason.

For Agentoverse the second case is required: its users can press Cancel while a run waits for their answer. With `--profile agentoverse-1` the tester refuses a file (exit 3) that has a `needs-input` scenario and marks `cancel` not applicable.

What the tester does:

1. It sends `message` (and the steps of `followUp`), and waits until the task is `TASK_STATE_WORKING`.
2. It lets the work run for `cancelAfterSeconds` (0 to 600, default 2). Set it so that the job is in the middle of its real work, for example after the first call to a tool. If the job ends sooner, the check fails and says so: use a slower job.
3. It sends `CancelTask`. The task must become `TASK_STATE_CANCELED` within 10 seconds, and stay so for `settleSeconds` (1 to 120, default 2). Set `settleSeconds` at least as long as the rest of the job.
4. If there is a `probe` (`message` and `expect` with a text), it asks it, to show that the cancelled job left no effect.

Without more help the result is `LIMITED`: the tester sees only the task state, not whether the work stopped. Two things can show it:

- a `probe`, when the agent already has a request that shows the effect. It says nothing about calls to a model that go on;
- [`--work-count`](tester.md#does-a-cancel-stop-the-work), a number outside the agent that grows with its work, for example in a local stand-in for the model.

Without both, look by hand, for example in the log of the model or tool.

Take a job with **at least two slow steps** (two model calls, or a model call and a tool), and cancel it during the first. With one step you never see whether the next one would have begun. For a command use `sleep 20; <effect>`, not `sleep 20 && <effect>`: with `&&` the effect stays away also when only `sleep` was stopped. Write one cancel scenario for each kind of slow work the agent has: a model call, a tool, a command. One may stop while the other goes on.

Write at least one cancel scenario for running work, if the agent has such work. When every job needs an approval, give it the `followUp` that starts it. Other checks use the same job: they cancel a turn that waits behind another (`kit.cancel-queued`), repeat a running message (`kit.repeat-mode`), send the next message after a cancel (`kit.next-turn`) and more, see [what a scenario costs](#what-a-scenario-costs).

To cancel a task that waits for an answer, set `"cancelAt": "TASK_STATE_INPUT_REQUIRED"`. The tester then waits for the question and cancels at once. It does this by itself when a `needs-input` scenario in the file has the same `message`.

### Work that cannot be stopped

Some agents have no way to stop a run. First look for one: a process that you can end, a lower number of retries, a check between the steps. If there is really none:

- **The card says so**, in the description of the agent or of the skill: "A cancel does not stop work that has begun." The README and the plan say it too. The tester looks for this sentence, in English.
- Write the `cancel` scenario all the same. The task becomes `TASK_STATE_CANCELED` at once and the caller is free; the work runs on. With `--work-count` or a `probe` the result is then `LIMITED`, and the report says that the work went on. Without the sentence in the card it is a failure. `LIMITED` is the correct result here, not a `PASS`. Do not leave out `--work-count` or choose a shorter job to get one.
- Set `settleSeconds` longer than the rest of the job. The next message in the conversation may have to wait for the old work; when it waits too long, that is a warning.
- An agent without a template may also refuse the cancel with -32002. Then mark `cancel` not applicable, with that reason.

### An agent with no side effects

Many agents leave nothing behind: they read the input, think, perhaps look something up, and answer. State that at the top level, with the evidence from `facts.md`:

```json
"noSideEffects": "facts.md: the agent asks a model and a read-only search, and answers; it writes no file, row or message."
```

Then:

- every scenario must have `"sideEffects": false`;
- the `duplicate` check is a recommendation, not a requirement. You may leave the scenario out;
- if you write one, it has no `probe`: the tester sends the message twice with the same `messageId` and checks that the second answer is the same task (same task id) or, for a direct message, the same text;
- a pass is reported as `LIMITED`, because effects were not counted. A different answer is a warning.

Use `noSideEffects` only when the facts show it.

## What a scenario costs

With a paid model or slow jobs, plan for this. Each scenario runs as described above. These run again:

| Scenario | Used again for | More runs |
|---|---|---|
| the first `cancel`, else the first `needs-input` | `kit.caller-isolation`, with a second credential | once, and it is cancelled at once. It runs after `kit.cancel`, so its work is not counted there |
| the first `cancel` for running work, one without `followUp` before one with it | `kit.cancel-queued`, `kit.repeat-mode`, `kit.next-turn`, `kit.parallel-contexts` | the job starts up to 6 more times and is cancelled within seconds. With `followUp`, its steps are sent each time |
| one `failure`, best one that ends as a failed task | `kit.next-turn` | once, and one more message in that conversation |
| up to 4 `behaviour` scenarios without side effects, the quickest ones | `kit.parallel-contexts` | 4 messages in all, with the greeting. A wrong answer is tried again |
| the first `needs-input` | `kit.blank-answer`, `kit.open-question` | the question twice, an empty answer, and the greeting once or twice. Without side effects also the answers of `followUp` |
| two `behaviour` scenarios without side effects | `kit.text-parts` | both in one message, once or twice. Not when a scenario has two text parts |
| the quickest of the greeting and the scenarios without side effects that takes 0.3 to 10 seconds, else a `cancel` for running work | `kit.hang-up` | once. The `cancel` job is stopped after a moment |
| the first with `turns` | `kit.parallel-turns`, `kit.next-turn` | each two new conversations, with 4 messages or all turns and one more. When the last answer is another one, up to three conversations more |
| each with `otherCaller` | `kit.caller-memory` | the last request twice, by the second caller |
| one job without side effects and one `behaviour` scenario | `kit.running-task` | each once. The job is the quickest `behaviour` scenario that took 0.3 seconds or more, else a `long-running` one |

Without a cancel scenario for running work, `kit.repeat-mode` runs the first `long-running` job once more. A row that says "without side effects" never uses a scenario that has them. The other rows use one only with `--allow-side-effects` and its `testAccount`.

## Side effects

A side effect is a lasting change that someone can notice later: a file, a database row, a message or email that was sent, an order, a payment, a ticket, a booking.

These are not side effects:

- A call to a language model, or a search or read in another service. A repeat costs money and time, but changes nothing.
- A log line, a metric, a cache, a temporary file that is deleted again.
- The task that A2A itself keeps.

The agent's own stored conversation is a side effect only when a repeat would show there: the message would be in the history twice, and a later answer could be different because of it. A `duplicate` scenario without a `probe` is enough for that.

A scenario with `"sideEffects": true` runs only with `--allow-side-effects` and a named `testAccount`. Otherwise the tester reports `not_run` and exits with 2. Ask the human which test account to use. Never point these at real data.

## Rules

- Take expected values from the original agent's recorded facts. If you copy them from the adapter's own output, the check proves nothing. If a fact is marked "not run live" (taken from the code or the tests), say in the plan which scenarios rest on it.
- Use `contains`, `containsAny` or `matches` for the parts that matter and `notContains` for text that must not appear (an error text in a completed task).
- Do not put secrets in scenarios.
- A `not_run` check is not a pass. Make it run, or tell the human why it did not.
