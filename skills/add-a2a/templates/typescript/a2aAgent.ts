// Your agent, offered over A2A. This is the only file you edit: the card and handle().
// Start: node dist/a2aAgent.js --host 127.0.0.1 --port 9000
import { ask, done, failed, serveIfMain, type Agent, type Result, type Turn } from "./a2aRuntime.js";

export const agent: Agent = {
  // What callers see before they call. Say what to send, in the words your agent understands.
  card: {
    name: "Greeter",
    description: "Greets a person by name and remembers whom it greeted in this conversation.",
    version: "1.0.0",
    skills: [
      {
        id: "greet",
        name: "Greet",
        description: "Send 'greet <name>', or only 'greet' and it asks for the name. 'who' lists the greeted names.",
        tags: ["example"],
        examples: ["greet Ada", "who"],
      },
    ],
  },
  handle,
};

// Called once per message. Return done(), failed(), rejected() or ask(). An exception becomes "failed" with a general
// text, and its details go to the server log only.
async function handle(turn: Turn): Promise<Result> {
  const names: string[] = (turn.conversation.data["names"] ??= []);
  const [command = "", ...rest] = turn.text.trim().split(/\s+/);

  // turn.pending holds the state given to ask(): this message is the answer.
  const name = turn.pending?.waitingFor === "name" ? turn.text.trim() : rest.join(" ");
  if (turn.pending || command === "greet") {
    if (!name) return ask("Whom shall I greet?", { waitingFor: "name" });
    if (name.length > 100) return failed("The name is too long.");
    // Call your agent here. Pass turn.signal on, so that a cancel stops the work.
    names.push(name);
    return done(`Hello, ${name}!`);
  }
  if (command === "who") return done(names.length ? `Greeted so far: ${names.join(", ")}` : "Nobody yet.");
  return done("I greet people. Send for example: greet Ada");
}

// The name must be the name of this file. It starts a server only when Node was started with this file.
serveIfMain(agent, "a2aAgent");
