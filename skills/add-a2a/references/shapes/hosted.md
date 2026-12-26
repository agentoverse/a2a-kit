# A hosted or no-code agent

You need only an address and a key: a webhook, a "run" API, or the published chat API of the product. There is no source to inspect, so take the facts from its documentation and a few real calls with a test account.

```python
import os
import uuid
import httpx  # comes with the A2A SDK


async def handle(turn: Turn):
    session = turn.conversation.setdefault("session", uuid.uuid4().hex)
    headers = {"Authorization": f"Bearer {os.environ['HOSTED_AGENT_KEY']}"}
    body = {"sessionId": session, "input": turn.text}
    async with httpx.AsyncClient(timeout=300) as http:
        response = await http.post(os.environ["HOSTED_AGENT_URL"], headers=headers, json=body)
    if response.status_code != 200:
        return failed(f"The hosted agent answered HTTP {response.status_code}.")
    return done(response.json()["output"])
```

- Every A2A caller uses **your** account there. Ask the human: do the product's terms allow it, who pays, is there a spending limit, and is there a limit per account that one caller could use up for all?
- What callers write goes to that product. Say so in the card's description.
- If the call returns before the work is done, ask for the status as in [a queue](job-queue.md).
- No API, only a web page: do not automate the page. Tell the human that this agent has no supported way in.
