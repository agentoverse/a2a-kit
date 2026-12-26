# Harness permissions

Read this only when your harness refuses a command, asks for approval too often, or runs without a human (headless). The human decides what is allowed. Never change a settings file, and never offer to.

## When a command is refused

- Do not try a variant of it and do not write a script to get around it.
- Write the exact command and its purpose into `a2a-kit/facts.md`, under "Refused commands", and go on with everything that does not need it. What you could not run is "not run".
- At every stop, tell the human which commands were refused and what each was for. In a headless run they may not see it any other way.

A command that ran and failed is not a refusal.

## Commands that match a rule

Allow-lists compare text. These habits keep the number of different commands small:

- One command per call. No `cd`, pipes, `&&` or `$(...)`.
- Always the same path to the skill's scripts. A rule with a relative path does not match the absolute one.
- Read, search and edit files with the harness's own tools.
- Start servers with the harness's background option and stop them with its stop tool.

## An allow-list for Claude Code

For a skill in `.claude/skills/add-a2a` and an agent in a Python `.venv`:

```text
Bash(node .claude/skills/add-a2a/scripts/local.mjs *),Bash(node .claude/skills/add-a2a/scripts/verify.mjs *),Bash(.venv/bin/python *),Bash(A2A_API_KEYS_FILE=a2a-kit/.run/keys.txt .venv/bin/python *)
```

```bash
claude --permission-mode acceptEdits --allowedTools "<the list>"
```

- The last rule is for the start command: a variable in front of a command makes it another command for the rules.
- For another language, replace `.venv/bin/python` in both rules with your start command, and add the install, test and lint commands from [local runs](local-runs.md), for example `Bash(npm ci)`, `Bash(npm test *)`.
- For version lookups add the registry, for example `WebFetch(domain:pypi.org)`.
- For a personal install, write the path that you really use.

**These lists are not a sandbox.** `Bash(.venv/bin/python *)`, `Bash(npm run *)` and the like can run any code. For a run without a human, use a container or a virtual machine without your credentials.

**Do not allow `curl` by address.** A rule such as `Bash(curl -s -i http://127.0.0.1:2*)` looks local but is not: it also allowed `curl -s -i http://127.0.0.1:2@other-host/` and a second address after the first. You do not need it, because `local.mjs wait` and the tester make the requests.

## Headless runs

- The skill stops twice for approval. In `claude -p`, each stop ends the run; answer with `claude -p "<answer>" --resume <session id>` and the same options.
- Approval must come from the human. Do not write a prompt that approves the plan before it exists.
- Stop the server before the turn ends. A running background command can keep a headless run open.

## What was tested

With Claude Code 2.1.358 on macOS, on 2026-12-25, in a throwaway project, with `claude -p`, `--permission-mode acceptEdits` and `--allowedTools`:

| Command | Result |
|---|---|
| The four rules above: make keys, start in the background, wait, run the tester | allowed |
| The start command with only `Bash(.venv/bin/python *)` in the list | refused |
| The start command with another value in the variable | refused |
| `local.mjs` by its absolute path | refused |
| The two `curl` forms above, with a second local server as the other host | allowed, and they reached it |
| `curl https://example.com/`, `cat /etc/hosts` | refused |
| `git status --short`, `rm -rf a2a-kit/.run` without a rule | allowed |

Not tested with this version: the lists for other languages, `WebFetch` rules, `--resume`, rules in a settings file, and a personal install. No other harness was tested; Codex, Cursor, Gemini CLI and others have their own rules, see their documentation.
