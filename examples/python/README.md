# Python example: notes

## Before

```sh
cd examples/python/before
python cli.py add note Buy milk
python cli.py count notes
python cli.py find note 1
```

Needs Python 3.10 or newer and no packages. The notes are in `notes.json` (another path: `NOTES_FILE`).

## After

```sh
cd examples/python/after
uv sync --frozen
uv run --frozen python a2a_agent.py --port 9000
```

The card is at `http://127.0.0.1:9000/.well-known/agent-card.json`. Try it from another terminal:

```sh
curl -s http://127.0.0.1:9000/a2a -H 'A2A-Version: 1.0' -H 'Content-Type: application/json' -d '{
  "jsonrpc": "2.0", "id": 1, "method": "SendMessage",
  "params": {"message": {"messageId": "m1", "role": "ROLE_USER", "parts": [{"text": "add note Buy milk"}]}}
}'
```

| Send | Result |
|---|---|
| `add note <text>` | Saves a note. |
| `add note` | Asks for the text (`TASK_STATE_INPUT_REQUIRED`). Send it with the same `taskId`. |
| `count notes`, `count notes with <word>` | Counts. |
| `find note <id>` | The note, or a failed task: `No note with id <id>.` |
| `summarize` | A slow job of about 10 seconds that can be cancelled. |
| anything else | A short help text. |

New files: [a2a_agent.py](after/a2a_agent.py), which you would write, and `a2a_runtime.py`, a copy from the template. The original has one user and one file. The adapter keeps one file per caller, in `notes/` (another folder: `NOTES_DIR`). Keys and the other settings: [template README](../../skills/add-a2a/templates/python/README.md#settings).
