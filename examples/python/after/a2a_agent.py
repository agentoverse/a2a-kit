"""The A2A side of the notes agent. Start: python a2a_agent.py --port 9000

NOTES_DIR          folder for the notes, one file per caller (default "notes")
SLOW_STEP_SECONDS  seconds per step of "summarize", which has 5 steps (default 2)
"""

import hashlib
import os
from pathlib import Path

import notes_logic
from a2a_runtime import Turn, ask, done, failed, serve


def skill(id_, name, description, example):
    return {"id": id_, "name": name, "description": description, "tags": ["notes"], "examples": [example]}


CARD = {
    "name": "Notes Agent",
    "description": "Keeps a list of short notes for each caller. Example agent of a2a-kit.",
    "version": "1.0.0",
    "skills": [
        skill("add-note", "Add note", "Send 'add note <text>'. Asks for the text if it is missing.", "add note Buy milk"),
        skill("count-notes", "Count notes", "Send 'count notes' or 'count notes with <word>'.", "count notes"),
        skill("find-note", "Find note", "Send 'find note <id>'. Fails if there is none.", "find note 1"),
        skill("summarize", "Summarize", "Send 'summarize'. Takes about 10 seconds and can be cancelled.", "summarize"),
    ],
}

FOLDER = Path(os.environ.get("NOTES_DIR", "notes"))
STEP_SECONDS = float(os.environ.get("SLOW_STEP_SECONDS", "2"))
_notes: dict[str, notes_logic.Notes] = {}


def notes_of(caller):
    """The original has one user and one file. Here each caller has a file, so nobody sees the notes of others."""
    if caller not in _notes:
        FOLDER.mkdir(parents=True, exist_ok=True)
        # A hash, because a caller's name need not be a safe file name.
        _notes[caller] = notes_logic.Notes(FOLDER / f"{hashlib.sha256(caller.encode()).hexdigest()[:24]}.json")
    return _notes[caller]


async def handle(turn: Turn):
    reply = await notes_logic.handle(
        notes_of(turn.caller), turn.text, interactive=turn.interactive, pending=turn.pending, step_seconds=STEP_SECONDS
    )
    if reply.kind == "needs_input":
        return ask(reply.text, reply.pending)
    if reply.kind == "error" and not reply.text.startswith("I did not understand that."):
        return failed(reply.text)
    return done(reply.text)  # also the help text for a message that is no command


if __name__ == "__main__":
    serve(CARD, handle)
