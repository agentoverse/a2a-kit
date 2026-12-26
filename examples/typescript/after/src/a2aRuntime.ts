// a2a-kit 0.5.0 adapter runtime for A2A 1.0 (JSON-RPC). Tested with @a2a-js/sdk 1.3.0 on Node 20, 22 and 26.
// SPDX-License-Identifier: Apache-2.0
//
// Copied into your project. You own it, but you should not need to change it: write your agent in a2aAgent.ts.
// The official SDK does the protocol (parsing, task states, streaming events, JSON output). This file adds what the
// SDK leaves open: keys, limits, duplicates, conversations, sessions, cancel, clean errors, start and stop.
// All state is in memory, so run exactly one process. No telemetry and no network calls of its own.
// Buffers are passed on "as any", because @types/node up to 20.19 does not fit TypeScript 5.9 and newer.
// The next line is for TypeScript 6 and newer, which load no types that tsconfig.json does not name.
/// <reference types="node" />

import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { setMaxListeners } from "node:events";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { constants as osConstants } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

// ------------------------------------------------------------------------------------------------ what you use

export interface AgentCardData {
  name: string;
  description: string;
  version: string;
  skills: { id: string; name: string; description: string; tags: string[]; examples?: string[]; inputModes?: string[] }[];
  /** Whether callers may stream. The runtime supports it for every agent; false turns it off. Default true. */
  streaming?: boolean;
  /**
   * The media types the agent takes besides text, such as "image/png", "image/*" or "application/json" for data.
   * A message with any other file or data is refused. Default ["text/plain"]: text only.
   */
  inputModes?: string[];
  outputModes?: string[];
  /** Goes into capabilities.extensions. */
  extensions?: { uri: string; description?: string; required?: boolean; params?: Record<string, unknown> }[];
  provider?: { organization: string; url: string };
  documentationUrl?: string;
  iconUrl?: string;
}

export interface Agent {
  card: AgentCardData;
  handle(turn: Turn): Promise<Result> | Result;
}

export type TurnPart =
  | { type: "file"; name: string; mediaType: string; bytes: Buffer }
  | { type: "data"; data: unknown; mediaType: string }
  | { type: "url"; url: string; name: string; mediaType: string };

export interface Turn {
  /** All text of the message. A link to a file is here as text too; the runtime never fetches it. */
  text: string;
  /** Files (decoded), data and links of the message. Names and links come from the caller: do not trust them. */
  parts: TurnPart[];
  /** The name of the key's owner, or "anonymous". */
  caller: string;
  contextId: string;
  taskId: string;
  /**
   * `data` is yours to change; kept per caller and contextId. isNew is true when nothing is stored for this contextId: on the
   * first turn, but also when the stored state was dropped (a day without use, too many conversations, a restart).
   * When it is dropped, and at shutdown, the runtime calls close() of the values in `data` that have it.
   * forgotten is true when this caller used the contextId before, and what was stored or its session is gone. Say so
   * in the answer; if you never read it, the runtime adds a sentence. Read it after turn.session().
   */
  conversation: { readonly isNew: boolean; readonly forgotten: boolean; data: Record<string, any> };
  /**
   * The one live thing of this conversation (a process, a client, a folder): the one that is there, or what open()
   * returns. The runtime calls its close() when it was idle for idleSeconds (default 900), is dropped or replaced, and
   * at shutdown. If it has `alive` (a value or a method) and that is false, it is replaced.
   */
  session<T>(open: () => T | Promise<T>, options?: { idleSeconds?: number }): Promise<T>;
  /**
   * Ends the session now: after a cancel or a crash nobody knows what state it is in. The next turn.session() opens a
   * new one. Await it to wait for close().
   */
  dropSession(): Promise<void>;
  /** What your last ask() stored, when this message is the answer to it. Otherwise undefined. */
  pending: any;
  /** false when nobody can answer a question (metadata agentoverse.non_interactive). */
  interactive: boolean;
  /** Metadata of the request and of the message, together. */
  metadata: Record<string, unknown>;
  /** Aborted on cancel, on the time limit and on shutdown. Pass it to everything that accepts a signal. */
  signal: AbortSignal;
  /** Tells the caller what is going on while the task is working. */
  progress(text: string): void;
  /** One more piece of the answer. Sent at once to a caller that streams, and collected for done() in any case. */
  stream(delta: string): void;
}

export interface OutputFile { name: string; mediaType: string; bytes: Uint8Array | string }

export type Result =
  | { kind: "done"; text: string | undefined; files: OutputFile[]; data: unknown }
  | { kind: "failed"; text: string }
  | { kind: "rejected"; text: string }
  | { kind: "ask"; text: string; state: unknown; files: OutputFile[]; data: unknown };

/** The work is done. Without a text, the text given to turn.stream() is the answer. */
export const done = (text?: string, extra: { files?: OutputFile[]; data?: unknown } = {}): Result =>
  ({ kind: "done", text, files: extra.files ?? [], data: extra.data });
/** The work failed. The caller sees this text, so say the real cause, without paths or secrets. */
export const failed = (text: string): Result => ({ kind: "failed", text });
/** The agent refuses this request on purpose. */
export const rejected = (text: string): Result => ({ kind: "rejected", text });
/**
 * Something is missing. The answer arrives as a new turn of the same task, with `state` in turn.pending.
 * When the question is dropped (cancel, too old, shutdown), state.close() is called. If there is none, the session of
 * the conversation ends, because it may still wait for the answer. `files` and `data` go out with the question.
 */
export const ask = (question: string, state: unknown = true, extra: { files?: OutputFile[]; data?: unknown } = {}): Result =>
  ({ kind: "ask", text: question, state: state ?? true, files: extra.files ?? [], data: extra.data });
/**
 * For a question such as "Delete it?": true only when this message answers it and says nothing but yes.
 * Everything else is no. Then do what you kept in turn.pending, never what the message says.
 */
export const approved = (turn: Turn): boolean =>
  turn.pending !== undefined && !turn.parts.length && /^(yes|y|approve|approved)[.!]?$/i.test(turn.text.trim());

export interface A2AOptions {
  /** The address and port the server listens on. Leave them out when you mount the handler in another server. */
  host?: string;
  port?: number;
  /** The path of the JSON-RPC endpoint. Default /a2a. */
  path?: string;
  /** Settings. Default process.env. */
  env?: Record<string, string | undefined>;
  /** Default: console.error. */
  log?: (line: string) => void;
  /** Runs last when the server stops, also after SIGTERM: for things that belong to the whole server. */
  onClose?: () => unknown;
}

export interface A2A {
  /** A plain Node request handler. With Express, `next` is called for paths that are not A2A. */
  handler: (req: IncomingMessage, res: ServerResponse, next?: (error?: unknown) => void) => void;
  /** Fails when the SDK cannot be loaded. */
  ready: Promise<void>;
  /** The card as callers see it. */
  card: Record<string, unknown>;
  /** One line for the start-up log. */
  summary: string;
  /** Cancels running work, closes sessions, stops started processes. Call it before you close your server. */
  close(): Promise<void>;
}

/** A setting is missing or wrong. The message names it and never holds its value. */
export class SettingsError extends Error {}

// ------------------------------------------------------------------------------------------------ limits

const MAX_MESSAGE_IDS = 10_000; // Remembered per caller, and the same number of ids of conversations that are gone.
const MAX_ID = 256; // Characters in a messageId, contextId or taskId.
const MAX_DEPTH = 100; // Levels in JSON, as in protobuf. The SDK copies tasks recursively and would run out of stack.
const MAX_OBJECTS = 20_000; // JSON objects and lists in one message. The SDK copies all of them at every event of the task.
const MAX_HISTORY = 100; // Messages kept per task. The SDK adds every progress() and copies all of them each time.
const KEEP_BYTES = 64 * 1024 * 1024; // The tasks of one caller together, roughly. A2A_KEEP_MAX alone allows gigabytes.
const STOP_MS = 4_000; // How long a cancel waits for the handler. Some callers give up after 5 seconds.
const CLOSE_MS = 3_000; // How long the close() of a session may take.
const EXIT_MS = 9_000; // How long a shutdown may take in all. `docker stop` kills after 10 seconds.
const STREAM_FLUSH_MS = 50; // Joins single tokens into larger pieces.
const CARD_PATH = "/.well-known/agent-card.json";
const BUSY = "The agent is busy. Nothing was started. Try again later.";
const GENERIC_FAILURE = "The agent could not finish this request because of an internal error.";
const FORGOTTEN = "(Note: the earlier conversation is gone. The agent began a new one.)";
const UNANSWERED = "The question was not answered in time.";
const AGENTOVERSE_SECONDS = 205; // It waits so long for one message, unless the card declares its task transport.
const TASK_TRANSPORT = "urn:agentoverse:extensions:task-transport:v1";
const KEY_SETTINGS = ["A2A_API_KEY", "A2A_API_KEYS", "A2A_API_KEYS_FILE"];

// ------------------------------------------------------------------------------------------------ the SDK

// import() instead of a plain import, because the SDK's type declarations are ES modules only: in a CommonJS project
// a plain import stops with TS1479 or TS1541. import() type-checks and runs in both, so the types are taken from it.
async function loadSdk() {
  const [core, server, errors] = await Promise.all([
    import("@a2a-js/sdk"), import("@a2a-js/sdk/server"), import("@a2a-js/sdk/errors"),
  ]);
  return { core, server, errors };
}
type Sdk = Awaited<ReturnType<typeof loadSdk>>;
type RequestHandler = InstanceType<Sdk["server"]["DefaultRequestHandler"]>;
type SendRequest = Parameters<RequestHandler["sendMessage"]>[0];
type CallContext = Parameters<RequestHandler["sendMessage"]>[1];
type Executor = ConstructorParameters<Sdk["server"]["DefaultRequestHandler"]>[2];
type RequestContext = Parameters<Executor["execute"]>[0];
type EventBus = Parameters<Executor["execute"]>[1];
type TaskStore = ConstructorParameters<Sdk["server"]["DefaultRequestHandler"]>[1];
type Task = Parameters<TaskStore["save"]>[0];
type Status = NonNullable<Task["status"]>;
type State = Status["state"];
type Message = NonNullable<SendRequest["message"]>;
type Part = Message["parts"][number];
type StreamEvent = ReturnType<RequestHandler["sendMessageStream"]> extends AsyncGenerator<infer E> ? E : never;

// ------------------------------------------------------------------------------------------------ small helpers

interface Deferred { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void }
function deferred(): Deferred {
  let ok!: () => void;
  let no!: (error: unknown) => void;
  const promise = new Promise<void>((a, b) => { ok = a; no = b; });
  promise.catch(() => {}); // Not everybody waits for it. That is no unhandled rejection.
  return { promise, resolve: ok, reject: no };
}

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const oneLine = (v: unknown): string => String(v).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").slice(0, 300);
const details = (error: unknown): string => (error instanceof Error ? error.stack ?? error.message : String(error));

