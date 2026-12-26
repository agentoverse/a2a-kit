# Examples

Three small agents before and after adding A2A. They need no model and no API key, so the answers are always the same.

| Example | The agent | How A2A is added |
|---|---|---|
| [python](python/README.md) | a notes program in Python | the [Python template](../skills/add-a2a/templates/python/README.md), in the agent's process |
| [typescript](typescript/README.md) | the same notes program in TypeScript | the [TypeScript template](../skills/add-a2a/templates/typescript/README.md), in the agent's process |
| [bridge](bridge/README.md) | a command-line program in Go, for which there is no template | the Python template as a second program that runs the command |

- `before/` is an ordinary command-line program. It knows nothing about A2A.
- `after/` adds two files: the runtime, copied unchanged from the template, and the agent file with the card and `handle(turn)`. The agent file is the part to read, with 45 to 60 lines.

The program itself is the same in both folders. In `bridge` there is only one copy, because the bridge does not touch it.

## What to look at

| Question | Where |
|---|---|
| How does a question from the agent become an A2A question? | `ask` in the notes agent file |
| How are two callers kept apart when the original had one user? | `notes_of` / `notesOf` |
| How does text from a caller stay text, and not an option of the command? | `"--"` in the bridge |
| How do exit codes become results? | `handle` in the bridge |
| How is each scenario kind written? | `after/scenarios.json` |

## Check them

The examples need [uv](https://docs.astral.sh/uv/) for Python and the bridge, Node.js 20 or newer for TypeScript, and Go 1.22 or newer for the bridge. The commands are for macOS and Linux; on Windows use Git Bash (not tested).

After building the examples as their READMEs say, this starts each one on this computer and runs the tester: with two callers and without a key, each with both profiles. It takes about a minute.

```sh
node examples/tests/check.mjs              # or only some: python typescript bridge
node --test examples/tests/logic-identical.test.mjs  # before and after hold the same program, the runtimes are the template's
```

Last run on 2026-12-26 with tester 0.5.0 on macOS (Python 3.13.13, Node 26.0.0, Go 1.27.3): all 12 runs ended with exit code 0, without a failed check or a warning. The cancel check is `LIMITED`: these agents have no request that shows whether cancelled work left an effect.
