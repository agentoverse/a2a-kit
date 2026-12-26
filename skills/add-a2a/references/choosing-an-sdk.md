# Choosing an SDK

Take the first way that fits. Do not write the wire format yourself.

1. **The agent's framework has an A2A 1.0 server** ([table](#frameworks-with-their-own-a2a-server)), and it runs the same agent that your product runs: use it, run the tester, and fix what it finds. It does not fit when the project builds the agent anew for each request, or keeps sessions, approvals, limits or error handling in its own code around the agent: the framework's server would skip them.
2. **A template inside the agent's process**, when the [rule below](#inside-the-process-or-a-bridge) allows it.
3. **The same template as a [bridge](#a-bridge)**, in every other case.
4. **The human wants one process in Go, Java, .NET or Rust**: the [official SDK](official-sdks.md) of that language and every point of [adapter patterns](adapter-patterns.md), written by hand.

## Inside the process or a bridge

**Inside**, when all four are true:

1. The agent runs on Python 3.10+ or Node 20+, and the A2A SDK installs next to it without changing a version it needs ([dependencies](#dependencies)).
2. You can call one function, class or handler that holds everything the agent does: its history, approvals and limits too. An agent that is a server with its own users, sessions or limits has them in its routes, so call the routes.
3. Two runs at the same time do not disturb each other. Current folder, global variables and one open session are the usual reasons why they do. One object for each conversation is often the cure.
4. A run can be stopped. If not, what goes on after a cancel is at most one short call that changes nothing.

**A bridge**, when one of them is false. It calls what exists: the HTTP API first, else the command, else a [child process](shapes/child-process.md) that runs the library. Take the next one when the one before loses something that the product has, such as its memory between messages, its approvals or a way to stop a run. If something is lost all the same, tell the human in the plan.

## Frameworks with their own A2A server

Read in the source of the released packages on 2026-12-25. None was run with the kit's tester. Names and versions change quickly, so look at the framework's current documentation.

| Framework | Version read | Serves | Notes |
|---|---|---|---|
| Google ADK, Python | `google-adk` 2.17.1 | 1.0 with `a2a-sdk` 1.x installed, 0.3 with the old one | `to_a2a()`. Also answers 0.3 calls |
| Google ADK, Go | `google.golang.org/adk/v2` 2.11.0 | 1.0 in `server/adka2a/v2` | the package `server/adka2a` is the old one |
| Google ADK, TypeScript / Java | `@google/adk` 2.7.0 / `google-adk-a2a` 2.0.1 | 0.3 | |
| OpenAI Agents SDK, Python | `openai-agents[a2a]` 0.30.0 | 1.0 | an executor (`A2AExecutor`); you build the server around it |
| Agno | `agno[a2a]` 3.3.6 | 1.0, and 0.3 unless `enable_v0_3_compat=False` | |
| AG2 | `ag2[a2a]` 1.4.4; 0.14.0 | 1.0; 1.0 and 0.3 | 0.x is the line with the `autogen` module |
| BeeAI | `beeai-framework[a2a]` 0.1.87, npm 0.1.33 | 1.0, and 0.3 (a setting) | |
| Pydantic AI | `fasta2a` 2.1.1, `agent_to_a2a()` | 1.0 method names and card | own implementation; no check of `A2A-Version` found |
| Microsoft Agent Framework | Python `agent-framework-a2a` 1.0.0b261215, .NET `Microsoft.Agents.AI.Hosting.A2A.AspNetCore` 1.29.0-preview | 1.0 | previews |
| LangGraph server | `langgraph-api` 0.20.7 | 1.0 and 0.3 | Elastic License 2.0 |
| Mastra | `@mastra/server` 1.91.0 | 1.0 only when the `A2A-Version: 1.0` header is sent, else 0.3 | this is also true for the card, which is at `/.well-known/<agent>/agent-card.json` and needs a login by default |
| Amazon Bedrock AgentCore | `bedrock-agentcore[a2a-v1]` 1.30.0 | 1.0 and 0.3 | the extra `a2a` installs the 0.3 SDK |
| Spring AI (community) | `spring-ai-a2a-server` 0.4.0 | uses the 1.x Java SDK | only its dependencies were read |
| CrewAI, Strands Agents (Python, TypeScript), NVIDIA NeMo Agent Toolkit, VoltAgent | 1.15.54; 1.71.0, 1.30.0; 1.10.0; `@voltagent/a2a-server` 2.0.3 | 0.3 or older | use the template |

A framework that serves only 0.3 also pins the 0.3 SDK. Do not install its A2A extra together with the template.

What such a server usually leaves to you: keys, repeated messages, limits, clean errors, and the check that a missing version header is refused. Where 0.3 is on by default, switch it off unless you need it. If you end up replacing most of it, use the template.

## Dependencies

The agent keeps its versions. **Try before you install**, because an install can move a version without a warning:

```bash
uv pip freeze --exclude-editable > now.txt  # or: pip freeze --all --exclude-editable > now.txt
uv pip install --dry-run -c now.txt "a2a-sdk[http-server]==1.4.1" "sse-starlette>=3.3.0"   # pip has the same options
```

`now.txt` holds what is installed, without the project itself, whose path is not allowed there. So the dry run fails and names the package if one of them would have to change. Then use a bridge with its own environment, or ask in the plan for the change. With npm, read the list of `npm install --dry-run --save-exact <package>@<version>`. After the install, run `uv pip check` (`pip check`, `npm ls`) and the agent's tests.

- **A package is already locked** (often `uvicorn`): keep the project's version, and add only the A2A SDK. The Python template does not start with a version that is too old, and names it. `sse-starlette` 3.3 needs `starlette` 0.49.1 or newer: a project that pins an older FastAPI gets a bridge.
- **`requirements.txt`**: a file with exact versions can be the limit itself (`-c requirements.txt`). One with only lower limits (`>=`) limits nothing: use `now.txt`. If the file is generated, put the new pins into its source file or a separate `requirements-a2a.txt`.
- **No lock file**: `uv add`, `npm install` and others may move every loose dependency to its newest version and write a new lock file. Install only the new packages into the environment you inspected, write exact pins by hand, and add the limits that the agent needed to run ([inspecting](inspecting-an-agent.md#run-it)). A new lock file is a decision for the plan.
- **Monorepo**: add the packages to the agent's package with the workspace's own tool. The lock file at the root changes; list it in the plan. If the workspace has a conflict that is not yours, put the bridge into a folder of its own, outside the workspace.

With a template, pin the versions that its README names. Without one, look up the newest stable version that serves protocol 1.0 ([web reads](local-runs.md#web-reads)).

### TypeScript and JavaScript

- **CommonJS**: the template compiles with `"module": "node16"` or `"nodenext"`; do not change the project's `"type"`.
- **JavaScript without TypeScript**: compile the two template files once and copy the `.js` files. Tried in a project with and one without `"type": "module"`:

  ```bash
  npx tsc --module nodenext --target es2022 --skipLibCheck --types node a2aAgent.ts
  ```

- **Bun**: the TypeScript template ran in one trial with Bun 1.5.0. The template's own tests run only on Node.

## A bridge

A small program next to the agent, made from a template.

- It has its own folder, manifest and lock file. The agent's files do not change. `a2a-kit/` and `a2a-kit.lock.json` stay in the agent's folder, where step 1 put them.
- Take the template language that the owner can run most easily. A Python bridge in a project of another language needs `__pycache__/` and `.venv/` in a `.gitignore` of its own; a TypeScript bridge needs its own `package.json` and `tsconfig.json`.
- Say in the plan that there are two processes, and how both start and stop. If the agent is a one-shot command, there is only the bridge.
- An HTTP agent behind a bridge listens on a private address only. If it has no setting for that, close its port with the container or the firewall, and tell the human.
- **Go** has a third way: a second module in a subfolder that imports the agent's public packages with `replace ... => ../`. One process, and the agent's `go.mod` stays as it is. Copy the agent's own `replace` lines, and compare `go list -m all` of both: some versions may differ.

## A newer language version

Never raise it silently. Recommend a bridge, unless everybody can follow. If the human wants to raise it, the plan names the old and the new version and what follows: CI images, the deployment image, every developer's machine, and every project that imports this one. Run the agent's own tests again afterwards.

## An agent that already speaks A2A 0.3

0.3 and 1.0 differ in method names, field names and shapes. A caller of one cannot use the other. Ask the human whether 0.3 callers exist.

- **None**: move to 1.0 only.
- **Some**: serve both for a time. List the 1.0 interface first in the card. The Python and TypeScript SDKs have a 0.3 compatibility mode; the templates do not offer it, so keep the old 0.3 address running beside the new one. The tester checks 1.0; test the 0.3 side by hand.

Bring the agent's README up to date in both cases.