/** Says whether JSON has more than MAX_DEPTH levels or more objects and lists than allowed. */
function tooComplex(value: unknown, maxObjects: number): boolean {
  let objects = 0;
  const look = (v: unknown, left: number): boolean => typeof v === "object" && v !== null
    && (left === 0 || ++objects > maxObjects || Object.values(v).some((inner) => look(inner, left - 1)));
  return look(value, MAX_DEPTH);
}

/** About how much memory a value takes. */
const sizeOf = (v: unknown): number => typeof v === "string" ? v.length : ArrayBuffer.isView(v) ? v.byteLength
  : typeof v === "object" && v !== null ? Object.values(v).reduce<number>((sum, inner) => sum + sizeOf(inner), 50) : 8;

/** JSON with sorted keys, so that the same content always has the same fingerprint. */
const stableJson = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) =>
  isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v) ?? "";

/** Resolves to false when the promise is not settled in time. */
async function within(ms: number, promise: Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((r) => { timer = setTimeout(() => r(false), ms); });
  try { return await Promise.race([promise.then(() => true, () => true), late]); } finally { clearTimeout(timer); }
}

const closable = (thing: any): boolean => typeof thing?.close === "function";
function isAlive(session: any, log: (line: string) => void): boolean {
  try { return !!(typeof session.alive === "function" ? session.alive() : session.alive ?? true); } catch (error) {
    log(`a2a: \`alive\` of a session failed. The session is replaced. ${details(error)}`); // Else every message of this conversation would fail.
    return false;
  }
}

/** Calls close, which is code of the agent. Resolves to false when it failed or took too long. */
async function finishes(close: () => unknown, what: string, log: (line: string) => void): Promise<boolean> {
  let ok = true;
  const closing = (async () => close())().catch((error: unknown) => {
    ok = false;
    log(`a2a: ${what} failed: ${details(error)}`);
  });
  if (await within(CLOSE_MS, closing)) return ok;
  log(`a2a: ${what} did not end within ${CLOSE_MS / 1000} seconds.`);
  return false;
}

