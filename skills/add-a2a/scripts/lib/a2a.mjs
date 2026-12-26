// The A2A 1.0 JSON-RPC wire: requests, the shape of replies, and what a scenario expects of them.

import { randomUUID } from 'node:crypto';
import { STOP_STATES, TASK_STATES, wireName } from './constants.mjs';
import { firstFew, has, isObj, isStr } from './text.mjs';
import { REDIRECTS, describeHttpError, httpRequest, sseReader } from './http.mjs';
import { compilePattern } from './safe-regex.mjs';

// ---------------------------------------------------------------- JSON-RPC

// credentials: sent instead of the caller's own ([] sends none). They go only to an allowed origin.
function requestParts(ctx, iface, { headers, credentials } = {}) {
  const h = { 'content-type': 'application/json', accept: 'application/json', 'a2a-version': '1.0', ...(ctx.extensions.length ? { 'a2a-extensions': ctx.extensions.join(',') } : {}), ...(headers || {}) };
  for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
  let url = iface.url;
  if (ctx.mayCall(iface.origin)) {
    for (const c of credentials ?? ctx.credentials) {
      if (c.in === 'query') { const u = new URL(url); u.searchParams.set(c.name, c.value); url = u.href; } else h[c.name] = c.value;
    }
  }
  return { url, headers: h };
}

// A body sent as it is, for the checks that send something broken.
export function rawPost(ctx, iface, body, o = {}) {
  return httpRequest(ctx, { method: 'POST', ...requestParts(ctx, iface, o), body, timeoutMs: o.timeoutMs ?? ctx.reqMs, maxBytes: ctx.limits.maxReplyBytes, tolerant: o.tolerant });
}

// Reads a JSON-RPC response. id undefined: any id is fine.
export function readRpc(status, text, id) {
  const invalid = (detail) => ({ kind: 'invalid', status, detail, text });
  if (REDIRECTS.has(status)) return { kind: 'redirect', status, text };
  let obj;
  try { obj = JSON.parse(text); } catch { return invalid('the reply is not JSON'); }
  if (!isObj(obj) || obj.jsonrpc !== '2.0') return invalid('the reply is not a JSON-RPC 2.0 response');
  // An SDK may answer an error it finds before it reads the request with "id": null. The code is still worth reading.
  const nullId = id !== undefined && obj.id === null && isObj(obj.error);
  if (id !== undefined && obj.id !== id && !nullId) return invalid('the reply id does not match the request id');
  const hasResult = has(obj, 'result');
  const hasError = has(obj, 'error');
  if (hasResult === hasError) return invalid('a JSON-RPC response has exactly one of result and error');
  if (hasError) {
    if (!isObj(obj.error) || !Number.isInteger(obj.error.code) || typeof obj.error.message !== 'string') return invalid('the error object is malformed');
    return { kind: 'error', status, error: obj.error, nullId, text };
  }
  return { kind: 'result', status, result: obj.result, text };
}

const isMessage = (method) => method === 'SendMessage' || method === 'SendStreamingMessage';

export async function rpc(ctx, iface, method, params, o = {}) {
  if (isMessage(method)) await ctx.slot();
  const id = ++ctx.rpcId;
  if (iface.tenant) params = { ...params, tenant: iface.tenant };
  const r = await httpRequest(ctx, {
    method: 'POST', ...requestParts(ctx, iface, o), body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    timeoutMs: o.timeoutMs ?? ctx.reqMs, maxBytes: o.maxBytes ?? ctx.limits.maxReplyBytes,
  });
  if (r.error) return { kind: 'transport', limitText: o.limitText, sizeText: o.sizeText, ...r };
  if (r.status === 429) ctx.limitSeen ??= 'HTTP 429';
  return { ...readRpc(r.status, r.text, id), contentType: r.headers['content-type'] || '' };
}

