# Contributing

Thank you for helping. Small, focused pull requests are easiest to review. For a larger change, open an issue first.

Security problems: see [SECURITY.md](SECURITY.md), not a public issue.

## A useful report

- the version (`node skills/add-a2a/scripts/verify.mjs --version`), your system, and the coding agent if you used one;
- what kind of agent you have: language, framework, how it is started;
- what you expected and what happened. For the tester: the part of the report about that check. Remove keys and private data first.

A new rule or check should help more than one project. Say which agents need it.

## Rules of the repository

They are in [AGENTS.md](AGENTS.md), for people and for coding agents. The most important: no packages in the skill's scripts and the main tests, protocol facts only from the A2A specification, and claims only about what was run.

## Tests

```bash
node --test                          # everything that needs no packages, Node 20 or newer

# Python template (on Python 3.10: fastapi==0.162.5)
pip install "a2a-sdk[http-server]==1.4.1" "uvicorn==0.54.0" "fastapi==0.168.4"
python -m unittest discover -s tests/templates/python

# TypeScript template
npm ci --ignore-scripts --prefix tests/templates/typescript
node --test tests/templates/typescript/*.test.mjs

# Examples; build them first, see examples/README.md
node examples/tests/check.mjs
```

All servers listen on `127.0.0.1` only. Nothing calls a model or another service.

- A fix comes with a test that fails without it.
- A change to a runtime template: do the same in the other language, and copy the file to the examples (a test compares them).
- A new check of the tester: add an agent that is correct in an unusual way and must pass, and a broken one that must fail.
- The commands above are for a shell that expands `*`. On Windows use Git Bash, and clone with `git clone -c core.autocrlf=false ...`; some tests compare text with line endings.

By sending a contribution you agree that it is under the [Apache-2.0 license](LICENSE).
