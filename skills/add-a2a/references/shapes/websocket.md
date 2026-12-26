# A WebSocket

```python
import json
import os
import uuid
from websockets.asyncio.client import connect  # package: websockets


async def handle(turn: Turn):
    session = turn.conversation.setdefault("session", uuid.uuid4().hex)
    pieces, whole = [], []
    async with connect(os.environ["AGENT_WS_URL"]) as socket:
        await socket.send(json.dumps({"session": session, "text": turn.text}))
        async for raw in socket:
            event = json.loads(raw)
            if event["type"] == "delta":
                pieces.append(event["text"])
                turn.stream(event["text"])
            elif event["type"] == "message":  # the complete text of what the deltas said
                whole.append(event["text"])
            elif event["type"] == "error":
                return failed(event["text"])
            elif event["type"] == "end":
                return done("\n\n".join(whole) or "".join(pieces))
    return failed("The agent closed the connection before the answer was complete.")
```

- **Deltas and whole messages.** Many agents send both. Added together, the answer comes twice, and "42" becomes "4242". Take one kind for the text. Compare a very short answer with what the agent's own client shows.
- Find the event that ends an answer. If there is none, the only sign is silence: wait for a few quiet seconds, and write that limit in the README.
- If the session lives in the connection, keep the connection with `turn.session` ([something that stays alive](../agent-shapes.md#something-that-stays-alive)).
- Closing the connection does not always stop the work: see [work that goes on after a disconnect](http-service.md#work-that-goes-on-after-a-disconnect).
