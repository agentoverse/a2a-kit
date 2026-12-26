"""A richer agent on the template's runtime, for the tests and for a run of the kit's tester:

    python demo_agent.py --port 26100
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "skills/add-a2a/templates/python"))

import asyncio  # noqa: E402

from a2a_runtime import File, Turn, ask, done, failed, rejected, run_command, serve  # noqa: E402

CARD = {
    "name": "Demo Agent",
    "description": "Keeps notes. Exists to test the Python template of a2a-kit.",
    "version": "1.0.0",
    "skills": [
        {
            "id": "notes",
            "name": "Notes",
            "description": "Adds, counts and finds notes, and remembers your name in a conversation.",
            "tags": ["notes"],
            "examples": ["add note Buy milk", "count notes with milk", "my name is Ada"],
        }
    ],
}

notes: list[str] = []


async def handle(turn: Turn):
    text = turn.text.strip()
    if turn.pending:
        text = f"{turn.pending} {text}"
    command, _, rest = text.partition(" ")
    if text.startswith("my name is "):
        turn.conversation["name"] = text[11:]
        return done("I will remember it.")
    if text == "what is my name":
        return done(turn.conversation.get("name", "I do not know your name."))
    if text == "add note":
        return ask("What is the text of the note?", state="add note")
    if text.startswith("add note "):
        await asyncio.sleep(0.05)
        notes.append(text[9:])
        return done(f"Added note {text[9:]}")
    if text.startswith("count notes with "):
        word = text[17:]
        return done(f'"{word}": {sum(word in note for note in notes)}')
    if command == "find":
        return done(rest) if rest in notes else failed(f"No note with the text {rest}")
    if command == "slow":  # slow <seconds> <note>
        seconds, _, note = rest.partition(" ")
        turn.progress("The slow job has begun.")
        await asyncio.sleep(float(seconds))
        notes.append(note)
        return done(f"Added note {note}")
    if command == "process":  # the same in a child process
        result = await run_command([sys.executable, "-c", "import time; time.sleep(30)"])
        return done(f"The process ended with {result.code}.")
    if command == "crash":
        raise RuntimeError("secret detail in /srv/app/agent.py")
    if command == "refuse":
        return rejected("I do not do that.")
    if command == "stream":
        for word in rest.split():
            await turn.stream(word + " ")
            await asyncio.sleep(0.08)
        return done()
    if command == "file":
        return done("Here is the file.", files=[File("hello.txt", b"hello")], data={"size": 5})
    return done("I keep notes. Send for example: add note Buy milk")


if __name__ == "__main__":
    serve(CARD, handle)