// The names of errors in the libraries of OpenAI and Anthropic, and the codes of fetch().
const NO_ANSWER = /^(APIConnectionError|APIConnectionTimeoutError|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/;
/**
 * What the caller reads after an exception. That a model or another service has failed, and its HTTP status, is safe to
 * say; the text of the exception is not.
 */
function failureText(error: any): string {
  for (let i = 0; i < 5 && error; i++, error = error.cause ?? error.lastError) { // Frameworks wrap the error of the model.
    const status = [error.status, error.statusCode, error.code, error.response?.status].find((v) => Number.isInteger(v) && v >= 400 && v <= 599);
    // `expose` and getStatus() belong to the errors of web frameworks: they come from the agent's own web code.
    if (status && (error.expose !== undefined || typeof error.getStatus === "function")) return `${GENERIC_FAILURE.slice(0, -1)} (HTTP ${status}).`;
    if (status) return `A service that this agent uses, such as its model, answered with HTTP ${status}.${status === 408 || status === 429 || status >= 500 ? " Try again later." : ""}`;
    if (NO_ANSWER.test(error.constructor?.name) || NO_ANSWER.test(error.code)) return "A service that this agent uses, such as its model, did not answer. Try again later.";
  }
  return GENERIC_FAILURE;
}

/** Ends the turn as rejected. The text is for the caller. */
class Refusal extends Error {}

// ------------------------------------------------------------------------------------------------ settings

interface Settings {
  publicUrl: string;
  /** No key is needed, because only this computer can call. */
  onlyLocal: boolean;
  keys: { name: string; digest: Buffer }[];
  taskSeconds: number;
  maxRunning: number;
  maxWaiting: number;
  maxSessions: number;
  /** A request without A2A-Version counts as 1.0, against the letter of the spec. */
  noVersionOk: boolean;
  maxBodyBytes: number;
  keepMs: number;
  keepMax: number;
}

const isLoopback = (host: string): boolean => /^(localhost|::1|\[::1\]|127(\.\d{1,3}){3})$/i.test(host);
const mediaType = (text: string): string => (text.split(";")[0] ?? "").trim().toLowerCase();
let keysRead: Settings["keys"] = []; // What hideKeys() took out of the environment.
const keyDigest = (key: string): Buffer => createHash("sha256").update(key).digest();

function readSettings(env: Record<string, string | undefined>, host: string | undefined, port: number | undefined): Settings {
  const number = (name: string, fallback: number, least = 1): number => {
    const text = env[name]?.trim();
    if (!text) return fallback;
    // Above 24 days a timer would fire at once.
    if (!/^\d{1,10}$/.test(text) || Number(text) < least || (name.endsWith("SECONDS") && Number(text) > 2_000_000)) {
      throw new SettingsError(`${name} must be a whole number of ${least} or more${name.endsWith("SECONDS") ? ", up to 2000000" : ""}.`);
    }
    return Number(text);
  };

  const keys: Settings["keys"] = [];
  const add = (source: string, name: string, key: string) => {
    if (!name || !/^[\x21-\x7e]+$/.test(key)) throw new SettingsError(`${source}: every entry must be name:key, and a key has no spaces.`);
    const hash = keyDigest(key);
    if (keys.some((k) => k.name !== name && k.digest.equals(hash as any))) throw new SettingsError(`${source}: two callers have the same key.`);
    keys.push({ name, digest: hash });
  };
  const addPairs = (source: string, entries: string[]) => {
    for (const entry of entries.map((e) => e.trim()).filter((e) => e && !e.startsWith("#"))) {
      const at = entry.indexOf(":");
      add(source, entry.slice(0, Math.max(at, 0)).trim(), entry.slice(at + 1).trim());
    }
  };
  addPairs("A2A_API_KEYS", (env["A2A_API_KEYS"] ?? "").split(","));
  if (env["A2A_API_KEY"]?.trim()) add("A2A_API_KEY", "default", env["A2A_API_KEY"].trim());
  if (env["A2A_API_KEYS_FILE"]?.trim()) {
    let text: string;
    try { text = readFileSync(env["A2A_API_KEYS_FILE"].trim(), "utf8"); } catch { throw new SettingsError("A2A_API_KEYS_FILE: the file cannot be read."); }
    addPairs("A2A_API_KEYS_FILE", text.split(/\r?\n/));
  }
  const present = KEY_SETTINGS.some((name) => env[name]);
  if (!keys.length && present) throw new SettingsError("a key setting is present but holds no key.");
  if (!present && env["A2A_KEYS_READ"]) {
    // Without this check, the agent would start without keys.
    if (!keysRead.length) throw new SettingsError("the process that started this one has read the A2A keys and removed them. Load the agent in one process only, or set the keys again.");
    keys.push(...keysRead);
  }

  const given = env["A2A_PUBLIC_URL"]?.trim();
  if (!given && (!host || !port)) throw new SettingsError("set A2A_PUBLIC_URL to the address that callers use. For a test on this computer: http://127.0.0.1:<port>.");
  let url: URL;
  try { url = new URL(given || `http://${host?.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`); } catch { throw new SettingsError("A2A_PUBLIC_URL is not a URL."); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new SettingsError("A2A_PUBLIC_URL must be an address such as https://agent.example.com.");
  if (/\/a2a\/*$/.test(url.pathname)) throw new SettingsError("A2A_PUBLIC_URL must not end with /a2a: the card adds it.");
  // Mounted in another server, we cannot see the address it listens on. Then the public URL tells. A public
  // https address on a loopback host means a proxy or a tunnel in front: the world can call.
  const production = env["NODE_ENV"] === "production" || !/^(0|false|no|off)?$/i.test(env["A2A_PRODUCTION"]?.trim() ?? "") || !isLoopback(host ?? url.hostname) || (url.protocol === "https:" && !isLoopback(url.hostname));
  if (production && (!given || url.protocol !== "https:")) throw new SettingsError("set A2A_PUBLIC_URL to the public https address of this agent. It is needed in production, and when other computers can reach the server.");
  if (production && !keys.length && env["A2A_ALLOW_ANONYMOUS"] !== "1") {
    throw new SettingsError("set A2A_API_KEYS (name:key) or A2A_API_KEY, so that only your callers can use the agent. To let everybody in, set A2A_ALLOW_ANONYMOUS=1.");
  }

  return {
    publicUrl: url.href.replace(/\/+$/, ""),
    onlyLocal: !production && !keys.length,
    keys,
    taskSeconds: number("A2A_TASK_SECONDS", 600),
    maxRunning: number("A2A_MAX_RUNNING", 8),
    maxWaiting: number("A2A_MAX_WAITING", 32, 0),
    maxSessions: number("A2A_MAX_SESSIONS", 32),
    noVersionOk: !/^(0|false|no|off)?$/i.test(env["A2A_ALLOW_NO_VERSION"]?.trim() ?? ""),
    maxBodyBytes: number("A2A_MAX_BODY_BYTES", 1024 * 1024),
    keepMs: number("A2A_KEEP_SECONDS", 24 * 60 * 60) * 1000,
    keepMax: number("A2A_KEEP_MAX", 1000),
  };
}

/** The agent's tools and their programs often get the whole environment. The callers' keys must not be in it. */
function hideKeys(keys: Settings["keys"], env: Record<string, string | undefined>): void {
  for (const name of KEY_SETTINGS) {
    if (env[name] === undefined || env[name] !== process.env[name]) continue;
    delete process.env[name];
    if (!keys.length) continue;
    keysRead = keys;
    process.env["A2A_KEYS_READ"] = "1";
  }
}

/** How long Agentoverse lets one task run, when the card declares its task transport. It reads a wrong value as 600. */
function stepBudget(card: AgentCardData): number | undefined {
  const transport = card.extensions?.find((e) => e.uri === TASK_TRANSPORT);
  const budget = transport?.params?.["stepBudgetSeconds"];
  return transport && (typeof budget === "number" && Number.isInteger(budget) && budget >= 1 && budget <= 1500 ? budget : 600);
}

function buildCard(card: AgentCardData, settings: Settings, path: string): Record<string, unknown> {
  const { streaming, inputModes, outputModes, extensions, ...rest } = card;
  if (![card.name, card.description, card.version].every((v) => typeof v === "string" && v.trim()) || !card.skills?.length) {
    throw new SettingsError("the card needs a name, a description, a version and one skill or more.");
  }
  if (!card.skills.every((s) => s.id && s.name && s.description && s.tags?.length)) throw new SettingsError("every skill in the card needs an id, a name, a description and tags.");
  // The 1.0 JSON form: the kind of scheme is a direct key. The SDK's inner form ($case, value) must never be served.
  return {
    ...rest,
    supportedInterfaces: [{ url: settings.publicUrl + path, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: streaming ?? true, pushNotifications: false, extendedAgentCard: false, ...(extensions?.length ? { extensions } : {}) },
    defaultInputModes: inputModes ?? ["text/plain"],
    defaultOutputModes: outputModes ?? ["text/plain"],
    ...(settings.keys.length ? {
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
      securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    } : {}),
  };
}

// ------------------------------------------------------------------------------------------------ whose turn it is

interface Place { caller: string; conversation: string; state: "waiting" | "running" | "left"; started: Deferred }

/** One turn at a time per conversation, a few conversations at a time, and a short queue. First come, first served. */
class Queue {
  private readonly waiting: Place[] = [];
  private readonly busy = new Map<string, string>(); // Conversation -> its caller.
  private readonly limits: Settings;
  constructor(limits: Settings) { this.limits = limits; }

  /** So many of the places one caller may take. The last one is for the others, unless there are very few. */
  private most(places: number): number {
    return places >= 4 && new Set(this.limits.keys.map((k) => k.name)).size > 1 ? places - 1 : places;
  }

  /** undefined: the queue is full. */
  enter(caller: string, conversation: string): Place | undefined {
    const place: Place = { caller, conversation, state: "waiting", started: deferred() };
    this.waiting.push(place);
    this.move();
    const { maxWaiting } = this.limits;
    if (place.state === "waiting" && (this.waiting.length > maxWaiting || this.waiting.filter((p) => p.caller === caller).length > this.most(maxWaiting))) {
      this.waiting.pop();
      return undefined;
    }
    return place;
  }

  leave(place: Place): void {
    if (place.state === "waiting") this.waiting.splice(this.waiting.indexOf(place), 1);
    if (place.state === "running") this.busy.delete(place.conversation);
    place.state = "left";
    this.move();
  }

  private move(): void {
    for (const place of [...this.waiting]) {
      if (this.busy.size >= this.limits.maxRunning) return;
      if (this.busy.has(place.conversation) || [...this.busy.values()].filter((c) => c === place.caller).length >= this.most(this.limits.maxRunning)) continue;
      this.waiting.splice(this.waiting.indexOf(place), 1);
      this.busy.set(place.conversation, place.caller);
      place.state = "running";
      place.started.resolve();
    }
  }
}

// ------------------------------------------------------------------------------------------------ records

class Items<T> extends Map<string, T> { bytes = 0; }

/**
 * Keeps things per caller, the oldest first, up to a number, a size and an age. One caller can neither see nor push out what
 * belongs to another. `free` says whether an item may go; `last` is true when nothing better can go instead.
 */
class Shelf<T extends { at: number; bytes?: number }> {
  private readonly callers = new Map<string, Items<T>>();
  private readonly max: number;
  private readonly keepMs: number;
  private readonly free: (item: T, key: string, last: boolean) => boolean;
  constructor(max: number, keepMs: number, free: (item: T, key: string, last: boolean) => boolean) {
    this.max = max;
    this.keepMs = keepMs;
    this.free = free;
  }

  of(caller: string): Items<T> {
    const mine = this.callers.get(caller) ?? new Items<T>();
    this.callers.set(caller, mine);
    return mine;
  }

  /** Stores the item as the newest one. */
  put(caller: string, key: string, item: T, bytes = 0): void {
    const mine = this.of(caller);
    mine.bytes += bytes - (item.bytes ?? 0);
    item.bytes = bytes;
    item.at = Date.now();
    mine.delete(key);
    mine.set(key, item);
    this.trim(mine, item);
  }

  entries(): [string, T][] { return [...this.callers.values()].flatMap((mine) => [...mine]); }

  /** Drops what is too old. */
  trimAll(): void { for (const mine of this.callers.values()) this.trim(mine); }

  private trim(mine: Items<T>, newest?: T): void {
    const old = Date.now() - this.keepMs;
    for (const last of [false, true]) {
      for (const [key, item] of mine) {
        const full = newest !== undefined && item !== newest && (mine.size > this.max || mine.bytes > KEEP_BYTES);
        if (!full && item.at >= old) break;
        if (!this.free(item, key, last)) continue;
        mine.delete(key);
        mine.bytes -= item.bytes ?? 0;
      }
    }
  }
}

/** One messageId of one caller. */
interface Claim {
  content: string;
  at: number;
  taskId: string;
  finished: boolean;
  /** The task can be read. */
  accepted: Deferred;
  /** This turn is over: the task is final or waits for the caller. */
  settled: Deferred;
}

/** One message on its way through the agent. */
interface Run {
  claim: Claim;
  place: Place;
  streaming: boolean;
  request: SendRequest;
  caller: string;
  pending: unknown;
  /** Known when the turn works, and before that when it answers a question. */
  conversation: Conversation | undefined;
  /** handle() runs. */
  working: boolean;
  /** The session that this turn opened was dropped in the same turn. */
  lost: boolean;
  abort: AbortController;
  /** The final word is spoken (or being prepared). Nothing the handler does later counts. */
  closed: boolean;
  /** The final state is published. */
  ended: Deferred;
  /** The handler has really returned. */
  idle: Deferred;
  timer?: NodeJS.Timeout;
  /** Set when the SDK starts the turn. */
  live?: { taskId: string; contextId: string; bus: EventBus };
  collected: string;
  unsent: string;
  flushTimer?: NodeJS.Timeout;
  artifactId: string;
  chunks: number;
}

interface TaskRecord { task: Task; at: number; bytes?: number; run?: Run; pending?: unknown; conversation?: Conversation | undefined }
interface Conversation {
  data: Record<string, any>;
  at: number;
  users: number;
  caller: string;
  id: string;
  session?: { value: any; idleMs: number; timer?: NodeJS.Timeout; openedBy?: Run | undefined } | undefined;
  /** The session before this one. Its close() is not called again when it is also the state of a question. */
  dropped?: unknown;
  /** One turn.session() at a time. */
  opening: Promise<void>;
  /** The id of the task whose open question the session waits for. */
  question?: string | undefined;
  /** For this turn: the caller must be told that earlier state is gone, and handle() knows. */
  forgotten: boolean;
  told: boolean;
}

const RUN = "a2a-kit.run"; // Key in the SDK's call context, from sendMessage to execute.
const GONE = "a2a-kit.gone"; // The same for a signal that says that the client of a stream has gone.
const currentSignal = new AsyncLocalStorage<AbortSignal>();
const opening = new AsyncLocalStorage<Program[]>(); // What startCommand() has started for the session that is being opened.

/** Everything between the HTTP layer and handle(). */
function createCore(sdk: Sdk, agent: Agent, card: Record<string, unknown>, settings: Settings, log: (line: string) => void) {
  const { TaskState, Role } = sdk.core;
  const { AgentEvent } = sdk.server;
  const { RequestMalformedError, TaskNotFoundError, UnsupportedOperationError } = sdk.errors;
  const FINAL: State[] = [TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED];
  const isFinal = (task: Task) => FINAL.includes(task.status?.state as State);
  const isParked = (task: Task) => task.status?.state === TaskState.TASK_STATE_INPUT_REQUIRED;

  const tasks = new Shelf<TaskRecord>(settings.keepMax, settings.keepMs, (record, id, last) => {
    if (record.run || !(isFinal(record.task) || (last && isParked(record.task)))) return false; // Work in progress always stays.
    if (isParked(record.task)) cancelParked(record, id, UNANSWERED);
    return true;
  });
  const claims = new Shelf<Claim>(MAX_MESSAGE_IDS, settings.keepMs, (claim) => claim.finished);
  const conversations = new Shelf<Conversation>(settings.keepMax, settings.keepMs, (conversation) => {
    if (conversation.users || conversation.question !== undefined) return false;
    forget(conversation);
    return true;
  });
  const sweeper = setInterval(() => { tasks.trimAll(); claims.trimAll(); conversations.trimAll(); }, 60_000);
  sweeper.unref();
  const runs = new Set<Run>();
  const queue = new Queue(settings);
  let closing = false;
  const callerOf = (context: CallContext) => context.user?.userName ?? "";

  // ---------------------------------------------------------------- building protocol objects

  const part = (content: Part["content"], mediaType: string, filename = ""): Part => ({ content, mediaType, filename, metadata: undefined });
  const textPart = (text: string) => part({ $case: "text", value: text }, "text/plain");
  const statusOf = (state: State, text: string | undefined, taskId: string, contextId: string): Status => ({
    state,
    message: text === undefined ? undefined : {
      messageId: randomUUID(), taskId, contextId, role: Role.ROLE_AGENT, parts: [textPart(text)], metadata: undefined, extensions: [], referenceTaskIds: [],
    },
    timestamp: new Date().toISOString(),
  });
  const publishStatus = (run: Run, state: State, text?: string) => {
    const { taskId, contextId, bus } = run.live!;
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: statusOf(state, text, taskId, contextId), metadata: undefined }));
  };
  const publishArtifact = (run: Run, artifactId: string, name: string, parts: Part[], append = false, lastChunk = true) => {
    const { taskId, contextId, bus } = run.live!;
    bus.publish(AgentEvent.artifactUpdate({
      taskId, contextId, append, lastChunk, metadata: undefined,
      artifact: { artifactId, name, description: "", parts, metadata: undefined, extensions: [] },
    }));
  };

  // ---------------------------------------------------------------- task store

  const store: TaskStore = {
    async load(id, context) {
      const record = tasks.of(callerOf(context)).get(id);
      return record && structuredClone(record.task);
    },
    async save(task, context) {
      const caller = callerOf(context);
      const record: TaskRecord = tasks.of(caller).get(task.id) ?? { task, at: 0 };
      if (task.history.length > MAX_HISTORY) task.history.splice(1, task.history.length - MAX_HISTORY); // The first one is the request.
      record.task = structuredClone(task);
      // The SDK appends every streamed piece as its own part. Join them, or a long answer gets slower and slower.
      for (const artifact of record.task.artifacts) artifact.parts = joinText(artifact.parts);
      // An empty one was taken back, see end().
      if (isFinal(task) || isParked(task)) record.task.artifacts = record.task.artifacts.filter((a) => a.parts.some((p) => p.content?.$case !== "text" || p.content.value));
      const run = record.run;
      if (run?.live) {
        run.claim.accepted.resolve();
        if (isFinal(task) || isParked(task)) {
          delete record.run;
          run.claim.finished = true;
          run.claim.settled.resolve();
        }
      }
      tasks.put(caller, task.id, record, sizeOf(record.task));
      if (isParked(task) && !record.run && waiting(caller) > share) void endOldestQuestion(caller);
    },
    async list(params, context) {
      // The SDK's own store does the filtering and paging, on a copy that holds only this caller's tasks.
      const view = new sdk.server.InMemoryTaskStore();
      for (const record of tasks.of(callerOf(context)).values()) await view.save(record.task, context);
      return view.list(params, context);
    },
  };

  const joinText = (parts: Part[]): Part[] => parts.reduce<Part[]>((all, next) => {
    const last = all[all.length - 1];
    if (last?.content?.$case === "text" && next.content?.$case === "text" && !last.metadata && !next.metadata && !last.filename && !next.filename && last.mediaType === next.mediaType) {
      all[all.length - 1] = { ...last, content: { $case: "text", value: last.content.value + next.content.value } };
    } else all.push(next);
    return all;
  }, []);

  // ---------------------------------------------------------------- event buses

  // Like the SDK's own manager. Ours also remembers the caller, whom the SDK does not name in cancelTask, and lets us
  // reach a bus outside of a request. Task ids are random, and the SDK asks the store for the task first.
  const busMap = new Map<string, { bus: EventBus; caller: string }>();
  const buses = {
    createOrGetByTaskId(id: string, context?: CallContext): EventBus {
      const entry = busMap.get(id) ?? { bus: new sdk.server.DefaultExecutionEventBus(), caller: context ? callerOf(context) : "" };
      busMap.set(id, entry);
      setMaxListeners(0, entry.bus as unknown as EventTarget); // Many subscribers are fine, so no warning after ten.
      return entry.bus;
    },
    getByTaskId(id: string, context?: CallContext): EventBus | undefined {
      const bus = busMap.get(id)?.bus;
      const gone = context?.state.get(GONE) as AbortSignal | undefined;
      if (!bus || !gone) return bus;
      // For a subscriber. The SDK lets go of a bus only at the next event, which may never come for a task that waits
      // for an answer. So it gets a bus of its own, which ends when the client has gone.
      const own = new sdk.server.DefaultExecutionEventBus();
      const pass = (event: Parameters<EventBus["publish"]>[0]) => own.publish(event);
      const end = () => { bus.off("event", pass).off("finished", end); own.finished(); };
      bus.on("event", pass).on("finished", end);
      gone.addEventListener("abort", end, { once: true });
      return own;
    },
    cleanupByTaskId(id: string) {
      busMap.get(id)?.bus.removeAllListeners();
      busMap.delete(id);
    },
  };

  // ---------------------------------------------------------------- sessions

  const live = new Set<Conversation>(); // Conversations with a session, also while it opens.
  const closings = new Map<string, Set<Promise<void>>>(); // Caller and contextId -> what is being closed; outlives the conversation.
  const forgotten = new Map<string, Set<string>>(); // Caller -> contextIds whose state is gone, and that have not been told so.
  const callers = new Set(settings.keys.map((k) => k.name)).size || 1;
  // So many sessions of one caller may wait for an answer. No caller can take all places with open questions.
  const share = callers === 1 ? settings.maxSessions : Math.max(Math.floor(settings.maxSessions / callers), Math.min(4, Math.floor(settings.maxSessions / 2)), 1);
  const held = (c: Conversation) => c.users > 0 || c.question !== undefined;

  function conversationOf(caller: string, id: string): { conversation: Conversation; isNew: boolean } {
    const stored = conversations.of(caller).get(id);
    const conversation = stored ?? { data: {}, at: 0, users: 0, caller, id, opening: Promise.resolve(), forgotten: false, told: false };
    return { conversation, isNew: !Object.keys(conversation.data).length };
  }

  function markForgotten(c: Conversation): void {
    const ids = forgotten.get(c.caller) ?? new Set();
    forgotten.set(c.caller, ids.add(c.id));
    for (const oldest of ids) {
      if (ids.size <= MAX_MESSAGE_IDS) break;
      ids.delete(oldest);
    }
  }

  /** For the turn that works now. */
  function tell(c: Conversation): void {
    c.forgotten = forgotten.get(c.caller)?.has(c.id) ?? false;
    c.told = false;
  }

  /** Calls close() of a thing of this conversation, if there is one. */
  function endThing(c: Conversation, thing: any, then?: (closed: boolean) => void): void {
    if (!closable(thing)) return;
    const key = keyOf(c);
    const mine = closings.get(key) ?? new Set();
    closings.set(key, mine);
    const closing: Promise<void> = finishes(() => thing.close(), `close() of ${thing.constructor?.name ?? "an object"}`, log).then(then).finally(() => {
      mine.delete(closing);
      if (!mine.size) closings.delete(key);
    });
    mine.add(closing);
  }
  const keyOf = (c: Conversation): string => JSON.stringify([c.caller, c.id]);
  const allClosed = async (c: Conversation): Promise<void> => { await Promise.all(closings.get(keyOf(c)) ?? []); };

  /** Ends the session. The conversation has none from this moment on; its close() may take a little longer. */
  function dropSession(c: Conversation): Promise<void> {
    const { session } = c;
    if (session) {
      c.session = undefined;
      c.dropped = session.value;
      c.question = undefined;
      live.delete(c);
      clearTimeout(session.timer);
      for (const [key, value] of Object.entries(c.data)) if (value === session.value) delete c.data[key];
      if (session.openedBy) session.openedBy.lost = true;
      else markForgotten(c);
      endThing(c, session.value);
    }
    return allClosed(c);
  }

  /** Drops a conversation with everything in it. */
  function forget(c: Conversation): void {
    if (c.session || Object.keys(c.data).length) markForgotten(c);
    void dropSession(c);
    for (const value of new Set(Object.values(c.data))) endThing(c, value);
    c.data = {};
  }

  /** A question was dropped. What waits for its answer is told so by state.close(), or ends. */
  function dismiss(c: Conversation | undefined, taskId: string, state: unknown): void {
    if (!c || state === undefined || state === c.dropped) return;
    const session = c.question === taskId ? c.session : undefined;
    if (session) c.question = undefined;
    if (session && (state === session.value || !closable(state))) void dropSession(c);
    else endThing(c, state, (closed) => { if (!closed && session && c.session === session) void dropSession(c); });
  }

  /** Ends an open question. Returns false when an answer was faster. */
  function endQuestion(caller: string, id: string, why: string): boolean {
    const record = tasks.of(caller).get(id);
    if (!record || record.run || !isParked(record.task)) return false;
    cancelParked(record, id, why);
    return true;
  }

  /** Starts the idle time of a session, when no turn needs it. */
  function rest(c: Conversation): void {
    const { session } = c;
    if (!session || c.users || closing) return;
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      if (c.users || c.session !== session) return;
      if (c.question !== undefined && !endQuestion(c.caller, c.question, UNANSWERED)) rest(c);
      else void dropSession(c);
    }, Math.min(session.idleMs, 2 ** 31 - 1));
    session.timer.unref();
  }

  async function openSession<T>(run: Run, open: () => T | Promise<T>, idleSeconds: number): Promise<T> {
    const c = run.conversation!;
    const before = c.opening;
    const ready = deferred();
    c.opening = ready.promise;
    await before;
    try {
      await allClosed(c); // The old one may still use the same folder or port.
      run.abort.signal.throwIfAborted();
      if (closing || !run.working) throw new Refusal("This request has ended.");
      if (c.session && !isAlive(c.session.value, log)) await dropSession(c);
      // What waits for a yes must not take another message for it.
      if (c.question !== undefined) throw new Refusal("A question is still open in this conversation. Answer it with its taskId, or cancel that task.");
      await makeRoom(c);
      if (!c.session) {
        live.add(c);
        const programs: Program[] = [];
        try {
          const value = await opening.run(programs, async () => open());
          if (value === undefined || value === null) throw new TypeError("the function given to turn.session() must return the session.");
          if (!run.working || closing) { // It came too late.
            programs.length = 0;
            endThing(c, value);
            throw new Refusal("This request has ended.");
          }
          c.session = { value, idleMs: 0, openedBy: run };
        } catch (error) {
          live.delete(c);
          for (const program of programs) endThing(c, program); // Nobody else knows them, so each failure would leave one behind.
          throw error;
        }
        if (!c.forgotten) tell(c);
      }
      c.session.idleMs = idleSeconds * 1000;
      run.abort.signal.throwIfAborted(); // A listener for "abort" that is added after the abort would never be called.
      return c.session.value as T;
    } finally {
      ready.resolve();
    }
  }

  async function makeRoom(c: Conversation): Promise<void> {
    while (!live.has(c) && live.size >= settings.maxSessions) {
      const all = [...live];
      const idle = all.filter((x) => !held(x));
      if (idle.length) {
        // First from callers with more than their share. Then the longest unused.
        const within = (x: Conversation) => all.filter((y) => y.caller === x.caller).length + (x.caller === c.caller ? 1 : 0) <= share;
        idle.sort((a, b) => Number(within(a)) - Number(within(b)) || a.at - b.at);
        await dropSession(idle[0]!);
      } else if (!(await endOldestQuestion(c.caller))) throw new Refusal("Too many conversations are at work in this agent. Try again later.");
    }
  }

  /** How many open questions of a caller hold a session and can be ended. */
  const waiting = (caller: string): number => [...live].filter((c) => {
    const record = c.caller === caller && c.question !== undefined ? tasks.of(caller).get(c.question) : undefined;
    return record && !record.run && isParked(record.task);
  }).length;

  /** Of those that hold a session. */
  async function endOldestQuestion(caller: string): Promise<boolean> {
    const asking = [...tasks.of(caller).keys()].map((id) => [...live].find((x) => x.question === id))
      .find((x) => x?.question !== undefined && endQuestion(caller, x.question, "This question was dropped, because the same caller opened too many other conversations."));
    if (asking) await allClosed(asking);
    return !!asking;
  }

  /** Ends a task that waits for an answer. No handler is running for it. */
  function cancelParked(record: TaskRecord, id: string, text: string): void {
    dismiss(record.conversation, id, record.pending);
    delete record.pending;
    const { contextId } = record.task;
    const status = statusOf(TaskState.TASK_STATE_CANCELED, text, id, contextId);
    record.task.status = status;
    const bus = busMap.get(id)?.bus;
    bus?.publish(AgentEvent.statusUpdate({ taskId: id, contextId, status, metadata: undefined }));
    bus?.finished();
    buses.cleanupByTaskId(id);
  }

  // ---------------------------------------------------------------- taking a message in

  /**
   * Everything here happens in one go, without an await. So two copies of one message that arrive together cannot
   * both be new, and a question cannot be answered twice. Returns no run when the message was seen before.
   */
  function admit(request: SendRequest, context: CallContext, streaming: boolean): { claim: Claim; run?: Run } {
    const message = request.message as Message;
    const caller = callerOf(context);
    const json = sdk.core.Message.toJSON(message) as Record<string, unknown>;
    // Not the metadata: a client may put a time or an attempt number there when it repeats the message.
    const content = digest(stableJson([json["role"], json["parts"], json["contextId"], json["taskId"]]));
    const known = claims.of(caller).get(message.messageId);
    if (known) {
      if (known.content !== content) throw new RequestMalformedError("This messageId was already used for another message.");
      return { claim: known };
    }
    if (closing) throw new Error(BUSY);

    const record = message.taskId ? tasks.of(caller).get(message.taskId) : undefined;
    if (message.taskId) {
      if (!record) throw new TaskNotFoundError("Task not found.");
      if (isFinal(record.task)) throw new UnsupportedOperationError("This task has ended. Send the message without a taskId.");
      if (record.run || !isParked(record.task)) throw new UnsupportedOperationError("This task is still working and takes no message now.");
      if (message.contextId && message.contextId !== record.task.contextId) throw new RequestMalformedError("The contextId does not belong to this task.");
    }
    message.contextId ||= record?.task.contextId ?? randomUUID();
    message.referenceTaskIds = []; // Not passed on to handle(), and the SDK would write unknown ids to the log.
    const place = queue.enter(caller, JSON.stringify([caller, message.contextId]));
    if (!place) throw new Error(BUSY);

    const claim: Claim = { content, at: Date.now(), taskId: "", finished: false, accepted: deferred(), settled: deferred() };
    const run: Run = {
      claim, place, streaming, request, caller, pending: record?.pending, conversation: record?.conversation, working: false, lost: false,
      abort: new AbortController(), closed: false, ended: deferred(), idle: deferred(), collected: "", unsent: "", artifactId: randomUUID(), chunks: 0,
    };
    claims.put(caller, message.messageId, claim);
    runs.add(run);
    if (record) record.run = run;
    context.state.set(RUN, run);
    return { claim, run };
  }

  /** The SDK refused the message before the work began, so the caller may send it again. */
  function giveUp(run: Run, error: unknown): void {
    if (run.live) return;
    claims.of(run.caller).delete(run.request.message?.messageId ?? "");
    runs.delete(run);
    queue.leave(run.place);
    const record = tasks.of(run.caller).get(run.request.message?.taskId ?? "");
    if (record?.run === run) delete record.run;
    run.claim.accepted.reject(error);
    run.claim.settled.reject(error);
  }

  // ---------------------------------------------------------------- the turn

  const executor: Executor = {
    async execute(requestContext: RequestContext, bus: EventBus) {
      const run = requestContext.context.state.get(RUN) as Run;
      const { taskId, contextId } = requestContext;
      run.live = { taskId, contextId, bus };
      run.claim.taskId = taskId;
      const waiting = run.place.state === "waiting";
      // An answered question must not be shown as open again, so the old status never goes out once more.
      const status = statusOf(waiting ? TaskState.TASK_STATE_SUBMITTED : TaskState.TASK_STATE_WORKING, undefined, taskId, contextId);
      const task: Task = requestContext.task ? { ...requestContext.task, status }
        : { id: taskId, contextId, status, artifacts: [], history: [requestContext.userMessage], metadata: undefined };
      const record: TaskRecord = tasks.of(run.caller).get(taskId) ?? { task, at: 0 };
      record.run = run;
      delete record.pending;
      tasks.put(run.caller, taskId, record, record.bytes);
      bus.publish(AgentEvent.task(task));
      void work(run);
      if (closing) void stop(run, TaskState.TASK_STATE_CANCELED, "The agent is shutting down.");
      // The SDK closes the task's event bus when this returns, so wait for the final state.
      await run.ended.promise;
    },
    async cancelTask(taskId: string) {
      const record = tasks.of(busMap.get(taskId)?.caller ?? "").get(taskId);
      if (record?.run) await stop(record.run, TaskState.TASK_STATE_CANCELED, "Canceled.");
      else if (record && isParked(record.task)) cancelParked(record, taskId, "Canceled.");
    },
  };

  async function work(run: Run): Promise<void> {
    const { taskId, contextId } = run.live!;
    const limit = (text: string) => {
      clearTimeout(run.timer);
      run.timer = setTimeout(() => void stop(run, TaskState.TASK_STATE_FAILED, text), settings.taskSeconds * 1000);
    };
    let conversation: Conversation | undefined;
    let result: Result | undefined;
    try {
      if (run.place.state === "waiting") {
        limit("The agent was busy for too long. Try again later.");
        await Promise.race([run.place.started.promise, run.ended.promise]);
        if (run.closed) return;
        publishStatus(run, TaskState.TASK_STATE_WORKING);
      }
      limit(`Stopped: the work took longer than the limit of ${settings.taskSeconds} seconds.`);

      const found = conversationOf(run.caller, contextId);
      conversation = run.conversation = found.conversation;
      conversation.users++; // Not dropped while it is in use.
      clearTimeout(conversation.session?.timer);
      conversations.put(run.caller, contextId, conversation);

      // Lets the answer to returnImmediately go out first, even when handle() computes without a pause.
      await new Promise((r) => setImmediate(r));
      if (run.closed) return;
      if (conversation.question === taskId) conversation.question = undefined; // This turn has the answer.
      tell(conversation);
      const turn = turnOf(run, conversation, found.isNew);
      run.pending = undefined; // From here on it belongs to handle().
      run.working = true;
      result = await currentSignal.run(run.abort.signal, async () => agent.handle(turn));
      finish(run, result, turn.interactive);
    } catch (error) {
      if (result?.kind === "ask") dismiss(conversation, taskId, result.state);
      if (run.closed) return; // A handler that was stopped may throw what it likes.
      if (error instanceof Refusal) return finish(run, rejected(error.message), true);
      log(`a2a: task ${taskId}: handle() failed: ${details(error)}`);
      finish(run, failed(failureText(error)), true);
    } finally {
      run.working = false;
      dismiss(run.conversation, taskId, run.pending); // handle() never got it.
      if (conversation) {
        if (conversation.session) conversation.session.openedBy = undefined;
        else if (run.lost) markForgotten(conversation);
        conversation.users--;
        rest(conversation);
        conversations.put(run.caller, contextId, conversation);
      }
      runs.delete(run);
      queue.leave(run.place); // Only now, so that two turns of one conversation never overlap.
      run.idle.resolve();
    }
  }

  function turnOf(run: Run, stored: Conversation, isNew: boolean): Turn {
    const message = run.request.message as Message;
    const metadata = { ...run.request.metadata, ...message.metadata };
    const texts: string[] = [];
    const parts: TurnPart[] = [];
    for (const { content, filename: name, mediaType } of message.parts) {
      if (content?.$case === "text") texts.push(content.value);
      else if (content?.$case === "raw") parts.push({ type: "file", name, mediaType: mediaType || "application/octet-stream", bytes: Buffer.from(content.value as any) });
      else if (content?.$case === "data") parts.push({ type: "data", data: content.value, mediaType: mediaType || "application/json" });
      else if (content?.$case === "url") {
        texts.push(name ? `${name}: ${content.value}` : content.value);
        parts.push({ type: "url", url: content.value, name, mediaType });
      }
    }
    const conversation: Turn["conversation"] = {
      isNew,
      get data() { return stored.data; },
      set data(value) { stored.data = value ?? {}; }, // `data = {...}` must not be lost.
      get forgotten() { stored.told ||= stored.forgotten; return stored.forgotten; },
    };
    const quiet = [run.request.metadata, message.metadata].some((m) => m?.["agentoverse.non_interactive"] === true);
    return {
      text: texts.join("\n"), parts, caller: run.caller, contextId: run.live!.contextId, taskId: run.live!.taskId,
      conversation, pending: run.pending, interactive: !quiet, metadata, signal: run.abort.signal,
      progress: (text) => { if (!run.closed) publishStatus(run, TaskState.TASK_STATE_WORKING, String(text)); },
      stream: (delta) => {
        if (run.closed || !delta) return;
        run.collected += delta;
        if (!run.streaming) return;
        run.unsent += delta;
        run.flushTimer ??= setTimeout(() => flush(run, false), STREAM_FLUSH_MS);
      },
      session: (open, options = {}) => openSession(run, open, options.idleSeconds ?? 900),
      dropSession: () => (run.working ? dropSession(stored) : Promise.resolve()),
    };
  }

  function flush(run: Run, last: boolean): void {
    clearTimeout(run.flushTimer);
    delete run.flushTimer;
    if (!run.unsent && !(last && run.chunks)) return;
    publishArtifact(run, run.artifactId, "answer", [textPart(run.unsent)], run.chunks > 0, last);
    run.unsent = "";
    run.chunks++;
  }

  /** The handler returned. Its answer counts, unless the task was stopped in the meantime. */
  function finish(run: Run, result: Result, interactive: boolean): void {
    const conversation = run.conversation!;
    const { taskId } = run.live!;
    if (result?.kind === "ask") {
      if (conversation.session) conversation.question = taskId;
      if (run.closed || !interactive) dismiss(conversation, taskId, result.state);
    }
    if (run.closed) return;
    let state = TaskState.TASK_STATE_FAILED;
    let text = GENERIC_FAILURE;
    let answered = false;
    let artifacts: { name: string; part: Part }[] = [];
    if (result?.kind === "done" || result?.kind === "ask") {
      artifacts = result.files.map((f) => {
        const name = String(f.name ?? "file");
        return { name, part: part({ $case: "raw", value: Buffer.from(f.bytes as Uint8Array) }, String(f.mediaType ?? "application/octet-stream"), name) };
      });
      if (result.data !== undefined) {
        // Through JSON, so that a Date or a class instance arrives as callers will see it.
        const data: unknown = JSON.parse(JSON.stringify(result.data));
        if (tooComplex(data, Infinity)) throw new Error(`the data has more than ${MAX_DEPTH} levels.`);
        artifacts.push({ name: "data", part: part({ $case: "data", value: data }, "application/json") });
      }
    }
    let note = "";
    if (conversation.forgotten && (result?.kind === "done" || (result?.kind === "ask" && interactive))) {
      if (!conversation.told) note = `\n\n${FORGOTTEN}`;
      forgotten.get(run.caller)?.delete(conversation.id);
    }
    if (result?.kind === "done") {
      state = TaskState.TASK_STATE_COMPLETED;
      // Callers show the text of the final status, so it always holds the whole answer.
      text = result.text ?? run.collected;
      if (run.collected && text.trim() !== run.collected.trim()) log(`a2a: task ${taskId}: done(text) differs from the text given to turn.stream().`);
      answered = !!text.trim();
      if (!answered) text = artifacts.length ? `Result: ${artifacts.map((a) => a.name).join(", ")}` : "The agent finished without any text.";
      text += note;
      if (run.streaming && run.collected) run.unsent += note;
    } else if (result?.kind === "failed" || result?.kind === "rejected") {
      if (result.kind === "rejected") state = TaskState.TASK_STATE_REJECTED;
      text = String(result.text || GENERIC_FAILURE);
    } else if (result?.kind === "ask") {
      text = note ? `${FORGOTTEN}\n\n${result.text}` : String(result.text); // First, because a question often ends with what the caller is asked to approve.
      if (interactive) state = TaskState.TASK_STATE_INPUT_REQUIRED;
      else text = `Something is missing, and nobody can answer in this run: ${text}`;
    } else log(`a2a: task ${taskId}: handle() must return done(), failed(), rejected() or ask().`);

    if (state === TaskState.TASK_STATE_COMPLETED) {
      flush(run, true);
      // The spec wants results in artifacts; some clients show only the status message. So the answer is in both.
      if (answered && !run.chunks) publishArtifact(run, run.artifactId, "answer", [textPart(text)]);
    }
    run.closed = true;
    for (const a of artifacts) publishArtifact(run, randomUUID(), a.name, [a.part]);
    if (state === TaskState.TASK_STATE_INPUT_REQUIRED) {
      const record = tasks.of(run.caller).get(taskId);
      if (record) Object.assign(record, { pending: (result as { state: unknown }).state, conversation });
    }
    end(run, state, text);
  }

  /** Cancel, time limit or shutdown: tells the handler to stop, waits for it, and only then says that it stopped. */
  async function stop(run: Run, state: State, text: string): Promise<void> {
    if (!run.closed) {
      const latest = Date.now() + STOP_MS;
      run.closed = true;
      run.abort.abort(new Error(text));
      if (run.place.state === "running" && !(await within(STOP_MS, run.idle.promise))) {
        log(`a2a: task ${run.live!.taskId}: the work ignores turn.signal and is still running after ${STOP_MS / 1000} seconds. The task ends, the work may not.`);
      }
      // handle() has dropped the session: say that the work has stopped when it is gone.
      if (run.conversation && closings.has(keyOf(run.conversation))) await within(Math.max(0, latest - Date.now()), allClosed(run.conversation));
      end(run, state, text);
    }
    await run.ended.promise;
  }

  function end(run: Run, state: State, text: string): void {
    clearTimeout(run.timer);
    clearTimeout(run.flushTimer);
    // A question or a failure is no answer: take the streamed pieces back.
    if (run.chunks && state !== TaskState.TASK_STATE_COMPLETED) publishArtifact(run, run.artifactId, "answer", [textPart("")]);
    publishStatus(run, state, text);
    run.ended.resolve();
  }

  // ---------------------------------------------------------------- the SDK's handler, with duplicates caught first

  class Handler extends sdk.server.DefaultRequestHandler {
    override async sendMessage(request: SendRequest, context: CallContext) {
      const { claim, run } = admit(request, context, false);
      if (run) {
        try { return await super.sendMessage(request, context); } catch (error) { giveUp(run, error); throw error; }
      }
      await (request.configuration?.returnImmediately ? claim.accepted.promise : claim.settled.promise);
      return this.again(claim, context, request.configuration?.historyLength);
    }

    /** The task of a repeated message. */
    private async again(claim: Claim, context: CallContext, historyLength?: number) {
      if (!tasks.of(callerOf(context)).has(claim.taskId)) throw new TaskNotFoundError("This message was handled before, but its task is no longer kept.");
      return this.getTask({ tenant: "", id: claim.taskId, historyLength }, context);
    }

    override async *sendMessageStream(request: SendRequest, context: CallContext): AsyncGenerator<StreamEvent, void, undefined> {
      if (!this.streams) throw new UnsupportedOperationError("This agent does not stream.");
      const { claim, run } = admit(request, context, true);
      if (run) {
        yield* keepReading(super.sendMessageStream(request, context), (error) => giveUp(run, error));
        return;
      }
      await claim.accepted.promise;
      if (claim.finished) yield { payload: { $case: "task", value: await this.again(claim, context) } };
      else yield* this.resubscribe({ tenant: "", id: claim.taskId }, context);
    }

    private readonly streams = (card["capabilities"] as { streaming: boolean }).streaming;
  }

  const handler = new Handler(sdk.core.AgentCard.fromJSON(card), store, executor, buses);
  const transport = new sdk.server.JsonRpcTransportHandler(handler);

  async function close(): Promise<void> {
    closing = true;
    clearInterval(sweeper);
    const dropAll = (which: (c: Conversation) => boolean) => {
      for (const [id, record] of tasks.entries()) {
        if (record.run || !record.conversation || !which(record.conversation)) continue;
        dismiss(record.conversation, id, record.pending);
        delete record.pending;
      }
      for (const [, c] of conversations.entries()) if (which(c)) forget(c);
    };
    dropAll((c) => !c.users); // These need not wait for the work of others.
    await Promise.all([...runs].filter((run) => run.live).map((run) => stop(run, TaskState.TASK_STATE_CANCELED, "The agent is shutting down.")));
    dropAll(() => true);
    await Promise.all([...closings.values()].flatMap((mine) => [...mine]));
  }
  return { transport, close };
}

