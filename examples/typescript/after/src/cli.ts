// Command-line front end for the notes logic.
//
// Usage: npm run cli -- add note Buy milk
//        npm run cli -- count notes
// Notes are kept in notes.json (change it with NOTES_FILE).

import { createInterface } from "node:readline/promises";
import { HELP, Notes, handle } from "./notesLogic.js";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.log(HELP);
  process.exit(2);
}

const notes = new Notes(process.env.NOTES_FILE ?? "notes.json");
let reply = await handle(notes, args.join(" "), { stepSeconds: Number(process.env.SLOW_STEP_SECONDS ?? "2") });
if (reply.kind === "needs_input") {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${reply.text} `);
  rl.close();
  reply = await handle(notes, answer, { pending: reply.pending });
}
console.log(reply.text);
process.exit(reply.kind === "error" ? 1 : 0);
