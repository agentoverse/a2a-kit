# A command that talks at a terminal

Look for these first, in this order: an option that answers without questions ([command](command.md)), a JSON or server mode ([protocol](stdio-protocol.md)), a function behind the command ([child process](child-process.md)). Only then hold a process open for each conversation:

```python
import asyncio

PROMPT = b"\nyou> "  # what the program prints when it waits; must not appear inside an answer


async def answer(program):
    return (await program.stdout.readuntil(PROMPT)).removesuffix(PROMPT).decode().strip()


async def open_program():
    program = await start_command(["my-agent", "chat"], env={"NO_COLOR": "1"})  # and what it needs, by name
    try:
        await answer(program)  # the greeting
    except BaseException:
        await program.close()
        raise
    return program


async def handle(turn: Turn):
    program = await turn.session(open_program)  # a program that has ended is replaced
    try:
        program.stdin.write(" ".join(turn.text.split()).encode() + b"\n")  # a line break would answer the next prompt
        return done(await answer(program))
    except asyncio.IncompleteReadError as end:  # it said goodbye, or it crashed
        code, text = await program.process.wait(), end.partial.decode().strip()
        return done(text or "Goodbye.") if code == 0 else failed("The agent stopped unexpectedly.")
    except BaseException:  # cancelled in the middle: this program is no longer in a known state
        await turn.drop_session()
        raise
```

`start_command` (`startCommand` in TypeScript) follows the rules of `run_command`: no shell, only basic variables and those you name, and the program is stopped with its children.

- When a prompt asks for permission ("Run this? y/n"), return `ask(...)` and send only your own fixed `y` or `n` to the program ([approval questions](../security.md#approval-questions)). In many programs an empty line means yes.
- A program that refuses to run without a terminal needs a pseudo-terminal (`pty` in Python, `node-pty` in Node). Not tried here.
