# Streamlit, Gradio or another web page

Call the function behind the page, never the page itself. If the page's packages do not fit next to the A2A SDK, call the function in a [child process](child-process.md).

**Gradio**: import the function given to `ChatInterface` or `Interface`. A chat function gets the message and the history, and may yield the whole text so far again and again:

```python
from app import respond  # def respond(message, history): yields the text so far


def handle(turn: Turn):
    history, text = turn.conversation.get("history", []), ""
    for so_far in respond(turn.text, history):
        if turn.cancelled.is_set():
            return failed("Cancelled.")
        text = so_far
    turn.conversation["history"] = history + [
        {"role": "user", "content": turn.text},
        {"role": "assistant", "content": text},
    ]
    return done(text)
```

**Streamlit**: the script runs from top to bottom and keeps its data in `st.session_state`. Move the part that makes the answer into a function in its own file, call it from both sides, and keep in `turn.conversation` what was in the session state. This changes the agent's files, so list it in the plan. If the code behind the page reads `st.session_state` everywhere, use a child process for each message: outside a page there is one session state for the whole process, and callers would share it.

- **Whose key?** If each visitor types their own model key into the page, over A2A the owner's key pays for every caller. Ask the human.
- An app with several pages: choose with the human which of them become skills.
- For the facts of step 1, run the page and use it by hand or with the framework's own test tool, for example `streamlit.testing.v1.AppTest`.