/**
 * Reads a stream to its end even when the client has gone. The SDK saves a streamed task only while somebody reads,
 * so without this a dropped connection would leave the task "working" for ever.
 */
async function* keepReading<T>(source: AsyncGenerator<T, void, undefined>, onError: (error: unknown) => void): AsyncGenerator<T, void, undefined> {
  const items: T[] = [];
  let over = false;
  let gone = false;
  let failure: { error: unknown } | undefined;
  let wake = deferred();
  void (async () => {
    try {
      for await (const item of source) {
        if (!gone) items.push(item);
        wake.resolve();
      }
    } catch (error) {
      onError(error);
      failure = { error };
    }
    over = true;
    wake.resolve();
  })();
  try {
    for (;;) {
      while (items.length) yield items.shift() as T;
      if (over) break;
      wake = deferred();
      await wake.promise;
    }
    if (failure) throw (failure as { error: unknown }).error;
  } finally {
    gone = true;
    items.length = 0;
  }
}

// ------------------------------------------------------------------------------------------------ HTTP

const METHODS = new Set([
  "SendMessage", "SendStreamingMessage", "GetTask", "ListTasks", "CancelTask", "SubscribeToTask", "GetExtendedAgentCard",
  "CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig", "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig",
]);
type RpcId = string | number | null;
class RpcError extends Error {
  readonly code: number;
  readonly id: RpcId;
  readonly status: number;
  constructor(code: number, message: string, id: RpcId = null, status = 200) {
    super(message);
    this.code = code;
    this.id = id;
    this.status = status;
  }
}

