"""The A2A side of your agent. This is the only file to edit. Start: python a2a_agent.py --port 9000"""

from a2a_runtime import Turn, ask, done, serve

# What callers see. The runtime adds the address, the keys and "streaming". Any other field of an A2A 1.0
# agent card may be added in its JSON form, for example "documentationUrl". Files and data are refused, until you
# list their media types: "defaultInputModes": ["text/plain", "image/png"].
CARD = {
    "name": "Greeting Agent",
    "description": "Greets people by name. Replace this with what your agent does.",
    "version": "1.0.0",
    "skills": [
        {
            "id": "greet",
            "name": "Greet",
            "description": "Say your name and get a greeting. The agent remembers it in the same conversation.",
            "tags": ["greeting"],
            "examples": ["my name is Ada", "greet me"],
        }
    ],
}

HELP = "I greet people. Send for example: my name is Ada"


async def handle(turn: Turn):
    """Answer one message. Return done(), failed(), rejected() or ask(); see README.md for what `turn` holds."""
    text = turn.text.strip()
    if turn.pending == "name":  # this message answers the question below
        turn.conversation["name"] = text
    elif text.lower().startswith("my name is "):
        turn.conversation["name"] = text[len("my name is ") :]
    elif text.lower() != "greet me":
        return done(HELP)
    name = turn.conversation.get("name")
    if not name:
        return ask("What is your name?", state="name")
    # Call your real agent here. Blocking code: answer = await turn.in_thread(my_agent, text)
    return done(f"Hello, {name}!")


if __name__ == "__main__":
    serve(CARD, handle)
