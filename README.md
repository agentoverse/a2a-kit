# a2a-kit

Version 0.5.0. Files and options may change before version 1.0; see the [changelog](CHANGELOG.md).

You have an agent. a2a-kit makes it reachable over [A2A](https://a2a-protocol.org) 1.0 (Agent2Agent), the open protocol with which agents and clients call each other. What the agent does stays the same.

It is for the owner of an existing agent in any language or framework: a function, a command, an HTTP service, a chat bot, an MCP server, or a hosted agent without source. You do not need to know the protocol. Your coding agent does the work, and you approve it.

## What you get

- **A skill**, `add-a2a`: instructions with which a coding agent inspects your agent, writes a plan, builds, tests and reports. It stops for your approval before it changes your agent and before a deployment.
- **Templates** for [Python](skills/add-a2a/templates/python/README.md) and [TypeScript](skills/add-a2a/templates/typescript/README.md): a tested runtime you copy, and one short file you write. For other languages, and when the packages do not fit together, a template runs beside your agent as a small bridge.
- **A tester** that sends real A2A requests and says what passed, what failed and what was not checked.
- **[Examples](examples/README.md)** in Python, TypeScript and Go, before and after.

The files are copied into your project and are yours. The official A2A SDK does the protocol. No telemetry.

## Quick start

You need Node.js 20 or newer, and Python 3.10 or newer if you use the Python template.

1. Get the kit at a fixed version:

   ```bash
   git clone --depth 1 --branch v0.5.0 https://github.com/agentoverse/a2a-kit.git
   ```

2. Copy the folder `skills/add-a2a` into your agent's repo. Most coding agents read `.agents/skills`:

   ```bash
   mkdir -p <your-agent>/.agents/skills
   cp -R a2a-kit/skills/add-a2a <your-agent>/.agents/skills/
   ```

   Claude Code reads `.claude/skills` instead. On Windows, copy the folder in File Explorer.

3. Open your agent's repo in the coding agent and write: **"Use the add-a2a skill to add A2A to this agent."**

It writes `a2a-kit/plan.md` and waits. Read the decisions at the top, above all who may call the agent and what a caller can make it do. Then approve, or say what to change.

### Coding agents

From the documentation of each product, read on 2026-12-25. The folder name must stay `add-a2a`.

| Coding agent | Folder in the project | Folder for all projects | Start it by name | Tried with this kit |
|---|---|---|---|---|
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills` | `~/.claude/skills` | `/add-a2a` | yes, see [below](#what-was-tested) |
| [Codex](https://learn.chatgpt.com/docs/build-skills) | `.agents/skills` | `~/.agents/skills` | `$add-a2a` | not tested |
| [Cursor](https://cursor.com/docs/skills) | `.agents/skills` or `.cursor/skills` | `~/.agents/skills` or `~/.cursor/skills` | `/`, then choose it | not tested |
| [Gemini CLI](https://geminicli.com/docs/cli/skills/) | `.agents/skills` or `.gemini/skills` | `~/.agents/skills` or `~/.gemini/skills` | by asking; you confirm | not tested |
| [GitHub Copilot](https://docs.github.com/en/copilot/concepts/agents/about-agent-skills) | `.agents/skills`, `.github/skills` or `.claude/skills` | `~/.agents/skills` or `~/.copilot/skills` | by asking | not tested |

If it asks for approval too often or refuses commands: [harness permissions](skills/add-a2a/references/harness-permissions.md).

### Without skill support, or without a coding agent

- **A coding agent without skills**: copy the folder anywhere it can read, and write: "Read `<folder>/add-a2a/SKILL.md` and follow it for this agent."
- **By hand**: find your agent in the table of [agent shapes](skills/add-a2a/references/agent-shapes.md) and read its recipe, copy the two files of a template, fill in the card and `handle(turn)`, and run the tester. The [examples](examples/README.md) show the result.

## Only the tester

For an agent that already speaks A2A 1.0 you need nothing but the tester. It has no packages to install.

```bash
node a2a-kit/skills/add-a2a/scripts/verify.mjs --url https://agent.example.com --report report.json
```

- It sends about 40 requests, and some of them make the agent work. If the agent needs a key, put the whole header value in a file and add `--header-file "Authorization=<file>"`.
- Exit code `0`: every required check passed. `1`: one failed. `2`: one did not run. `3`: wrong usage.
- It checks the protocol by itself. To check your agent's answers, cancel or repeated orders, [write scenarios](skills/add-a2a/references/writing-scenarios.md). Without them these checks do not run, so the best exit code is `2`.
- Each check says whether it is a rule of A2A, of a platform or of this kit. All checks and options: [the tester](skills/add-a2a/references/tester.md).

## Limits

- A2A 1.0 over JSON-RPC only: no gRPC, no REST, no push notifications, no 0.3 clients.
- The templates keep their state in memory. Run one process; a restart forgets tasks and conversations. A conversation that keeps a process or a connection open ends after 15 minutes without a message, or earlier when many are open; the caller is told.
- A key says who may call, not what they may do. An agent with tools, files or a shell needs more: [security guide](skills/add-a2a/references/security.md) and [SECURITY.md](SECURITY.md).
- A full pass means that the agent follows A2A as far as the tester can see. It does not judge the answers of a model, and it is no approval by a platform.
- The kit prepares a [deployment](skills/add-a2a/references/deployment.md) but does not run one without your approval.

## What was tested

**On real agents.** In December 2026 a coding agent (Claude Code with Claude Sonnet) used the skill on 41 open source agents, in Python, TypeScript, JavaScript, Go, Rust, Java, Kotlin and C#. Each adapter passed the tester of its kit version. A second agent then looked for defects by hand. With version 0.5.0 it found about 2 for each project, down from about 3 with 0.4.1, and judged most adapters "usable with limits". So expect a working interface after one session, and one or two points to decide or to fix. All 41 were then registered on a local test instance of Agentoverse and called through it: all passed its compatibility check, and in the last run 813 of 813 calls ended as expected. The numbers, the projects and what did not work: [EVIDENCE.md](EVIDENCE.md).

**The kit itself**, on macOS, with version 0.5.0:

- The three examples with the tester, with two callers and without a key, in both profiles: exit code 0 each time.
- The Python template on Python 3.10, 3.11 and 3.14; the TypeScript template on Node 20, 22 and 26.

Not tested:

- Codex, Cursor, Gemini CLI, GitHub Copilot and other coding agents.
- Agents with a real language model. The trials used a local stand-in with fixed answers.
- The whole skill, and the templates, on Windows. The [test workflow](.github/workflows/test.yml) runs the tests of the tester on Linux, Windows and macOS, and the tests of the templates on Linux.
- A deployed agent on a public address, and the public Agentoverse.

## Update

1. Read the [changelog](CHANGELOG.md), and get the kit at the new tag.
2. Replace the whole `add-a2a` folder in your project.
3. Replace the copied runtime file (`a2a_runtime.py` or `a2aRuntime.ts`) with the new one, and install the SDK version that the template's README names. Your agent file stays.
4. Set `lastVerified` to `null` in `a2a-kit.lock.json`, run the tester, and [bring the lock file up to date](skills/add-a2a/references/lockfile.md).

## Agentoverse

Agentoverse is a platform where people run agents, alone and in workflows. It calls agents over A2A. You do not need it to use this kit.

If you want to offer your agent there, say so when the coding agent asks. It then follows the [rules of the platform](skills/add-a2a/references/agentoverse.md), adds `--profile agentoverse-1` to the tester, and prepares a checklist. You register the agent yourself, and an administrator of the platform approves it.

## Help and license

Questions and bugs: open an issue. Changes: [CONTRIBUTING.md](CONTRIBUTING.md). Vulnerabilities: [SECURITY.md](SECURITY.md). License: [Apache-2.0](LICENSE).
