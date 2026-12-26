"""Notes logic. Plain Python: no A2A, no web server."""

import asyncio
import json
import re
from dataclasses import dataclass
from pathlib import Path

HELP = (
    "Commands: 'add note <text>', 'count notes', 'count notes with <word>', "
    "'find note <id>', 'summarize'."
)


@dataclass
class Reply:
    kind: str  # "done", "needs_input" or "error"
    text: str
    pending: str | None = None  # what the next message answers, if kind is "needs_input"
    changed: bool = False  # True if this reply came from adding a note


class Notes:
    """A list of notes. With a path, it is saved to a JSON file."""

    def __init__(self, path=None):
        self._path = Path(path) if path else None
        self._items = []
        if self._path and self._path.exists():
            self._items = json.loads(self._path.read_text())

    def add(self, text):
        self._items.append(text)
        if self._path:
            self._path.write_text(json.dumps(self._items))
        return len(self._items)  # ids start at 1

    def count(self, word=None):
        if word is None:
            return len(self._items)
        return sum(1 for item in self._items if word.lower() in item.lower())

    def get(self, note_id):
        if 1 <= note_id <= len(self._items):
            return self._items[note_id - 1]
        return None


def _plural(n, word):
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


def _add(notes, body):
    note_id = notes.add(body)
    return Reply("done", f"Added note {note_id}: {body}", changed=True)


async def _summarize(notes, step_seconds, steps):
    # A slow job. Cancelling the asyncio task stops it.
    for _ in range(steps):
        await asyncio.sleep(step_seconds)
    total = notes.count()
    if total == 0:
        return Reply("done", "Summary: there are no notes yet.")
    first, last = notes.get(1), notes.get(total)
    return Reply("done", f"Summary: {_plural(total, 'note')}. First: {first}. Last: {last}.")


async def handle(notes, text, *, interactive=True, pending=None, step_seconds=2.0, steps=5):
    """Run one request. `pending` is "add" when the last reply asked for the note text."""
    text = text.strip()
    if pending == "add":
        return _add(notes, text) if text else Reply("error", "The note text is empty.")

    lowered = text.lower()
    if lowered == "add note":
        if not interactive:
            return Reply("error", "Cannot add a note: the text is missing and no one can be asked.")
        return Reply("needs_input", "What should the note say?", pending="add")
    if lowered.startswith("add note "):
        return _add(notes, text[len("add note "):].strip())

    if lowered == "count notes":
        return Reply("done", f"You have {_plural(notes.count(), 'note')}.")
    match = re.fullmatch(r"count notes with (.+)", text, re.IGNORECASE)
    if match:
        word = match.group(1).strip()
        return Reply("done", f'Notes containing "{word}": {notes.count(word)}.')

    match = re.fullmatch(r"find note (\S+)", text, re.IGNORECASE)
    if match:
        raw = match.group(1)
        found = notes.get(int(raw)) if raw.isdigit() else None
        if found is None:
            return Reply("error", f"No note with id {raw}.")
        return Reply("done", f"Note {raw}: {found}")

    if lowered == "summarize":
        return await _summarize(notes, step_seconds, steps)

    return Reply("error", f"I did not understand that. {HELP}")
