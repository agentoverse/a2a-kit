# An agent that stores its pause

The run stops at a question, and the agent keeps the half-done work in its own store, as LangGraph does with `interrupt()` and a checkpointer. So nothing waits in memory, and no session is needed. The danger: the agent takes the **next** message of the thread as the answer, whatever it is. And a cancelled request stays in the thread.

```python
import uuid
from langgraph.types import Command
from my_agent import graph  # compiled with a checkpointer; the messages are in state["messages"]


class Question:
    """An open question. The runtime calls close() when it ends without an answer."""

    def __init__(self, conversation, point):
        self.conversation, self.point = conversation, point
        conversation["waits"] = point

    def close(self):
        if self.conversation.get("waits") is self.point:
            del self.conversation["waits"]


async def handle(turn: Turn):
    if turn.pending:
        turn.pending.close()
        start, message = turn.pending.point, Command(resume=turn.text)  # an approval: resume=approved(turn)
    elif "waits" in turn.conversation:
        return rejected("Your earlier question is still open. Answer it or cancel it first.")
    else:  # go on after the last answer: what was cancelled or failed since then is not in the history
        start = turn.conversation.get("point") or {"configurable": {"thread_id": uuid.uuid4().hex}}
        message = {"messages": [("user", turn.text)]}
    await graph.ainvoke(message, start)
    thread = {"configurable": {"thread_id": start["configurable"]["thread_id"]}}
    state = await graph.aget_state(thread)  # the newest state of the thread
    if state.interrupts:
        return ask(str(state.interrupts[0].value), Question(turn.conversation, state.config))
    turn.conversation["point"] = state.config  # thread and checkpoint
    return done(state.values["messages"][-1].content)
```

- `state.config` names the thread **and** the checkpoint. A run that starts there leaves out everything that came later.
- If you can give only a thread id, because you call the service in front of the graph: end the pause in `close()` too, and after a cancel begin a new thread and tell the caller.
- An id for a long-term memory of the user comes from `turn.caller`, not from the conversation.
- The threads stay in the agent's store. Delete them as the product does.

Ran with LangGraph 1.3.6 and its checkpointer in memory.