/** Says what is wrong with the parameters of a send, or nothing. The SDK would accept or silently change these. */
function sendProblem(params: unknown, modes: string[]): string | RpcError | undefined {
  const message = isObject(params) ? params["message"] : undefined;
  if (!isObject(message)) return "params.message is missing.";
  if (tooComplex(params, MAX_OBJECTS)) return `The message has more than ${MAX_DEPTH} levels, or more than ${MAX_OBJECTS} parts, objects and lists.`;
  const field = (name: string, other: string) => message[name] ?? message[other]; // Both spellings are valid ProtoJSON.
  const id = field("messageId", "message_id");
  if (typeof id !== "string" || !id.trim()) return "message.messageId is missing.";
  if (message["role"] !== "ROLE_USER" && message["role"] !== 1) return "message.role must be ROLE_USER.";
  for (const v of [id, field("contextId", "context_id") ?? "", field("taskId", "task_id") ?? ""]) {
    if (typeof v !== "string" || v.length > MAX_ID) return `message.messageId, contextId and taskId must be text of up to ${MAX_ID} characters.`;
  }
  const parts = message["parts"];
  if (!Array.isArray(parts) || !parts.length) return "message.parts must hold one part or more.";
  let content = false;
  let unknown = false;
  for (const p of parts as unknown[]) {
    const kinds = isObject(p) ? ["text", "raw", "url", "data"].filter((k) => p[k] !== undefined && p[k] !== null) : [];
    if (!isObject(p) || kinds.length !== 1) return "Every part needs exactly one of text, raw, url or data.";
    const kind = kinds[0] as string;
    const value = p[kind];
    if (kind !== "data" && typeof value !== "string") return `A ${kind} part must hold a string.`;
    if (kind === "raw" && !/^[A-Za-z0-9+/_-]*={0,2}$/.test(value as string)) return "A raw part must hold base64.";
    if (kind === "data" || (value as string).trim()) content = true;
    const type = mediaType(String(p["mediaType"] ?? p["media_type"] ?? "")) || (kind === "data" ? "application/json" : "application/octet-stream");
    if (kind !== "text" && !modes.some((m) => m === type || m === "*/*" || (m.endsWith("/*") && type.startsWith(m.slice(0, -1))))) unknown = true;
  }
  if (!content) return "The message is empty. Send at least one part with content.";
  // An agent that does not expect a file would ignore it and answer as if it had read it.
  const also = modes.length ? ` and parts with one of these media types: ${modes.join(", ")}` : " only";
  return unknown ? new RpcError(-32005, `This agent takes text${also}. The message has another part, so nothing was done.`) : undefined;
}

