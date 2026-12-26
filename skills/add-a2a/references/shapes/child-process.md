# A library in a process of its own

For a function that cannot be stopped, that disturbs a second run (current folder, global variables, `st.session_state`), or whose packages do not fit next to the A2A SDK. A small worker file calls the function. The template starts one worker for each message and can end it at any time, with everything it started, also commands in a session of their own. Only when the worker ends by itself, such a command stays: let the library stop its commands before the last line.

`agent_worker.py`, next to the agent and run with the agent's own Python:

```python
"""Answers one message. In: one JSON object on stdin. Out: one JSON object on stdout."""

import json
import os
import sys
import traceback

answer_to = os.fdopen(os.dup(1), "w", encoding="utf-8")
os.dup2(2, 1)  # whatever the library prints goes to stderr, not into the answer

try:
    request = json.load(sys.stdin)
    from my_agent import answer  # def answer(text, history) -> str

    reply = {"text": answer(request["text"], request["history"])}
except Exception as e:
    traceback.print_exc()
    status = getattr(e, "status_code", None)
    reply = {"error": f"The model service answered HTTP {status}." if status else "The agent failed."}
json.dump(reply, answer_to)
answer_to.flush()
os._exit(0)  # do not wait for threads that the library left behind
```

`a2a_agent.py`:

```python
import json
import logging
import os
import sys
from pathlib import Path

log = logging.getLogger("agent")
WORKER = [os.environ.get("AGENT_PYTHON", sys.executable), str(Path(__file__).with_name("agent_worker.py"))]
PASS_ON = ("MODEL_API_KEY", "MODEL_BASE_URL", "HTTPS_PROXY", "SSL_CERT_FILE")  # what the agent reads, and no A2A key


async def handle(turn: Turn):
    history = turn.conversation.get("history", [])
    env = {name: os.environ[name] for name in PASS_ON if name in os.environ}
    result = await run_command(WORKER, input=json.dumps({"text": turn.text, "history": history}), env=env, timeout=300)
    if result.code != 0 or result.truncated or not result.stdout:
        log.error("the worker ended with %s: %s", result.code, result.stderr[-2000:])
        return failed("The agent stopped unexpectedly.")
    reply = json.loads(result.stdout)
    if "error" in reply:
        return failed(reply["error"])
    turn.conversation["history"] = [
        *history,
        {"role": "user", "content": turn.text},
        {"role": "assistant", "content": reply["text"]},
    ]
    return done(reply["text"])
```

- **Packages that conflict**: `AGENT_PYTHON` names the Python of the agent's environment. The template and the A2A SDK get their own environment, in a folder of their own.
- **TypeScript**: start `[process.execPath, "dist/agentWorker.js"]`, or with `tsx` `[process.execPath, "--import", "tsx", "agentWorker.ts"]`. In the worker, set `console.log = console.error` before you load the library (`await import(...)`, in CommonJS `require(...)`), and end with `process.stdout.write(reply, () => process.exit(0))`.
- The start costs time for each message. Measure it.

## A worker that stays

When the history cannot be passed (an open session, a browser), the start is slow, or the function asks questions while it runs: one worker for each conversation, and one JSON object per line.

```python
async def handle(turn: Turn):
    env = {name: os.environ[name] for name in PASS_ON if name in os.environ}
    worker = await turn.session(lambda: start_command(WORKER, env=env))  # one that has ended is replaced
    message = {"yes": approved(turn)} if turn.pending else {"text": turn.text}
    try:
        worker.stdin.write(json.dumps(message).encode() + b"\n")
        line = await worker.stdout.readline()
    except BaseException:  # cancelled in the middle
        await turn.drop_session()
        raise
    if not line:
        return failed("The agent stopped unexpectedly.")
    reply = json.loads(line)
    if "ask" in reply:
        return ask(f"{reply['ask']}\nAnswer yes or no.")
    return failed(reply["error"]) if "error" in reply else done(reply["text"])
```

The worker then loops: `for line in sys.stdin:`, one answer line for each. Its approval callback writes `{"ask": ...}` and reads the next line for `{"yes": ...}`. Add lines such as `{"progress": ...}` for `turn.progress` if you need them.

After a cancel or a crash, the new worker knows nothing of the conversation. If the library can load a history, let the worker send it with each answer, keep it in `turn.conversation`, and give it to the new worker.
