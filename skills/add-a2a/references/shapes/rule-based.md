# Fixed commands or rules, no model

```ts
import { reply } from "./bot.js"; // reply(text): string | undefined

async function handle(turn: Turn): Promise<Result> {
  const answer = reply(turn.text.trim());
  if (answer === undefined) return done("I convert currencies. Send for example: convert 100 EUR to CZK");
  if (answer.startsWith("Error: ")) return failed(answer);
  return done(answer);
}
```

- The help text says what to send. The card's `examples` are the bot's real commands.
- If the bot asks for missing data, return `ask(question, state)`, and on the next turn build the complete command from `turn.pending` and the answer.
- Messages with fields (`city: Brno`): use every line, or refuse the message and name the line you do not understand. Do not drop it and go on.