/** Reads the body and stops storing it at the limit, whatever Content-Length says. */
async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const parsed = (req as { body?: unknown }).body;
  if (req.readableEnded) { // A body parser of the host application was faster. Its own limit applied.
    if (isObject(parsed) && !Buffer.isBuffer(parsed) || Array.isArray(parsed)) return parsed;
    return parseJson(Buffer.isBuffer(parsed) || typeof parsed === "string" ? parsed.toString() : "");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
    else chunks.length = 0;
    // Read on without keeping it: many clients read the answer only after they have sent everything. A huge body is cut.
    if (size > limit * 4 + 32 * 1024 * 1024) break;
  }
  if (size > limit) throw new RpcError(-32600, `The request is larger than ${limit} bytes.`, null, 413);
  return parseJson(Buffer.concat(chunks as any[]).toString("utf8"));
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new RpcError(-32700, "The body is not valid JSON."); }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.destroyed) return;
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": data.length, "X-Content-Type-Options": "nosniff", ...headers });
  res.end(res.req?.method === "HEAD" ? undefined : data);
}

/** Builds the A2A interface. Throws a SettingsError when a setting is missing or wrong. */
export function createA2A(agent: Agent, options: A2AOptions = {}): A2A {
  const log = options.log ?? ((line: string) => console.error(line));
  const env = options.env ?? process.env;
  const settings = readSettings(env, options.host, options.port);
  const budget = stepBudget(agent.card);
  // End a little earlier than the platform, so that the caller reads our text and no work goes on unseen.
  if (budget && !env["A2A_TASK_SECONDS"]?.trim()) settings.taskSeconds = budget - Math.min(30, Math.floor(budget / 10));
  const waits = budget ?? AGENTOVERSE_SECONDS;
  const path = options.path ?? "/a2a";
  const card = buildCard(agent.card, settings, path);
  hideKeys(settings.keys, env);
  const modes = [...new Set([...(agent.card.inputModes ?? []), ...agent.card.skills.flatMap((s) => s.inputModes ?? [])].map(mediaType))].filter((m) => m !== "text/plain").sort();
  // An ordinary photo is larger than 1 MiB.
  if (!env["A2A_MAX_BODY_BYTES"]?.trim() && modes.some((m) => m !== "application/json")) settings.maxBodyBytes = 10 * 1024 * 1024;
  const core = loadSdk().then((sdk) => ({ sdk, ...createCore(sdk, agent, card, settings, log) }));
  const ready = core.then(() => undefined);
  ready.catch(() => {}); // Reported by whoever awaits `ready`, and by every request.

  let closed: Promise<void> | undefined;

  /** The caller's name, or undefined for a wrong or missing key. */
  function callerOf(req: IncomingMessage): string | undefined {
    if (!settings.keys.length) return "anonymous";
    const bearer = /^bearer +(\S+) *$/i.exec(req.headers.authorization ?? "")?.[1];
    const header = req.headers["x-api-key"];
    const given = keyDigest(bearer ?? (typeof header === "string" ? header.trim() : ""));
    let name: string | undefined;
    // Every key is compared, and in constant time, so the time of an answer says nothing about a key.
    for (const key of settings.keys) if (timingSafeEqual(key.digest as any, given as any)) name = key.name;
    return name;
  }

  async function serveRpc(req: IncomingMessage, res: ServerResponse, caller: string): Promise<void> {
    // A web page can point its own host name at 127.0.0.1 and so reach a local agent that needs no key.
    const host = (req.headers.host ?? "").replace(/:\d*$/, "").toLowerCase();
    if (settings.onlyLocal && host && !isLoopback(host) && host !== new URL(settings.publicUrl).hostname) {
      throw new RpcError(-32600, "This agent has no key and answers only at a local address, or at the one in A2A_PUBLIC_URL.", null, 403);
    }
    const contentType = req.headers["content-type"];
    // Also keeps web pages out: a browser sends other types, or none, to a local agent without asking.
    if (!/^application\/json\s*(;|$)/i.test(contentType ?? "")) throw new RpcError(-32005, "The Content-Type must be application/json.");
    const body = await readBody(req, settings.maxBodyBytes);
    const rawId = isObject(body) ? body["id"] : null;
    const id: RpcId = typeof rawId === "string" || (typeof rawId === "number" && Number.isInteger(rawId)) ? rawId : null;
    if (!isObject(body) || body["jsonrpc"] !== "2.0" || typeof body["method"] !== "string" || (rawId !== id && rawId !== undefined)) {
      throw new RpcError(-32600, "The body is not a JSON-RPC 2.0 request.", id);
    }
    // A request without the header means 0.3 (section 3.6.2). The version may also be a query parameter.
    // The owner may know callers that speak 1.0 and send none. The method names of 0.3 are different, so nothing can be mixed up.
    const version = String(req.headers["a2a-version"] || new URLSearchParams((req.url ?? "").split("?")[1]).get("A2A-Version") || (settings.noVersionOk ? "1.0" : "0.3")).trim();
    const { sdk, transport } = await core;
    if (version !== "1.0") {
      const error = sdk.server.JsonRpcTransportHandler.mapToJSONRPCError(new sdk.errors.VersionNotSupportedError("This agent speaks A2A 1.0. Send the header A2A-Version: 1.0."));
      log(`a2a: ${caller}: refused: another A2A version`);
      return sendJson(res, 200, { jsonrpc: "2.0", id, error });
    }
    const method = body["method"];
    if (!METHODS.has(method)) throw new RpcError(-32601, "The agent has no such method.", id);
    const problem = method === "SendMessage" || method === "SendStreamingMessage" ? sendProblem(body["params"], modes) : undefined;
    if (problem) throw typeof problem === "string" ? new RpcError(-32602, problem, id) : new RpcError(problem.code, problem.message, id);
    if (isObject(body["params"]) && body["params"]["tenant"]) throw new RpcError(-32602, "This agent has no tenants.", id);

    const context = new sdk.server.ServerCallContext({
      user: { isAuthenticated: settings.keys.length > 0, userName: caller },
      requestedVersion: version,
      requestedExtensions: String(req.headers["a2a-extensions"] ?? "").split(",").map((e) => e.trim()).filter(Boolean),
    });
    type Reply = { error?: { code: number; message: string; data?: unknown } | undefined };
    /** The SDK puts the text of any exception into an internal error. That text is for our log only. */
    const clean = (reply: Reply): Reply => {
      if (!reply.error) return reply;
      log(`a2a: ${caller}: ${method} refused: ${reply.error.code} ${oneLine(reply.error.message)}`);
      return reply.error.code === -32603 && reply.error.message !== BUSY ? { ...reply, error: { code: -32603, message: "Internal error." } } : reply;
    };
    const gone = new AbortController();
    if (method === "SendStreamingMessage" || method === "SubscribeToTask") context.state.set(GONE, gone.signal);
    const answer = await transport.handle(body as Parameters<typeof transport.handle>[0], context);
    if (!(Symbol.asyncIterator in answer)) return sendJson(res, 200, clean(answer as Reply));

    // A stream. An error before the first event is an ordinary JSON answer.
    const failure = (error: unknown) => clean({ jsonrpc: "2.0", id, error: sdk.server.JsonRpcTransportHandler.mapToJSONRPCError(error) } as Reply);
    const events = answer[Symbol.asyncIterator]();
    let next: IteratorResult<unknown>;
    try { next = await events.next(); } catch (error) { gone.abort(); return sendJson(res, 200, failure(error)); }
    res.writeHead(200, sdk.core.SSE_HEADERS);
    const beat = setInterval(() => res.write(": still here\n\n"), 15_000); // So that a proxy does not cut a quiet stream.
    const closed = new Promise<{ done: true; value: undefined }>((r) => res.once("close", () => r({ done: true, value: undefined })));
    try {
      while (!next.done && !res.destroyed) {
        if (!res.write(sdk.core.formatSSEEvent(next.value))) await Promise.race([closed, new Promise((r) => res.once("drain", r))]);
        next = await Promise.race([events.next(), closed]);
      }
    } catch (error) {
      if (!res.destroyed) res.write(sdk.core.formatSSEEvent(failure(error)));
    } finally {
      clearInterval(beat);
      gone.abort();
      void events.return?.()?.catch(() => {}); // The work itself goes on, see keepReading.
      res.end();
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse, next?: (error?: unknown) => void): Promise<void> {
    const where = (req.url ?? "/").split("?")[0];
    if (where === CARD_PATH && (req.method === "GET" || req.method === "HEAD")) return sendJson(res, 200, card);
    if (where !== path && where !== `${path}/`) return next ? next() : sendJson(res, 404, { error: "Not found." });
    if (req.method !== "POST") return sendJson(res, 405, { error: "Use POST." }, { Allow: "POST" });
    const caller = callerOf(req); // Before a single byte of the body is read.
    if (caller === undefined) {
      log("a2a: refused: no valid key");
      return sendJson(res, 401, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "A valid key is required." } }, { "WWW-Authenticate": 'Bearer realm="a2a"' });
    }
    try { await serveRpc(req, res, caller); } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      log(`a2a: ${caller}: refused: ${error.code} ${error.message}`);
      sendJson(res, error.status, { jsonrpc: "2.0", id: error.id, error: { code: error.code, message: error.message } }, error.status === 413 ? { Connection: "close" } : {});
    }
  }

  return {
    ready,
    card,
    summary: `${agent.card.name}: ${settings.publicUrl}${path}, callers: ${settings.keys.length ? [...new Set(settings.keys.map((k) => k.name))].join(", ") : "ANYONE (no key is set)"}. Tasks and conversations are in memory: run one process.`
      + (settings.taskSeconds > waits ? ` Work on one message may take ${settings.taskSeconds} s. If Agentoverse calls this agent: it gives up after ${waits} s. See A2A_TASK_SECONDS in README.md.` : ""),
    handler(req, res, next) {
      serve(req, res, next).catch((error: unknown) => {
        if (req.destroyed && !req.complete) return; // The client went away in the middle of its request.
        log(`a2a: a request failed: ${details(error)}`);
        if (res.headersSent) res.destroy();
        else sendJson(res, 500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error." } });
      });
    },
    close() {
      closed ??= (async () => {
        await core.then((c) => c.close(), () => {});
        if (options.onClose) await finishes(options.onClose, "onClose", log);
        await stopAllCommands();
      })();
      return closed;
    },
  };
}

