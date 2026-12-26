# An OpenAI-compatible endpoint

The service forgets everything after each call, so the adapter keeps the history.

```ts
const BASE = process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:8000/v1";

async function handle(turn: Turn): Promise<Result> {
  const messages = [...(turn.conversation.data.history ?? []), { role: "user", content: turn.text }];
  const response = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    signal: turn.signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({ model: "my-agent", messages }),
  });
  if (!response.ok) return failed(`The model service answered HTTP ${response.status}.`);
  const reply = ((await response.json()) as any).choices?.[0]?.message?.content;
  if (!reply) return failed("The agent gave no answer.");
  turn.conversation.data.history = [...messages, { role: "assistant", content: reply }];
  return done(reply);
}
```

- Use this only when the endpoint **is** the agent. If the agent adds prompts or tools before it calls such an endpoint, connect to the agent, not to the model.
- Do not cut the history shorter than the original does. If you must (the model has a limit), cut before a user message, keep a tool call together with its result, and tell the caller in the answer that the oldest messages were left out.