// Calls a streaming method. onEvent(rpcResponse, stop) runs for each event. Resolves like rpc(), or with { kind: 'stream' }.
export async function rpcStream(ctx, iface, method, params, { timeoutMs, limitText, onEvent }) {
  if (isMessage(method)) await ctx.slot();
  const id = ++ctx.rpcId;
  if (iface.tenant) params = { ...params, tenant: iface.tenant };
  const read = sseReader();
  const r = await httpRequest(ctx, {
    method: 'POST', ...requestParts(ctx, iface, { headers: { accept: 'text/event-stream' } }), body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    timeoutMs, maxBytes: ctx.limits.maxReplyBytes,
    onText: (text, stop) => { for (const data of read(text)) onEvent(readRpc(200, data, id), stop); },
  });
  if (r.error) return { kind: 'transport', limitText, ...r };
  const contentType = r.headers['content-type'] || '';
  if (r.status === 200 && /^text\/event-stream\b/i.test(contentType)) return { kind: 'stream', status: 200 };
  return { ...readRpc(r.status, r.text, id), contentType };
}

const CODE_HINT = {
  '-32008': '. The card marks an extension as required, and a caller that does not declare it is refused. Set "required": false in the card if callers can do without it, or run the tester with --extension <uri>',
};
const statusText = (r) => (r.status === 200 ? '' : `HTTP ${r.status}, `);

export function describeRpcFailure(ctx, r, what) {
  const auth = r.status === 401 || r.status === 403 ? `. The agent refused the credential, or wants one. ${ctx.authHelp}` : '';
  switch (r.kind) {
    case 'transport': return describeHttpError(ctx, r, what);
    case 'redirect': return `${what}: the endpoint answered with a redirect (HTTP ${r.status}). A redirect is never followed`;
    case 'invalid': return `${what}: ${statusText(r)}${r.detail}${auth}`;
    case 'error': return `${what}: ${statusText(r)}JSON-RPC error ${r.error.code} (${ctx.safe(r.error.message, 240)})${CODE_HINT[r.error.code] || ''}${auth}`;
    default: return `${what}: unexpected answer`;
  }
}

// ---------------------------------------------------------------- A2A 1.0 result shapes
// Each function adds to `p`: problems break a 1.0 client, warnings do not.

export const newProblems = () => ({ problems: [], warnings: [], kind: false });

// null means "not set" in ProtoJSON, which A2A 1.0 uses (section 5.5). Returns a copy without the null fields.
function dropNulls(o, where, p) {
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null) p.warnings.push(`${where}.${k} is null. Leave the field out: not every client reads null as "not set"`);
    else out[k] = v;
  }
  return out;
}

function noteKind(o, where, p) {
  if (!('kind' in o)) return;
  p.kind = true;
  p.warnings.push(`${where} has a "kind" field, which is left over from the 0.3 form. A2A 1.0 clients should ignore it; remove it, because a strict one may not`);
}

function checkParts(parts, where, p) {
  if (!Array.isArray(parts) || parts.length === 0) { p.problems.push(`${where} has no parts`); return; }
  parts.forEach((raw, i) => {
    const w = `${where}.parts[${i}]`;
    if (!isObj(raw)) { p.problems.push(`${w} is not an object`); return; }
    noteKind(raw, w, p);
    // "data" may be null on its own: it holds any JSON value.
    const keys = ['text', 'raw', 'url', 'data'].filter((k) => k in raw);
    const present = keys.length === 1 && keys[0] === 'data' ? keys : keys.filter((k) => raw[k] !== null);
    if (present.length !== keys.length) p.warnings.push(`${w} has null fields. Leave them out`);
    if (present.length !== 1) p.problems.push(`${w} must have exactly one of text, raw, url, data`);
    else if (present[0] !== 'data' && typeof raw[present[0]] !== 'string') p.problems.push(`${w}.${present[0]} must be a string`);
  });
}

