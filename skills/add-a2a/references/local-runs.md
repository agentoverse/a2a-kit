# Local runs

How to install, run and stop things on macOS, Linux and Windows, with the project's own tools. `<skill>` is the folder that holds `SKILL.md`. Commands were run on macOS; the notes say what was not run.

## The project's package manager

Find the lock file and use the tool that wrote it. Use the project's own wrapper (`./mvnw`, `./gradlew`), scripts and `Makefile` targets first, when there are any. Installing can run code from packages: do it only in a project you trust.

| Lock file | Install as locked | Add a package | Run | Test |
|---|---|---|---|---|
| `uv.lock` | `uv sync --frozen` | `uv add "<package>==<v>"` | `uv run python <file>` | `uv run pytest` |
| `requirements*.txt` | `python3 -m venv .venv`, then `<venv python> -m pip install -r requirements.txt` | `<venv python> -m pip install -r requirements.txt "<package>==<v>"`, then write the pin into the file | `<venv python> <file>` | `<venv python> -m pytest` |
| `poetry.lock` | `poetry install` | `poetry add "<package>==<v>"` | `poetry run python <file>` | `poetry run pytest` |
| `package-lock.json` | `npm ci` | `npm install --save-exact <package>@<v>` | `npm run <script>` | `npm test` |
| `pnpm-lock.yaml` | `pnpm install --frozen-lockfile` | `pnpm add --save-exact <package>@<v>` | `pnpm run <script>` | `pnpm test` |
| `yarn.lock` | version 1: `yarn install --frozen-lockfile`; newer: `yarn install --immutable` | `yarn add --exact <package>@<v>` | `yarn run <script>` | `yarn run test` |
| `bun.lock`, `bun.lockb` | `bun install --frozen-lockfile` | `bun add --exact <package>@<v>` | `bun run <script>` | `bun run test` |
| `go.sum` | `go mod download` | `go get <module>@v<v>`, then `go mod tidy` | `go run .` | `go test ./...` |
| `Cargo.lock` | `cargo fetch --locked` | `cargo add <crate>@=<v>` | `cargo run --locked` | `cargo test --locked` |
| `pom.xml` (Maven) | `mvn -B compile` | edit `pom.xml` | the project's run goal | `mvn -B test` |
| `build.gradle*` | `gradle assemble` | edit the build file | `gradle run` | `gradle test` |
| `*.csproj` (.NET) | `dotnet restore`; with a `packages.lock.json` add `--locked-mode` | `dotnet add <project> package <package> --version <v>` | `dotnet run --project <project>` | `dotnet test` |

`<venv python>` is `.venv/bin/python` on macOS and Linux, `.venv\Scripts\python` on Windows. On Windows, `python3` is often called `python` or `py`.

Install and add were run for uv, pip, Poetry, npm, pnpm, Yarn 1 and 4, Bun, Go and .NET (without `--locked-mode`). Cargo, Maven and Gradle were not run.

An adapter starts the program itself, not `gradle run`, `mvn exec` or `npm run`: these put a process in between, and `gradle run` does not pass on standard input unless the build file says so.

**Do not upgrade the project by accident:**

