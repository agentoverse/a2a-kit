# Bridge example: a Go program

The agent is a command-line program in Go. There is no template for Go, so a small Python program from the [Python template](../../skills/add-a2a/templates/python/README.md) speaks A2A and runs the command once for each message. The same works for a program in any language.

## Before

```sh
cd examples/bridge/before
go build -o dist/ .
./dist/cities distance Prague Vienna
./dist/cities nearest Prague
./dist/cities tour Prague Warsaw Vienna Berlin
```

Needs Go 1.22 or newer (run with 1.27.3) and no packages. `tour` waits 8 seconds, in the place of a slow map service.

## After

```sh
cd examples/bridge/after
uv sync --frozen
uv run --frozen python a2a_agent.py --port 9000
```

The bridge finds the program in `../before/dist/`; `CITIES_COMMAND` names another path. The program is not changed.

[a2a_agent.py](after/a2a_agent.py) shows what a bridge has to decide:

- **Text stays text.** The words of the message go after `--`, so a caller cannot use the options of the program, such as `-pause`. One scenario checks this.
- **Exit codes.** 0 is an answer. 1 is a real failure, with the program's own message. 2 means "not understood", and the caller gets the program's help. Anything else goes to the log, and the caller gets a general text.
- **Cancel** stops the program, because `run_command` ends the whole process group.
- **No memory.** The program forgets everything when it exits. The card says so.

Other ways to connect a program: [agent shapes](../../skills/add-a2a/references/agent-shapes.md).
