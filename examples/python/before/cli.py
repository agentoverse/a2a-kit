"""Command-line front end for the notes logic.

Usage: python cli.py add note Buy milk
       python cli.py count notes
Notes are kept in notes.json (change it with NOTES_FILE).
"""

import asyncio
import os
import sys

from notes_logic import HELP, Notes, handle


async def main(argv):
    if not argv:
        print(HELP)
        return 2
    notes = Notes(os.environ.get("NOTES_FILE", "notes.json"))
    reply = await handle(notes, " ".join(argv), step_seconds=float(os.environ.get("SLOW_STEP_SECONDS", "2")))
    if reply.kind == "needs_input":
        answer = input(reply.text + " ")
        reply = await handle(notes, answer, pending=reply.pending)
    print(reply.text)
    return 1 if reply.kind == "error" else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))
