"""A bridge: offers the command-line program "cities" (Go) over A2A. Start: python a2a_agent.py --port 9000

CITIES_COMMAND  path of the program (default: ../before/dist/cities)
"""

import logging
import os
import shutil
from pathlib import Path

from a2a_runtime import Turn, done, failed, run_command, serve

log = logging.getLogger("cities")
COMMAND = shutil.which(os.environ.get("CITIES_COMMAND") or Path(__file__).resolve().parent.parent / "before/dist/cities")


def skill(id_, name, description, example):
    return {"id": id_, "name": name, "description": description, "tags": ["cities"], "examples": [example]}


CARD = {
    "name": "Cities Agent",
    "description": "Distances and round trips between 8 cities in Central Europe. It has no memory: each message stands "
    "alone. Example agent of a2a-kit.",
    "version": "1.0.0",
    "skills": [
        skill("distance", "Distance", "Send 'distance <city> <city>'.", "distance Prague Vienna"),
        skill("nearest", "Nearest city", "Send 'nearest <city>'.", "nearest Prague"),
        skill("tour", "Round trip", "Send 'tour' and 3 to 8 cities. Takes about 8 seconds.", "tour Prague Warsaw Vienna Berlin"),
    ],
}


async def handle(turn: Turn):
    # After "--" the program reads no options, so a caller cannot set "-pause" or "-miles".
    try:
        result = await run_command([COMMAND, "--", *turn.text.split()], timeout=60)
    except TimeoutError:
        return failed("The program took longer than 60 seconds and was stopped.")
    if result.code == 0:
        return done(result.stdout.strip())
    if result.code == 1:  # a message for the user, for example an unknown city
        return failed(result.stderr.strip())
    if result.code == 2:  # not a command: the program prints its help
        return done(result.stderr.strip())
    log.error("cities ended with %s: %s", result.code, result.stderr[-2000:])
    return failed(f"The program ended unexpectedly (exit code {result.code}).")


if __name__ == "__main__":
    if not COMMAND:
        raise SystemExit("Not starting: the program was not found. Build it (see README.md) or set CITIES_COMMAND.")
    serve(CARD, handle)
