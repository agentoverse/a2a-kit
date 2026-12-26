// The A2A side of the notes agent. Start: npm start -- --port 9000
//
// NOTES_DIR          folder for the notes, one file per caller (default "notes")
// SLOW_STEP_SECONDS  seconds per step of "summarize", which has 5 steps (default 2)

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ask, done, failed, serveIfMain, type Agent, type Result, type Turn } from "./a2aRuntime.js";
import { Notes, handle as runNotes } from "./notesLogic.js";

const skill = (id: string, name: string, description: string, example: string) =>
  ({ id, name, description, tags: ["notes"], examples: [example] });

export const agent: Agent = {
  card: {
    name: "Notes Agent",
    description: "Keeps a list of short notes for each caller. Example agent of a2a-kit.",
    version: "1.0.0",
    skills: [
      skill("add-note", "Add note", "Send 'add note <text>'. Asks for the text if it is missing.", "add note Buy milk"),
      skill("count-notes", "Count notes", "Send 'count notes' or 'count notes with <word>'.", "count notes"),
      skill("find-note", "Find note", "Send 'find note <id>'. Fails if there is none.", "find note 1"),
      skill("summarize", "Summarize", "Send 'summarize'. Takes about 10 seconds and can be cancelled.", "summarize"),
    ],
  },
  handle,
};

const folder = process.env.NOTES_DIR ?? "notes";
const stepSeconds = Number(process.env.SLOW_STEP_SECONDS ?? "2");
const notesByCaller = new Map<string, Notes>();

/** The original has one user and one file. Here each caller has a file, so nobody sees the notes of others. */
function notesOf(caller: string): Notes {
  let notes = notesByCaller.get(caller);
  if (!notes) {
    mkdirSync(folder, { recursive: true });
    // A hash, because a caller's name need not be a safe file name.
    const name = createHash("sha256").update(caller).digest("hex").slice(0, 24);
    notes = new Notes(join(folder, `${name}.json`));
    notesByCaller.set(caller, notes);
  }
  return notes;
}

async function handle(turn: Turn): Promise<Result> {
  const { interactive, pending, signal } = turn;
  const reply = await runNotes(notesOf(turn.caller), turn.text, { interactive, pending, stepSeconds, signal });
  if (reply.kind === "needs_input") return ask(reply.text, reply.pending);
  if (reply.kind === "error" && !reply.text.startsWith("I did not understand that.")) return failed(reply.text);
  return done(reply.text); // Also the help text for a message that is no command.
}

serveIfMain(agent, "a2aAgent");
