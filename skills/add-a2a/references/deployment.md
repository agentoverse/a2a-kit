# Deployment

Two separate approvals: one to prepare files, one to run a deploy, push an image or open a tunnel. Never use credentials that you find on the machine.

## Ask once

Ask these together, with a suggested answer for each. If the human says "just prepare it", use the suggestions and list every placeholder in the report.

1. Where will it run? Suggestion: where the agent runs today, else one container.
2. What is the public `https` address? Suggestion: the placeholder `https://<your-agent-host>`.
3. How do secrets get there? Suggestion: the host's own secret store, as environment variables.

## What every host needs

| Need | How |
|---|---|
| The tested entry point | Start the same file that the tester checked. With a bridge, start the agent and the bridge. |
| `https` | The host or a reverse proxy handles TLS. A2A requires `https` in production (A2A spec). |
| The public address | `A2A_PUBLIC_URL`, without `/a2a`. The card tells callers this address, so a wrong one breaks every call. |
| Keys | `A2A_API_KEYS=<name>:<key>,...` from the secret store. How to make one: [authentication](authentication.md#how-it-works-with-the-template). |
| Listen address | `HOST=0.0.0.0` inside a container, `127.0.0.1` behind a proxy on the same machine. |
| Production mode | `NODE_ENV=production` or the like; no debug or reload option, so that no caller sees a stack trace. |
| **One process** | One replica, one worker, no scaling to zero. See below. |
| Memory | An agent that keeps a process for each conversation needs up to `A2A_MAX_SESSIONS` (32) times the memory of one. Measure one and set the limit. |
| Time | A plain send waits for the answer. The proxy or host must allow the longest answer, and must pass a stream on without buffering. |
| Health check | `GET /.well-known/agent-card.json` answers 200 without a key. It shows that the server runs, not that the model behind it works. |

The variable names are those of the templates; the README next to the template has all settings. In a public start the templates refuse to run without an `https` address and a key. Without a template, use your own names and build the same [start-up checks](adapter-patterns.md).

Other routes that the agent already had become public too when they share the port. Close them in the proxy or protect them, as the plan says.

## Why one process

The templates keep tasks, conversations and seen message ids in memory. With two processes, a caller starts a task in one and asks the other, which does not know it; and a repeated message can be done twice. A restart forgets everything: callers get "task not found" and must send again. For a deploy, stop the old process before the new one starts, and expect running work to be cancelled.

If that is not good enough (work that must survive a restart, more load than one process takes), you need a shared store for all of it: tasks, conversations and message ids. The kit does not have one.

## Kinds of hosts

- **A container host or a virtual machine**: fits. Set the number of instances to exactly one.
- **A function platform** (a new or frozen instance for each request): does not fit as it is. Work after the reply may be stopped, the next request can reach another instance, and the time limit is often short. Use it only if it can keep one instance running with the CPU always on. Otherwise run the A2A server on a small container host and let it call the function.
- **An agent hosted by somebody else**: only the bridge is deployed. It needs the credentials of that service, as a secret.

## Reverse proxy and path prefix

For a whole host, forward everything to the port. With [Caddy](https://caddyserver.com/docs/), which also gets the certificate:

```text
agent.example.com {
    reverse_proxy 127.0.0.1:9000
}
```

**Under a path**, such as `https://example.com/agents/chat`: set `A2A_PUBLIC_URL=https://example.com/agents/chat` and let the proxy remove the prefix.

```text
example.com {
    handle_path /agents/chat/* {
        reverse_proxy 127.0.0.1:9000
    }
    handle /.well-known/agent-card.json {
        reverse_proxy 127.0.0.1:9000
    }
}
```

The second block puts the card at the host root, where callers look first (A2A spec). Only one agent per host can have that place. For the others, give callers the full card address, or better, give each agent its own subdomain. Agentoverse reads the host root only.

The prefix rules were run with Caddy on one computer over `http`: the tester found the agent by the prefix and by the host root.

## A first try with a tunnel

A tunnel gives a local server a public `https` address, for a first test with a real caller. It opens your computer to the internet, so it needs the human's approval, a key, and an agent that is safe to call. Start the tunnel, set `A2A_PUBLIC_URL` to its address, start the agent on `127.0.0.1`, test, and stop both. The address usually changes with each start, so do not register it anywhere. No tunnel product was tested.

## A container

Python, with the two template files and `requirements.txt` in the folder:

```dockerfile
FROM python:3.13.18-slim-trixie
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
ENV HOST=0.0.0.0 PORT=8080
EXPOSE 8080
USER 10001
CMD ["python", "a2a_agent.py"]
```

TypeScript, with a `build` script that writes to `dist/`:

```dockerfile
FROM node:24.23.0-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24.23.0-trixie-slim
WORKDIR /app
COPY --from=build /app ./
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
EXPOSE 8080
USER 10001
CMD ["node", "dist/a2aAgent.js"]
```

Both were built and started with the unchanged templates on 2026-12-25, checked with the tester as below, and stopped cleanly.

- Write a `.dockerignore` first: `.git`, `.env*`, `.venv`, `node_modules`, `a2a-kit`. Without it, `COPY . .` can put keys into the image.
- Install as the project's lock file says ([local runs](local-runs.md)). Use the project's own Dockerfile when there is one.
- `USER 10001` works on every image, without a command that creates a user. If the agent writes files, make the folder before that line: `RUN mkdir -p /data && chown 10001 /data`.
- Use exact image tags, and check that they exist ([web reads](local-runs.md#web-reads)). Also seen on 2026-12-25: `node:22.23.5-trixie-slim`, `golang:1.26.11-trixie`, `ghcr.io/astral-sh/uv:0.13.13`, `mcr.microsoft.com/dotnet/aspnet:10.0.15`.
- No secret in the image, in the Dockerfile or in a build argument.

### Test the image

With approval, on a computer with Docker. Use names of your own and touch no other container.

```bash
docker build -t <name>-a2a-test .
docker run -d --name <name>-a2a-test -p 127.0.0.1:<port>:8080 -e A2A_PUBLIC_URL=https://agent.example.invalid -e A2A_API_KEYS <name>-a2a-test
node <skill>/scripts/local.mjs wait http://127.0.0.1:<port>/.well-known/agent-card.json
node <skill>/scripts/verify.mjs --url https://agent.example.invalid --connect-to http://127.0.0.1:<port> --scenarios a2a-kit/scenarios.json --report a2a-kit/report-container.json --header-file "Authorization=a2a-kit/.run/caller-a.txt" --other-header-file "Authorization=a2a-kit/.run/caller-b.txt"
docker rm -f <name>-a2a-test
docker rmi <name>-a2a-test
```

`-e A2A_API_KEYS` without a value takes it from the shell, so that no key is on the command line. Set it there from the test keys: the lines of `keys.txt`, joined with a comma.

Also start it once without `A2A_PUBLIC_URL` and once without a key. Both must end with an error. If you did not build the image, say "not built" in the README and in the report.

## Change a key

With the templates, two keys can have the same name; they are the same caller.

1. Make a new key and add it next to the old one: `A2A_API_KEYS=alice:<old>,alice:<new>`. Restart.
2. Give the new key to the caller, and wait until they use it.
3. Remove the old one. Restart.

If a key has leaked, remove it at once. Each restart forgets tasks and conversations. Give every caller a key of their own, so that you can remove one without the others.

## After the deploy

Run the tester once against the public address, with a key of its own that you remove afterwards. This calls the real agent and can cost money.

```bash
node <skill>/scripts/verify.mjs --url https://<host> --scenarios a2a-kit/scenarios.json --report a2a-kit/report-deployed.json --header-env "Authorization=AGENT_TOKEN"
```

`AGENT_TOKEN` holds `Bearer <key>` and is set by the human. Use `--allow-side-effects` only with a test account.

Add to the agent's README how the deployed form is started: image or command, variables without values, port, one process, how to change a key.

Report: what was prepared, what was built and tested and what was not, every placeholder, how callers get a key, and which old routes are open.
