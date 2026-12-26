// Notes logic. Plain TypeScript: no A2A, no web server.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export const HELP =
  "Commands: 'add note <text>', 'count notes', 'count notes with <word>', 'find note <id>', 'summarize'.";

export interface Reply {
  kind: "done" | "needs_input" | "error";
  text: string;
  pending?: "add"; // what the next message answers, if kind is "needs_input"
  changed?: boolean; // true if this reply came from adding a note
}

export interface Options {
  interactive?: boolean;
  pending?: string; // "add" when the last reply asked for the note text
  stepSeconds?: number;
  steps?: number;
  signal?: AbortSignal; // aborting it stops 'summarize'
}

/** A list of notes. With a path, it is saved to a JSON file. */
export class Notes {
  private items: string[] = [];

  constructor(private readonly path?: string) {
    if (path && existsSync(path)) this.items = JSON.parse(readFileSync(path, "utf8"));
  }

  add(text: string): number {
    this.items.push(text);
    if (this.path) writeFileSync(this.path, JSON.stringify(this.items));
    return this.items.length; // ids start at 1
  }

  count(word?: string): number {
    if (word === undefined) return this.items.length;
    return this.items.filter((item) => item.toLowerCase().includes(word.toLowerCase())).length;
  }

  get(id: number): string | undefined {
    return this.items[id - 1];
  }
}

const plural = (n: number, word: string) => (n === 1 ? `${n} ${word}` : `${n} ${word}s`);

function add(notes: Notes, body: string): Reply {
  const id = notes.add(body);
  return { kind: "done", text: `Added note ${id}: ${body}`, changed: true };
}

async function summarize(notes: Notes, stepSeconds: number, steps: number, signal?: AbortSignal): Promise<Reply> {
  // A slow job. It throws an AbortError if the signal is aborted.
  for (let i = 0; i < steps; i += 1) await sleep(stepSeconds * 1000, undefined, { signal });
  const total = notes.count();
  if (total === 0) return { kind: "done", text: "Summary: there are no notes yet." };
  return {
    kind: "done",
    text: `Summary: ${plural(total, "note")}. First: ${notes.get(1)}. Last: ${notes.get(total)}.`,
  };
}

/** Run one request. */
export async function handle(notes: Notes, input: string, options: Options = {}): Promise<Reply> {
  const { interactive = true, pending, stepSeconds = 2, steps = 5, signal } = options;
  const text = input.trim();
  if (pending === "add") {
    return text ? add(notes, text) : { kind: "error", text: "The note text is empty." };
  }

  const lowered = text.toLowerCase();
  if (lowered === "add note") {
    if (!interactive) {
      return { kind: "error", text: "Cannot add a note: the text is missing and no one can be asked." };
    }
    return { kind: "needs_input", text: "What should the note say?", pending: "add" };
  }
  if (lowered.startsWith("add note ")) return add(notes, text.slice("add note ".length).trim());

  if (lowered === "count notes") return { kind: "done", text: `You have ${plural(notes.count(), "note")}.` };
  const countWith = /^count notes with (.+)$/i.exec(text);
  if (countWith) {
    const word = countWith[1].trim();
    return { kind: "done", text: `Notes containing "${word}": ${notes.count(word)}.` };
  }

  const find = /^find note (\S+)$/i.exec(text);
  if (find) {
    const raw = find[1];
    const found = /^\d+$/.test(raw) ? notes.get(Number(raw)) : undefined;
    if (found === undefined) return { kind: "error", text: `No note with id ${raw}.` };
    return { kind: "done", text: `Note ${raw}: ${found}` };
  }

  if (lowered === "summarize") return summarize(notes, stepSeconds, steps, signal);

  return { kind: "error", text: `I did not understand that. ${HELP}` };
}