// ------------------------------------------------------------------------------------------------ start and stop

export interface ServeOptions extends Pick<A2AOptions, "onClose"> {
  /** Runs before the server takes the first request, for example to open a database. When it fails, the server does not start. */
  onStart?: () => unknown;
}

/** Starts a server of its own when `name` is the file Node was started with. Importing that file starts nothing. */
export function serveIfMain(agent: Agent, name: string, options: ServeOptions = {}): void {
  // By name, because import.meta does not compile in a CommonJS project and require.main does not exist in ESM.
  if (basename(process.argv[1] ?? "").replace(/\.[cm]?[jt]s$/, "") === name) void serve(agent, options);
}

/** Starts a server of its own. Address: --host and --port, or HOST and PORT, or 127.0.0.1:9000. */
export async function serve(agent: Agent, { onStart, ...options }: ServeOptions = {}): Promise<void> {
  const refuse = (reason: string): never => {
    console.error(`a2a: not starting: ${reason}`);
    process.exit(1);
  };
  const flag = (name: string): string | undefined => {
    const at = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    const [, value] = (process.argv[at] ?? "").split("=");
    return at < 0 ? undefined : value ?? process.argv[at + 1] ?? "";
  };
  const host = flag("host") ?? (process.env["HOST"] || "127.0.0.1");
  const port = Number(flag("port") ?? (process.env["PORT"] || 9000));
  if (!Number.isInteger(port) || port < 1 || port > 65535) refuse("the port must be a number from 1 to 65535.");

  let a2a!: A2A;
  try {
    a2a = createA2A(agent, { ...options, host, port });
    await a2a.ready;
  } catch (error) {
    refuse(error instanceof SettingsError ? error.message : `the A2A SDK does not load. Is @a2a-js/sdk installed? ${details(error)}`);
  }
  try { await onStart?.(); } catch (error) { refuse(`onStart failed: ${details(error)}`); }
  const server: Server = createServer((req, res) => a2a.handler(req, res));
  // Time for a caller to send its request. Not as options: older @types/node do not know them.
  server.requestTimeout = server.headersTimeout = 30_000;
  server.on("error", (error: NodeJS.ErrnoException) => refuse(`cannot listen on ${host}:${port} (${error.code ?? "error"}).`));
  server.listen(port, host, () => console.error(`a2a: listening on ${host}:${port}. ${a2a.summary}`));

  // Agent libraries often leave a rejected promise behind when they are cancelled. One of those must not end the server.
  process.on("unhandledRejection", (reason) => console.error(`a2a: a promise nobody waited for failed: ${details(reason)}`));
  let stopping = false;
  const shutdown = async () => {
    if (stopping) process.exit(1); // The second signal: no more patience.
    stopping = true;
    console.error("a2a: shutting down");
    setTimeout(() => {
      console.error(`a2a: the shutdown took longer than ${EXIT_MS / 1000} seconds. Ending the process.`);
      process.exit(1);
    }, EXIT_MS);
    const closed = new Promise((r) => server.close(r)); // No new connections from here on.
    await a2a.close();
    // Callers that wait get their final answer. A connection closes when its answer is out.
    for (let i = 0; i < 20 && !(await within(50, closed)); i++) server.closeIdleConnections();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("SIGHUP", () => void shutdown()); // The terminal was closed. Commands have their own process group and would stay.
}

// ------------------------------------------------------------------------------------------------ commands and files

export interface CommandOptions {
  /** Goes to standard input. The right place for text from a caller. */
  input?: string | Uint8Array;
  cwd?: string;
  /** Added to the few variables a command gets. Name what it needs: { OPENAI_API_KEY: process.env.OPENAI_API_KEY }. */
  env?: Record<string, string | undefined>;
  /** Default: only the time limit of the turn. */
  timeoutSeconds?: number;
  /**
   * Per stream, default 1 MiB. Of stdout the beginning is kept, and `truncated` says that the answer is not complete. Of
   * stderr the end is kept, where the cause stands, and `stderrTruncated` is true.
   */
  maxOutputBytes?: number;
  /** Stops it too. The signal of the turn that is running always counts. */
  signal?: AbortSignal;
}
export interface CommandResult { code: number; stdout: string; stderr: string; truncated: boolean; stderrTruncated: boolean }

const PASSED_ON = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_\w+|TERM|TMPDIR|TEMP|TMP|TZ|SSL_CERT_FILE|SSL_CERT_DIR|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES.*)$/i;
const commands = new Set<{ stop: () => void; kill: () => void; gone: Promise<void> }>();
let exitHook = false;