// "2026-01-31T10:00:00Z": a real UTC time. Section 5.6.1 allows no offset other than Z.
function timeOk(v) {
  const m = typeof v === 'string' && v.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?Z$/);
  if (!m) return false;
  const t = new Date(`${m[1]}Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(m[1]);
}

export function checkMessage(raw, where, p, roles = ['ROLE_AGENT']) {
  if (!isObj(raw)) { p.problems.push(`${where} is not an object`); return; }
  noteKind(raw, where, p);
  const m = dropNulls(raw, where, p);
  if (!isStr(m.messageId)) p.problems.push(`${where}.messageId is missing`);
  if (!roles.includes(m.role)) p.problems.push(`${where}.role must be ${roles.join(' or ')}`);
  checkParts(m.parts, where, p);
}

export function checkStatus(raw, where, p) {
  if (!isObj(raw)) { p.problems.push(`${where} is missing`); return; }
  noteKind(raw, where, p);
  const s = dropNulls(raw, where, p);
  if (typeof s.state !== 'string' || !has(TASK_STATES, s.state)) p.problems.push(`${where}.state must be one of the TASK_STATE_* values`);
  if (s.message !== undefined) checkMessage(s.message, `${where}.message`, p);
  if (s.timestamp !== undefined && !timeOk(s.timestamp)) p.problems.push(`${where}.timestamp must be a UTC time that ends in Z, such as 2026-01-31T10:00:00Z`);
}

export function checkArtifact(raw, where, p) {
  if (!isObj(raw)) { p.problems.push(`${where} is not an object`); return; }
  noteKind(raw, where, p);
  const a = dropNulls(raw, where, p);
  if (!isStr(a.artifactId)) p.problems.push(`${where}.artifactId is missing`);
  checkParts(a.parts, where, p);
}

export function checkTask(raw, where, p) {
  if (!isObj(raw)) { p.problems.push(`${where} is not an object`); return; }
  noteKind(raw, where, p);
  const t = dropNulls(raw, where, p);
  if (!isStr(t.id)) p.problems.push(`${where}.id is missing`);
  checkStatus(t.status, `${where}.status`, p);
  if (t.artifacts !== undefined) {
    if (!Array.isArray(t.artifacts)) p.problems.push(`${where}.artifacts is not a list`);
    else t.artifacts.forEach((a, i) => checkArtifact(a, `${where}.artifacts[${i}]`, p));
  }
  if (t.history !== undefined) {
    if (!Array.isArray(t.history)) p.problems.push(`${where}.history is not a list`);
    else t.history.forEach((m, i) => checkMessage(m, `${where}.history[${i}]`, p, ['ROLE_USER', 'ROLE_AGENT']));
  }
}

const partsOf = (x) => (isObj(x) && Array.isArray(x.parts) ? x.parts.filter(isObj) : []);
const textOf = (parts) => parts.filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n');
const bare = (text) => text.replace(/\s+/g, '');

// Many agents put the answer into the status message and into an artifact, so that every client finds it. That is one
// answer, so its text counts once. Returns the text, and the texts that each stand in one place.
function textsOfTask(t) {
  const status = textOf(isObj(t.status) ? partsOf(t.status.message) : []);
  const each = (Array.isArray(t.artifacts) ? t.artifacts : []).map((a) => textOf(partsOf(a)));
  const all = each.filter(Boolean).join('\n');
  const same = status && bare(status) === bare(all);
  if (same) return { text: status, places: [status, all] };
  const again = status && each.some((x) => bare(x) === bare(status));
  return { text: again || !status ? all : [status, all].filter(Boolean).join('\n'), places: [status, all] };
}
const partsOfTask = (t) => [...(isObj(t.status) ? partsOf(t.status.message) : []), ...(Array.isArray(t.artifacts) ? t.artifacts.flatMap(partsOf) : [])];

// Does one text hold the same answer twice, one after the other? Returns the answer, or null. A short text such as "1212" or
// "bye bye" may be meant so: it counts only when the scenario expects one half (`expected` lists such texts).
export function saidTwice(obs, expected = []) {
  for (const text of obs.places || [obs.text]) {
    const t = bare(text);
    const half = t.slice(0, t.length / 2);
    if (!half || half + half !== t) continue;
    if (expected.some((x) => bare(x) === half)) return half;
    // Longer, and not itself a repeated piece like "-----" or "ha ha ha ha".
    if (half.length >= 12 && (half + half).indexOf(half, 1) === half.length) return half;
  }
  return null;
}

// Words of an agent, or of a service behind it, that takes only so many messages.
const LIMITED = /\btoo many (?:\w+ ){0,2}(?:requests|messages|calls)\b|\brate.?limit/i;
const noteLimit = (ctx, state, text) => { if (['error', 'failed', 'rejected'].includes(state) && LIMITED.test(text)) ctx.limitSeen ??= ctx.safe(text, 100); };

// Turns an rpc() outcome into one observation:
// { ok: false, problem } or { ok: true, state, text, parts, task, message, shapeProblems, shapeWarnings, rpcError? }.
export function observe(ctx, r, { wrapped, what }) {
  const none = { text: '', parts: [], task: null, message: null, shapeProblems: [], shapeWarnings: [] };
  if (r.kind === 'error') noteLimit(ctx, 'error', r.error.message);
  if (r.kind === 'error') return { ok: true, ...none, state: 'error', text: `${r.error.code} ${r.error.message}`, rpcError: r.error };
  if (r.kind !== 'result') return { ok: false, ...none, problem: describeRpcFailure(ctx, r, what) };
  if (r.status !== 200) return { ok: false, ...none, problem: `${what}: HTTP ${r.status} instead of 200` };
  const p = newProblems();
  let task = null;
  let message = null;
  if (!wrapped) { task = r.result; checkTask(task, 'task', p); } else if (!isObj(r.result)) p.problems.push('the result is not an object');
  else {
    const keys = ['task', 'message'].filter((k) => k in r.result && r.result[k] !== null);
    if (keys.length !== 1) p.problems.push('the result must be {"task": ...} or {"message": ...}. Wrap it');
    else if (keys[0] === 'task') { task = r.result.task; checkTask(task, 'task', p); } else { message = r.result.message; checkMessage(message, 'message', p); }
  }
  if (p.kind && ctx.platform && ctx.platform.kindFieldProblem) p.problems.push(ctx.platform.kindFieldProblem);
  const shape = { shapeProblems: p.problems, shapeWarnings: p.warnings };
  if (p.problems.length) return { ok: true, ...none, ...shape, state: null };
  const parts = task ? partsOfTask(task) : partsOf(message);
  const { text, places } = task ? textsOfTask(task) : { text: textOf(parts), places: [textOf(parts)] };
  const state = task ? TASK_STATES[task.status.state] : 'completed';
  noteLimit(ctx, state, text);
  return { ok: true, ...shape, state, text, places, parts, task, message };
}

// ---------------------------------------------------------------- expectations

function partMatches(want, p) {
  const type = typeof p.text === 'string' ? 'text' : typeof p.raw === 'string' ? 'raw' : typeof p.url === 'string' ? 'url' : 'data';
  if (want.type === 'file' ? !['raw', 'url'].includes(type) : want.type !== type) return false;
  if (want.mediaType !== undefined) {
    const got = String(p.mediaType || '').split(';')[0].trim().toLowerCase();
    const w = want.mediaType.toLowerCase();
    if (w.endsWith('/*') ? !got.startsWith(w.slice(0, -1)) : got !== w) return false;
  }
  if (want.filename !== undefined && p.filename !== want.filename) return false;
  const text = type === 'text' ? p.text : JSON.stringify(p.data);
  return want.contains.every((c) => text.includes(c));
}
const partName = (w) => [w.type, w.mediaType, w.filename].filter(Boolean).join(' ') + (w.contains.length ? ` with ${w.contains.map((c) => `"${c}"`).join(' and ')}` : '');

// Why an observation does not meet `expect`, or null.
export function expectProblem(ctx, expect, obs) {
  if (!obs.ok) return obs.problem;
  if (obs.shapeProblems.length) return `the reply is not a valid A2A result (${firstFew(obs.shapeProblems)})`;
  const got = `; text: "${ctx.safe(obs.text, 100)}"`;
  if (!expect.states.includes(obs.state)) return `state is "${wireName(obs.state)}", expected one of ${expect.states.map(wireName).join(', ')}${obs.text ? got : ''}`;
  const test = (p) => compilePattern(p)(obs.text);
  for (const c of expect.contains) if (!obs.text.includes(c)) return `the answer does not contain "${ctx.safe(c, 60)}"${got}`;
  if (expect.containsAny.length && !expect.containsAny.some((c) => obs.text.includes(c))) return `the answer contains none of ${expect.containsAny.map((c) => `"${ctx.safe(c, 40)}"`).join(', ')}${got}`;
  for (const c of expect.notContains) if (obs.text.includes(c)) return `the answer contains "${ctx.safe(c, 60)}", which it must not${got}`;
  for (const p of expect.matches) if (!test(p)) return `the answer does not match the pattern ${ctx.safe(p, 80)}${got}`;
  for (const p of expect.notMatches) if (test(p)) return `the answer matches the pattern ${ctx.safe(p, 80)}, which it must not${got}`;
  for (const w of expect.parts) if (!obs.parts.some((p) => partMatches(w, p))) return `the answer has no part of type ${ctx.safe(partName(w), 80)}. It has: ${ctx.safe(obs.parts.map((p) => ['text', 'raw', 'url', 'data'].find((k) => k in p && (k === 'data' || p[k] !== null)) + (p.mediaType ? ` ${p.mediaType}` : '')).join(', ') || 'no part', 120)}`;
  return null;
}

// Does `expect` name a text to look for, and is it in this text?
export const says = (e) => e.contains.length + e.containsAny.length + e.matches.length > 0;
export const holds = (e, text) => says(e) && e.contains.every((c) => text.includes(c)) && (!e.containsAny.length || e.containsAny.some((c) => text.includes(c))) && e.matches.every((p) => compilePattern(p)(text));

// ---------------------------------------------------------------- calls

// message: a list of parts. metadata goes into the message and into the request, requestMetadata only into the request.
export function sendParams(message, o = {}) {
  const m = { messageId: o.messageId || randomUUID(), role: 'ROLE_USER', parts: message };
  if (o.taskId) m.taskId = o.taskId;
  if (o.contextId) m.contextId = o.contextId;
  if (o.metadata) m.metadata = o.metadata;
  const params = { message: m };
  if (o.returnImmediately) params.configuration = { returnImmediately: true };
  if (o.metadata || o.requestMetadata) params.metadata = { ...o.metadata, ...o.requestMetadata };
  return params;
}

export async function send(ctx, iface, message, o = {}) {
  const r = await rpc(ctx, iface, 'SendMessage', sendParams(message, o), o);
  return { raw: r, obs: observe(ctx, r, { wrapped: true, what: 'SendMessage' }) };
}

export async function getTask(ctx, iface, id, o = {}) {
  const r = await rpc(ctx, iface, 'GetTask', { id }, o);
  return { raw: r, obs: observe(ctx, r, { wrapped: false, what: 'GetTask' }) };
}

// Reads a task until isDone(observation). Returns { obs }, { problem } or { timedOut, obs }.
export async function pollTask(ctx, iface, id, seconds, isDone = (o) => STOP_STATES.has(o.state), { credentials } = {}) {
  const end = ctx.now() + seconds * 1000;
  let delay = ctx.limits.pollIntervalMs;
  for (;;) {
    const { obs: o } = await getTask(ctx, iface, id, { credentials });
    if (!o.ok) return { problem: o.problem };
    if (o.state === 'error') return { problem: `GetTask: JSON-RPC error ${o.rpcError.code} (${ctx.safe(o.rpcError.message, 80)}) for a task the agent just returned`, rpcError: o.rpcError };
    if (o.shapeProblems.length) return { problem: `GetTask: ${firstFew(o.shapeProblems)}` };
    if (o.task.id !== id) return { problem: 'GetTask returned a different task id' };
    if (isDone(o)) return { obs: o };
    if (ctx.now() + delay > end) return { timedOut: true, obs: o };
    await ctx.sleep(delay);
    delay = Math.min(Math.round(delay * 1.5), ctx.limits.maxPollIntervalMs);
  }
}
