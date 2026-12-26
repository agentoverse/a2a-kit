# Changelog

Versions before 1.0 may change files and options in any release. How to move to a new version: [Update](README.md#update).

## 0.5.0

For any existing agent, with or without a platform.

### Added

- **Templates** for Python and TypeScript: a tested runtime that you copy (keys, limits, repeated messages, conversations, cancel, clean errors) and one short agent file that you write. For other languages the same template works as a bridge.
- In the templates: `turn.session` keeps one process, client or thread for each conversation, up to `A2A_MAX_SESSIONS`, and closes it; `start_command` / `startCommand` starts a program that goes on running, with or without a standard input; a caller is told when an earlier conversation is gone; a question can carry files and data; `lifespan` / `onStart` and `on_close` / `onClose` for the start and the end of the server; the A2A keys are taken out of the process environment; one of several callers cannot take the last place; when a model service fails, the caller reads that and its HTTP status; for Agentoverse the time limit follows the task transport in the card.
- A plain A2A 1.0 profile, `a2a-1.0`. It is the default of the tester. The rules of Agentoverse run with `--profile agentoverse-1`.
- Checks of the tester for keys and separate callers, empty messages and answers, files the agent cannot read, broken and oversized requests, streaming, repeated and parallel messages, conversations at the same time, the message after a cancel or a failure, and cancelling a waiting task.
- `--work-count` for the tester: shows whether cancelled work went on. `--messages-per-minute`: for an agent with a limit of its own. In a scenario: `otherCaller` (a second caller must not get the first one's memory), `before` (messages that lead to a question) and `repeat` (a long text).
- With `--profile agentoverse-1` the greeting goes out as the platform sends it, as a run in which nobody can answer, and `stepBudgetSeconds` must be written as a whole number.
- `scripts/local.mjs`: makes test keys, finds a free port, waits for a server.
- Guides: a table of agent shapes with one short recipe for each (functions, commands, agents that ask while they run or store their pause, ACP, HTTP services, chat bots, web pages, MCP servers, hosted agents and more), security, harness permissions, the official SDKs by hand, Agentoverse.
- An example of a bridge to a Go program.
- `SECURITY.md`, `CONTRIBUTING.md`, this file and automatic tests.
- `run_command` and `start_command` stop everything a program started, also commands in a session of their own. A result says apart whether the answer (`truncated`) or only the log (`stderr_truncated` / `stderrTruncated`) was cut.
- The tester says `LIMITED` when it saw only refusals and no failed work, and when work cannot be stopped and the card says so. Work that goes on after a cancel without a word in the card is a failure.
- Guides: who may approve an action, key stores of the operating system, two runs at once, answers in files, services with a run id.
- [EVIDENCE.md](EVIDENCE.md): what happened on 41 real agents.
- When the card takes files, the templates accept requests up to 10 MiB instead of 1 MiB.

### Changed

- The skill has 5 steps and is shorter. Test keys are files made by `local.mjs`; you no longer set variables before you start your coding agent.
- Both notes examples use the templates and keep the notes of each caller apart.
- Every check says whether it is a rule of A2A, of the platform or of this kit.
- `sdk.mode` in the lock file: a separate process is now called `bridge`. `source` in the report is `published`, not `live`, after a run with `--profile-url`.

### Removed

- `references/registration.md`; registration is in `references/agentoverse.md`.
- The allow-lists for each language in the README. There is one, with its limits, in `references/harness-permissions.md`.
- `examples/tools/wire-check.mjs`; the tester covers it.

## 0.4.1 and older

Previews that were not announced.