async function stopAllCommands(): Promise<void> {
  for (const command of commands) command.stop();
  await Promise.all([...commands].map((command) => command.gone));
}

/** All processes of this computer: number -> its parent and its start time. */
function processes(): Map<number, { parent: number; began: string }> {
  const table = new Map<number, { parent: number; began: string }>();
  if (existsSync("/proc/self/stat")) { // Linux, where small images have no `ps`.
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        table.set(Number(name), { parent: Number(fields[1]), began: fields[19]! });
      } catch { /* It has just ended. */ }
    }
    return table;
  }
  const ps = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "lstart="], { encoding: "utf8", timeout: 2_000, maxBuffer: 16 * 1024 * 1024 });
  if (ps.status !== 0) console.error(`a2a: \`ps\` does not work (${ps.error?.message ?? (ps.stderr.trim() || `exit code ${ps.status}`)}). Commands that run in a session of their own are not stopped.`);
  else for (const line of ps.stdout.split("\n")) {
    const [, pid, parent, began] = /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(line) ?? [];
    if (pid) table.set(Number(pid), { parent: Number(parent), began: began! });
  }
  return table;
}

/** Starts a program with few environment variables, in a process group of its own. */
function launch(argv: string[], options: CommandOptions, stdin: boolean, stderr: "pipe" | "inherit") {
  const [program, ...args] = argv;
  if (!program) throw new Error("The command needs a program.");
  const env: Record<string, string> = {};
  for (const [name, value] of [...Object.entries(process.env).filter(([n]) => PASSED_ON.test(n)), ...Object.entries(options.env ?? {})]) {
    if (value !== undefined && !/^A2A_API_KEY/i.test(name)) env[name] = value; // The agent's own keys never leave this process.
  }
  const windows = process.platform === "win32";
  if (!exitHook) process.on("exit", () => { for (const command of commands) command.kill(); }); // Also after a crash.
  exitHook = true;
  const child = spawn(program, args, { shell: false, detached: !windows, windowsHide: true, env, stdio: [stdin ? "pipe" : "ignore", "pipe", stderr], ...(options.cwd === undefined ? {} : { cwd: options.cwd }) });
  child.stdin?.on("error", () => {}); // The program ended without reading its input.
  const gone = deferred();
  let force: NodeJS.Timeout | undefined;
  let stopped = false;
  let ended = false; // Then another program may have the number.
  let known = new Map<number, string>(); // What it started: process number -> start time.
  const kill = (how: NodeJS.Signals) => {
    if (!child.pid || ended) return;
    if (windows) { spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }); return; }
    const running = child.exitCode === null && child.signalCode === null;
    if (running || known.size) { // Look before the kill: the children of a program that has ended have another parent.
      const table = processes();
      const family = new Set([...known].filter(([pid, began]) => table.get(pid)?.began === began).map(([pid]) => pid));
      if (running) family.add(child.pid);
      for (const parent of family) for (const [pid, p] of table) if (p.parent === parent) family.add(pid); // It grows while the loop runs.
      family.delete(child.pid);
      known = new Map([...family].map((pid) => [pid, table.get(pid)!.began]));
    }
    // Those with a session of their own are not in the group.
    for (const pid of [-child.pid, ...known.keys()]) try { process.kill(pid, how); } catch { /* It has ended. */ }
  };
  const finalKill = () => {
    kill("SIGKILL");
    child.stdout?.destroy(); // Something that left the process group could hold these open for ever.
    child.stderr?.destroy();
  };
  const command = {
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(force);
      kill("SIGTERM");
      force = setTimeout(finalKill, 2_000);
    },
    kill: () => kill("SIGKILL"),
    gone: gone.promise,
  };
  commands.add(command);
  const over = () => {
    ended = true;
    clearTimeout(force);
    commands.delete(command);
    gone.resolve();
  };
  child.on("error", over);
  // The program has ended, but something it started may still run and hold the output open.
  child.on("exit", () => {
    kill("SIGKILL");
    clearTimeout(force);
    force = setTimeout(finalKill, 1_000);
  });
  child.on("close", over);
  return { child, ...command, wasStopped: () => stopped };
}

/** A program that goes on running. */
export interface Program {
  readonly pid: number;
  readonly alive: boolean;
  /** Not there after startCommand(..., { stdin: false }). */
  stdin: Writable;
  /** Use this or readLine(), not both. */
  stdout: Readable;
  /** The next line of its output, or undefined after the last one. */
  readLine(): Promise<string | undefined>;
  /** Stops it with everything it started. */
  close(): Promise<void>;
}

/**
 * Starts a program that keeps a conversation, with the same rules as runCommand(). Use it with turn.session():
 *   const program = await turn.session(() => startCommand(["my-agent", "chat"]));
 * Its stderr goes to the stderr of the server. `stdin: false` is for a program that you call over a port: some read a
 * piped standard input to its end before they start.
 */
export async function startCommand(argv: string[], options: Pick<CommandOptions, "cwd" | "env"> & { stdin?: boolean } = {}): Promise<Program> {
  const { child, stop, gone } = launch(argv, options, options.stdin ?? true, "inherit");
  await new Promise<void>((ok, no) => { child.once("spawn", ok).once("error", no); });
  const stdout = child.stdout!;
  let lines: AsyncIterator<string> | undefined;
  const program: Program = {
    pid: child.pid!, stdin: child.stdin!, stdout,
    get alive() { return child.exitCode === null && child.signalCode === null; },
    async readLine() {
      lines ??= createInterface({ input: stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
      const { value, done: ended } = await lines.next();
      return ended ? undefined : value;
    },
    close() { stop(); return gone; },
  };
  opening.getStore()?.push(program);
  return program;
}

/**
 * Runs a program: no shell, its own process group, few environment variables, limited output. The whole process tree is
 * stopped on cancel, on a time limit and on shutdown; then the promise is rejected. Children that still run when the
 * program ends by itself are stopped too, except those in a session or process group of their own.
 * A bad exit code is not an error here.
 * Text from a caller goes into `input`, or after "--" in argv, or through safeArg().
 */
export async function runCommand(argv: string[], options: CommandOptions = {}): Promise<CommandResult> {
  const signals = [options.signal, currentSignal.getStore()].filter((s): s is AbortSignal => s !== undefined);
  for (const s of signals) s.throwIfAborted();
  const limit = options.maxOutputBytes ?? 1024 * 1024;
  const { child, stop: end, wasStopped } = launch(argv, options, options.input !== undefined, "pipe");
  return new Promise((ok, no) => {
    let reason: unknown;
    const stop = (why: unknown) => { reason ??= why; end(); };
    const onAbort = (event: Event) => stop((event.target as AbortSignal).reason);
    const timer = options.timeoutSeconds ? setTimeout(() => stop(new Error(`${basename(argv[0]!)} took longer than ${options.timeoutSeconds} seconds.`)), options.timeoutSeconds * 1000) : undefined;
    for (const s of signals) s.addEventListener("abort", onAbort, { once: true });

    const collect = (stream: Readable, keepEnd: boolean) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let cut = false;
      stream.on("data", (chunk: Buffer) => {
        cut ||= size + chunk.length > limit;
        if (!keepEnd && size === limit) return;
        chunks.push(keepEnd ? chunk : chunk.subarray(0, limit - size));
        size += chunks[chunks.length - 1]!.length;
        while (keepEnd && chunks.length > 1 && size - chunks[0]!.length >= limit) size -= chunks.shift()!.length;
      });
      stream.on("error", () => {});
      return () => ({ text: Buffer.concat(chunks as any[]).subarray(Math.max(0, size - limit)).toString("utf8"), cut });
    };
    const stdout = collect(child.stdout!, false);
    const stderr = collect(child.stderr!, true);
    child.stdin?.end(options.input);

    const finish = (settle: () => void) => {
      clearTimeout(timer);
      for (const s of signals) s.removeEventListener("abort", onAbort);
      settle();
    };
    child.on("error", (error) => finish(() => no(error)));
    child.on("close", (code, killedBy) => finish(() => {
      if (wasStopped()) no(reason ?? new Error("The agent is shutting down."));
      else {
        const [out, err] = [stdout(), stderr()];
        ok({ code: code ?? 128 + (killedBy ? osConstants.signals[killedBy] : 0), stdout: out.text, stderr: err.text, truncated: out.cut, stderrTruncated: err.cut });
      }
    }));
  });
}

/** For a program that knows no "--": refuses a value from a caller that the program would read as an option. */
export function safeArg(value: string): string {
  if (value.startsWith("-") || value.includes("\0")) throw new Error("A value from the caller must not start with '-'.");
  return value;
}

/**
 * The full path of `name` inside the folder `root`, or an error when it would be outside, also through a symbolic link.
 * "." is the folder itself, for a tool that lists it; think of that before you delete.
 * The file need not exist. If others can write to the folder, they can still swap a link after this check.
 */
export function safePath(root: string, name: string): string {
  const refuse = (): never => { throw new Error("The path is outside the allowed folder."); };
  // On Windows a colon names a drive or a hidden stream of a file.
  if (!name || name.includes("\0") || (process.platform === "win32" && name.includes(":"))) refuse();
  const base = realpathSync(root);
  const target = resolve(base, name);
  let existing = target;
  let real: string | undefined;
  while (real === undefined) {
    try { real = realpathSync(existing); } catch {
      // A link that points to nothing exists for lstat only. Writing to it would create a file elsewhere.
      if (lstatSync(existing, { throwIfNoEntry: false })) refuse();
      if (dirname(existing) === existing) refuse();
      existing = dirname(existing);
    }
  }
  const path = join(real, relative(existing, target));
  const inside = relative(base, path);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) refuse();
  return path;
}