- Compare the lock file before and after an add. Only new packages may appear; nothing may be gone or have another version. Else undo it, take the version of the package manager that wrote the file, or put in only the new entries by hand and install as locked. An old `@a2a-js/sdk` of the framework may move into a subfolder: `npm ls @a2a-js/sdk` shows both.
- Quote names with brackets, such as `"a2a-sdk[http-server]==<v>"`. Some shells treat brackets as a file pattern.
- No lock file, a generated `requirements.txt`, a package that is already there, or a version conflict: see [dependencies](choosing-an-sdk.md#dependencies). A fresh install that does not work: see [inspecting](inspecting-an-agent.md#run-it).

**A package in a monorepo:** work in the folder of the package that holds the agent. Add with the workspace option (`npm install -w <name>`, `pnpm --filter <name> add`). The lock file at the root changes then; list it in the plan. A bridge that must stay out of the workspace gets its own folder and manifest; with pnpm use `pnpm add --ignore-workspace`.

## Web reads

Read versions from the registry, not from memory:

| What | Address |
|---|---|
| Python | `https://pypi.org/pypi/<package>/json` |
| npm | `https://registry.npmjs.org/<package>/latest` |
| Go | `https://proxy.golang.org/<module>/@latest` |
| .NET | `https://api.nuget.org/v3-flatcontainer/<id in lower case>/index.json` |
| Java | `https://repo1.maven.org/maven2/<group with slashes>/<artifact>/maven-metadata.xml` |
| Rust | `https://crates.io/api/v1/crates/<crate>` |
| Docker Hub tag | `https://hub.docker.com/v2/repositories/library/<image>/tags/<tag>` (404: no such tag) |

To see how an SDK works, read the source of the installed version.

## Credentials for local tests

```bash
node <skill>/scripts/local.mjs keys a2a-kit/.run
```

This writes three files and prints no key. If the agent has a shell or file tools, let it work in another folder than the one with these files. Use a folder that is only for this: its `.gitignore` is replaced by one that ignores everything in it. If the folder was there before you began, look at it first, and stop if it holds a link.

| File | For |
|---|---|
| `keys.txt` | the server: `A2A_API_KEYS_FILE=a2a-kit/.run/keys.txt` |
| `caller-a.txt` | the tester: `--header-file "Authorization=a2a-kit/.run/caller-a.txt"` |
| `caller-b.txt` | a second caller: `--other-header-file "Authorization=a2a-kit/.run/caller-b.txt"` |

These keys are for this computer only. A deployed agent gets other keys, made by the human.

An agent without a template that reads its key from a variable of its own: the human sets that variable, or you give it a throwaway value for the local run. The tester can read a variable too (`--header-env`, see [the tester](tester.md)). Never ask the human to paste a key into the chat.

## Start, wait, stop

1. Get a free port: `node <skill>/scripts/local.mjs port`. If the agent has a fixed port in its code, check that nothing else uses it.
2. Start the server on `127.0.0.1` in the background. If your harness can run a command in the background, use that. Otherwise:

   macOS, Linux:

   ```bash
   A2A_API_KEYS_FILE=a2a-kit/.run/keys.txt <start command> --host 127.0.0.1 --port <port> > a2a-kit/.run/server.log 2>&1 &
   echo $! > a2a-kit/.run/server.pid
   ```

   Windows PowerShell (not run):

   ```powershell
   $env:A2A_API_KEYS_FILE = "a2a-kit/.run/keys.txt"
   $p = Start-Process <program> -ArgumentList "<arguments>" -PassThru -RedirectStandardOutput a2a-kit/.run/out.log -RedirectStandardError a2a-kit/.run/err.log
   $p.Id | Set-Content a2a-kit/.run/server.pid
   ```

3. Wait until it answers: `node <skill>/scripts/local.mjs wait http://127.0.0.1:<port>/.well-known/agent-card.json`. If it does not, read the log. With a bridge, look at the agent's own server too: it must listen only on `127.0.0.1`.
4. Test.
5. Stop it with the harness, or by its process id: `kill <pid>`, on Windows `taskkill /PID <pid> /T /F`. Then check that the port no longer answers. A start through `npm run`, `uv run` or `go run` can leave a child process behind: start the program directly, or find the process that listens (`lsof -nP -iTCP:<port> -sTCP:LISTEN -t`, `ss -ltnp`, or `Get-NetTCPConnection -LocalPort <port>`).

Stop only processes you started, never by name. Stop the server before every stop for the human and before your last message.

A request by hand, when you need one: write the body to a file, then

```bash
curl -s -i -X POST http://127.0.0.1:<port>/a2a -H "A2A-Version: 1.0" -H "Content-Type: application/json" -H @a2a-kit/.run/header.txt --data-binary @a2a-kit/.run/request.json
```

`header.txt` holds one line, `Authorization: Bearer <test key>`. On Windows call `curl.exe`.

## Before you finish

- No process that you started is running.
- `a2a-kit/.run/` is deleted, with its keys and logs.
- `git status` shows only what the plan lists. Some projects ignore all files that they do not name: check with `git check-ignore -v a2a-kit.lock.json a2a-kit/plan.md`, and tell the human which files git does not see.
- If the skill lies in the repo, the project's linter and type checker may read it. Do not change their settings; run them on the project's own folders, in step 1 too, and tell the human.
