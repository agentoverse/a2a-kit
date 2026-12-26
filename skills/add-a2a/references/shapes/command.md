# A command that answers and exits

```python
import logging
import os

log = logging.getLogger("agent")


async def handle(turn: Turn):
    env = {"NO_COLOR": "1", "MODEL_API_KEY": os.environ["MODEL_API_KEY"]}
    result = await run_command(["my-agent", "ask", "--", turn.text], env=env, timeout=300)
    if result.code != 0:
        log.error("my-agent ended with %s: %s", result.code, result.stderr[-2000:])
        return failed(f"The agent failed (exit code {result.code}).")
    if result.truncated:
        return failed("The answer is too long to be sent.")
    return done(result.stdout.strip())
```

- **The text.** Standard input (`input=turn.text`) is best: other users of the computer can read arguments in the process list, and arguments have a size limit. After `--` only if you tested that the command takes it as the end of its options. Else `safe_arg()` ([options and paths](../security.md#text-that-becomes-an-option-or-a-path)).
- **The environment.** The command sees only basic variables and those you name. List all that the original and its model library read (search the source and its example settings): keys, base address, organisation, project, `HTTPS_PROXY`, certificates, language. **Limits too**: when "allowed models" or "read only" is not passed on, the owner's limit is gone, and nothing says so. Name in the README what you leave out.
- **A file can win over the environment.** Some commands load a `.env` or settings file of their own that overrides the variables you pass: a tool that you switched off is on again. For a limit use an option of the command, or point it to an empty file, and try it with a file that says the opposite.
- **The output.** Prefer a JSON option over decorated text. A terminal view can drop parts such as `<T>` or `#`: compare one answer with a heading, a code block and a table. Some programs print an error and still exit with 0.

## A conversation

Find out what the command does **without** a session option. Many continue the latest session, and then all callers share one. Run it twice and ask for something from the first run.

- It takes any session id: give it a random one that you keep in `turn.conversation`.
- It makes its own ids: start a new session explicitly for the first message, read the id from the output, and use it from then on:

```python
import json


async def handle(turn: Turn):
    session = turn.conversation.get("session")
    which = ["--resume", session] if session else ["--new-session"]
    result = await run_command(["my-agent", "ask", "--json", *which], input=turn.text, timeout=300)
    if result.code != 0 or result.truncated:
        log.error("my-agent ended with %s: %s", result.code, result.stderr[-2000:])
        return failed(f"The agent failed (exit code {result.code}).")
    reply = json.loads(result.stdout)
    turn.conversation["session"] = reply["session"]
    return done(reply["text"])
```

- It has no sessions: each message stands alone. If the product remembers elsewhere (its interactive mode, its API), callers would lose that: first try the function behind the command, in a [child process](child-process.md). Else say in the card that each message stands alone.

## The answer is a file

Give each run its own output folder, and read the file that you named:

```python
import tempfile
from pathlib import Path


async def handle(turn: Turn):
    with tempfile.TemporaryDirectory(prefix="my-agent-") as folder:
        report = Path(folder, "report.md")
        result = await run_command(["my-agent", "report", "--output", str(report)], input=turn.text, timeout=1800)
        if result.code != 0 or not report.is_file():
            log.error("my-agent ended with %s: %s", result.code, result.stderr[-2000:])
            return failed(f"The agent made no report (exit code {result.code}).")
        return done(report.read_text(encoding="utf-8"))
```

- **Never take "the newest file"**, or a name made of the date and time: with two callers at once, one gets the report of the other. No option for the path? Look for a run id, a data folder or a working folder that you can set. Start two runs at the same moment and compare.
- The output is then only a log, so `result.truncated` does not matter.
- A command that writes fixed names into a folder that the caller names: one run at a time for each folder, and return only files that are newer than the start. An old report hides a failure.
- Read the report, not only its existence: some programs write a model's error text into it and end with 0 ([failures](../adapter-patterns.md#failures)).

## A folder or a database that all runs share

Up to `A2A_MAX_RUNNING` commands run at the same time, and they use the same settings, database and cache. Start two at once and see. If they disturb each other, take the first that works:

1. A state folder for each conversation, with the command's own option or variable (`--data-dir`, `XDG_DATA_HOME`, `HOME`; for Java `-Duser.home=...`):

```python
import shutil
import tempfile


class Folder:
    """The runtime calls close() when the conversation is dropped, and at shutdown."""

    def __init__(self):
        self.path = tempfile.mkdtemp(prefix="my-agent-")

    def close(self):
        shutil.rmtree(self.path, ignore_errors=True)


async def handle(turn: Turn):
    folder = turn.conversation.get("folder")
    if folder is None:
        folder = turn.conversation["folder"] = Folder()
    result = await run_command(["my-agent", "ask"], input=turn.text, env={"HOME": folder.path}, timeout=300)
    return done(result.stdout.strip()) if result.code == 0 else failed(f"The agent failed (exit code {result.code}).")
```

   A new home is also without settings: copy the settings file that the human names into it, never the owner's history or memory.

   If the command also keeps a **long-term memory** of its user in that folder, give each caller one that stays, named `hashlib.sha256(turn.caller.encode()).hexdigest()[:32]`, and in it a session for each conversation. Nothing deletes that folder by itself: say in the plan when it goes.

2. A lock for each shared folder, with `turn.progress("Waiting for another request.")` before it. One lock for everything means that one slow caller stops all others: say so in the plan.
