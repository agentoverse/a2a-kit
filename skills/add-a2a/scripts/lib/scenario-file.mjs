// The scenario file: data that says what to send and what must come back. It is checked in full before anything is sent.

import { UsageError, EXPECT_STATE_NAMES, FINAL_STATES, KINDS } from './constants.mjs';
import { escapeUnsafe, isObj, isStr } from './text.mjs';
import { compilePattern } from './safe-regex.mjs';

const NEVER_NA = new Set(['failure', 'duplicate', 'behaviour']);
const PART_TYPES = ['text', 'data', 'file', 'raw', 'url'];
const bad = (text) => { throw new UsageError(`scenario file: ${text}`); };

function checkKeys(obj, allowed, where) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) bad(`${where} has an unknown property "${escapeUnsafe(k.slice(0, 40))}"`);
}

function textList(v, where) {
  if (!Array.isArray(v) || v.length > 20) bad(`${where} must be a list of at most 20 texts`);
  for (const t of v) if (typeof t !== 'string' || t.length === 0 || t.length > 500) bad(`${where} must hold non-empty texts of at most 500 characters`);
  return [...v];
}

const TEXT_RULES = ['contains', 'containsAny', 'notContains', 'matches', 'notMatches'];

function validateExpect(e, where) {
  if (!isObj(e)) bad(`${where}.expect must be an object`);
  checkKeys(e, ['states', ...TEXT_RULES, 'parts'], `${where}.expect`);
  if (!Array.isArray(e.states) || e.states.length === 0) bad(`${where}.expect.states must be a non-empty list`);
  for (const s of e.states) if (typeof s !== 'string' || !EXPECT_STATE_NAMES.has(s)) bad(`${where}.expect.states has an unknown state. Use the wire names: ${[...EXPECT_STATE_NAMES.keys()].join(', ')}`);
  const out = { states: [...new Set(e.states.map((s) => EXPECT_STATE_NAMES.get(s)))], parts: [] };
  for (const key of TEXT_RULES) out[key] = e[key] === undefined ? [] : textList(e[key], `${where}.expect.${key}`);
  for (const key of ['matches', 'notMatches']) {
    out[key].forEach((p, i) => { try { compilePattern(p); } catch (err) { bad(`${where}.expect.${key}[${i}] cannot be used as a pattern: ${err.message}`); } });
  }
  if (e.parts !== undefined) {
    if (!Array.isArray(e.parts) || e.parts.length === 0 || e.parts.length > 20) bad(`${where}.expect.parts must be a list of 1 to 20 entries`);
    out.parts = e.parts.map((p, i) => {
      const w = `${where}.expect.parts[${i}]`;
      if (!isObj(p)) bad(`${w} must be an object`);
      checkKeys(p, ['type', 'mediaType', 'filename', 'contains'], w);
      if (!PART_TYPES.includes(p.type)) bad(`${w}.type must be one of ${PART_TYPES.join(', ')}`);
      for (const k of ['mediaType', 'filename']) if (p[k] !== undefined && !isStr(p[k])) bad(`${w}.${k} must be a non-empty text`);
      if (p.contains !== undefined && !['text', 'data'].includes(p.type)) bad(`${w}.contains is only for text and data parts`);
      return { type: p.type, mediaType: p.mediaType, filename: p.filename, contains: p.contains === undefined ? [] : textList(p.contains, `${w}.contains`) };
    });
  }
  return out;
}

const saysSomething = (e) => e.contains.length + e.containsAny.length + e.matches.length > 0;
const rulesOf = (e) => JSON.stringify([e.contains, e.containsAny, e.matches]);

// A message is a text, or {"parts": [...]} with parts in the A2A 1.0 form. The result is always a list of parts.
// A text part may have "repeat": a number. That is not sent; it makes a long text without a long file.
const MAX_TEXT = 1024 * 1024;
function validateMessage(m, where) {
  if (typeof m === 'string') {
    if (m.trim() === '') bad(`${where} must not be an empty text`);
    return [{ text: m }];
  }
  if (!isObj(m)) bad(`${where} must be a text, or an object with "parts"`);
  checkKeys(m, ['parts'], where);
  if (!Array.isArray(m.parts) || m.parts.length === 0 || m.parts.length > 20) bad(`${where}.parts must be a list of 1 to 20 parts`);
  return m.parts.map((p, i) => {
    const w = `${where}.parts[${i}]`;
    if (!isObj(p)) bad(`${w} must be an object`);
    checkKeys(p, ['text', 'raw', 'url', 'data', 'mediaType', 'filename', 'metadata', 'repeat'], w);
    const kinds = ['text', 'raw', 'url', 'data'].filter((k) => k in p);
    if (kinds.length !== 1) bad(`${w} must have exactly one of text, raw, url, data`);
    if (kinds[0] !== 'data' && !isStr(p[kinds[0]])) bad(`${w}.${kinds[0]} must be a non-empty text`);
    if (kinds[0] === 'raw' && !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(p.raw)) bad(`${w}.raw must be the file content in base64`);
    if (kinds[0] === 'url' && !/^https?:\/\//.test(p.url)) bad(`${w}.url must start with https:// or http://`);
    for (const k of ['mediaType', 'filename']) if (p[k] !== undefined && !isStr(p[k])) bad(`${w}.${k} must be a non-empty text`);
    if (p.metadata !== undefined && !isObj(p.metadata)) bad(`${w}.metadata must be an object`);
    if (p.repeat === undefined) return p;
    if (kinds[0] !== 'text' || !Number.isInteger(p.repeat) || p.repeat < 1 || p.repeat * p.text.length > MAX_TEXT) bad(`${w}.repeat must be a whole number, next to "text". The whole text may have at most ${MAX_TEXT} characters`);
    const { repeat, ...part } = p;
    return { ...part, text: p.text.repeat(repeat) };
  });
}

// Further messages of a scenario: one step or a list. Each is sent when the agent has answered the one before.
function validateSteps(v, where, { lastNeedsExpect = false } = {}) {
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 0 || list.length > 10) bad(`${where} must be one step or a list of 1 to 10 steps`);
  return list.map((x, i) => {
    const w = Array.isArray(v) ? `${where}[${i}]` : where;
    if (!isObj(x)) bad(`${w} must be an object with a message`);
    checkKeys(x, ['message', 'expect'], w);
    const needed = lastNeedsExpect && i === list.length - 1;
    return { message: validateMessage(x.message, `${w}.message`), ...(x.expect !== undefined || needed ? { expect: validateExpect(x.expect, w) } : {}) };
  });
}

function validateTurns(s, where) {
  if (s.kind !== 'behaviour') bad(`${where}.turns is only for behaviour scenarios`);
  if (s.message !== undefined || s.expect !== undefined) bad(`${where} has turns, so message and expect belong inside each turn`);
  if (!Array.isArray(s.turns) || s.turns.length < 2 || s.turns.length > 10) bad(`${where}.turns must be a list of 2 to 10 turns`);
  const turns = s.turns.map((t, i) => {
    const w = `${where}.turns[${i}]`;
    if (!isObj(t)) bad(`${w} must be an object`);
    checkKeys(t, ['message', 'expect'], w);
    return { message: validateMessage(t.message, `${w}.message`), expect: validateExpect(t.expect, w) };
  });
  const last = turns[turns.length - 1];
  const f = s.freshContext;
  if (!isObj(f)) bad(`${where}.freshContext is required with turns. The tester sends the last message once more in a new conversation, and "expect" says what a caller without the earlier turns must see. Without it, an agent that mixes all callers together would pass`);
  checkKeys(f, ['message', 'followUp', 'expect'], `${where}.freshContext`);
  if (f.followUp !== undefined && f.message === undefined) bad(`${where}.freshContext.followUp needs a message in freshContext too. Without one the tester repeats the last request of the conversation with its answers`);
  const expect = validateExpect(f.expect, `${where}.freshContext`);
  const says = saysSomething(expect) || expect.notContains.length + expect.notMatches.length > 0;
  if (!says && expect.states.some((x) => last.expect.states.includes(x))) bad(`${where}.freshContext.expect must differ from the last turn, for example with notContains and the fact that only the conversation knows`);
  return { turns, freshContext: { ...ownRequest(f, `${where}.freshContext`), expect } };
}

// A request that may stand for itself, or leave its message out.
const ownRequest = (x, where) => (x.message === undefined ? {} : { message: validateMessage(x.message, `${where}.message`), followUp: x.followUp === undefined ? [] : validateSteps(x.followUp, `${where}.followUp`) });

// What a second caller must not see after this scenario.
function validateOtherCaller(s, where) {
  const w = `${where}.otherCaller`;
  const o = s.otherCaller;
  if (s.kind !== 'behaviour') bad(`${w} is only for behaviour scenarios`);
  if (!isObj(o)) bad(`${w} must be an object with expect`);
  checkKeys(o, ['message', 'followUp', 'expect'], w);
  if (o.message === undefined && s.turns === undefined) bad(`${w}.message is required: the question that would show what the first caller said`);
  if (o.followUp !== undefined && o.message === undefined) bad(`${w}.followUp needs a message in otherCaller too`);
  const expect = validateExpect(o.expect, w);
  if (!(expect.notContains.length + expect.notMatches.length)) bad(`${w}.expect must name, with notContains or notMatches, the fact of the first caller that the second one must not see`);
  return { ...ownRequest(o, w), expect };
}

// A scenario must not allow the very thing its kind is there to catch.
function checkKindStates(s, out, where) {
  const st = out.expect ? out.expect.states : [];
  if (s.kind === 'failure' && st.includes('completed')) bad(`${where} is a failure scenario, so expect.states must not include TASK_STATE_COMPLETED. An agent that reports success for work it could not do would pass`);
  if (s.kind === 'non-interactive' && st.includes('input-required')) bad(`${where} is a non-interactive scenario, so expect.states must not include TASK_STATE_INPUT_REQUIRED`);
  if (s.kind === 'needs-input' && (st.length !== 1 || st[0] !== 'input-required')) bad(`${where} is a needs-input scenario, so expect.states must be ["TASK_STATE_INPUT_REQUIRED"]. What comes after the answer belongs in followUp.expect`);
  if (s.kind === 'cancel' && !st.includes('canceled')) bad(`${where}.expect.states of a cancel scenario must include "TASK_STATE_CANCELED"`);
}

const probeRequest = (s, where) => ({
  message: validateMessage(s.probe.message, `${where}.probe.message`),
  followUp: s.probe.followUp === undefined ? [] : validateSteps(s.probe.followUp, `${where}.probe.followUp`),
});

function validateProbe(s, out, where, noSideEffects) {
  if (s.kind === 'duplicate' && noSideEffects) {
    if (s.probe !== undefined) bad(`${where}.probe is not used when noSideEffects is set. There is no effect to count; the tester checks that a repeated messageId gives the same task or answer`);
    return;
  }
  // Without a probe the check compares tasks and answers only, and the report says that effects were not counted.
  if (s.kind === 'duplicate' && s.probe === undefined) return;
  if (s.kind === 'duplicate') {
    if (!isObj(s.probe)) bad(`${where}.probe must be an object`);
    checkKeys(s.probe, ['message', 'followUp', 'expect', 'expectAfterNewMessageId', 'expectAfterConcurrent'], `${where}.probe`);
    const one = (key, what, why) => {
      if (s.probe[key] === undefined) bad(`${where}.probe.${key} is required. ${why}`);
      const e = validateExpect(s.probe[key], `${where}.probe${key === 'expect' ? '' : `.${key}`}`);
      if (!saysSomething(e)) bad(`${where}.probe.${key}.contains must name the text that shows ${what}`);
      return e;
    };
    out.probe = {
      ...probeRequest(s, where),
      expect: one('expect', 'how many effects happened', 'It shows one effect after the repeat'),
      expectAfterNewMessageId: one('expectAfterNewMessageId', 'two effects', 'The same text with a new messageId must have its own effect, and the probe must show it'),
      expectAfterConcurrent: one('expectAfterConcurrent', 'three effects', 'The tester sends the same message with the same messageId at the same time and the probe must show exactly one more effect (after the two effects above, a third)'),
    };
    const { expect, expectAfterNewMessageId, expectAfterConcurrent } = out.probe;
    if (new Set([expect, expectAfterNewMessageId, expectAfterConcurrent].map(rulesOf)).size !== 3) bad(`${where}.probe must expect a different text after one, two and three effects. With equal texts the check cannot see a second effect`);
    return;
  }
  if (s.kind === 'cancel' && s.probe !== undefined) {
    if (!isObj(s.probe)) bad(`${where}.probe must be an object`);
    checkKeys(s.probe, ['message', 'followUp', 'expect'], `${where}.probe`);
    const pe = validateExpect(s.probe.expect, `${where}.probe`);
    if (!saysSomething(pe)) bad(`${where}.probe.expect.contains must name the text that shows the cancelled work left no effect`);
    out.probe = { ...probeRequest(s, where), expect: pe };
    return;
  }
  if (s.probe !== undefined) bad(`${where}.probe is only for duplicate and cancel scenarios`);
}

// cancelRequired: the profile's users can cancel a task that waits for input, so such an agent needs a cancel scenario.
export function parseScenarioFile(text, { cancelRequired = false } = {}) {
  let doc;
  try { doc = JSON.parse(text.replace(/^\ufeff/, '')); } catch { bad('it is not valid JSON'); }
  if (!isObj(doc)) bad('the top level must be an object');
  checkKeys(doc, ['schemaVersion', 'greeting', 'notApplicable', 'noSideEffects', 'scenarios'], 'the top level');
  if (doc.schemaVersion !== 1) bad('schemaVersion must be 1');
  const greeting = doc.greeting === undefined ? null : validateMessage(doc.greeting, 'greeting');
  // noSideEffects: the author states, with evidence from facts.md, that the agent changes nothing outside
  // itself. Then the duplicate check cannot count effects, and it is a recommendation.
  let noSideEffects = null;
  if (doc.noSideEffects !== undefined) {
    if (typeof doc.noSideEffects !== 'string' || doc.noSideEffects.trim().length < 10 || doc.noSideEffects.length > 500) bad('noSideEffects needs a written reason of 10 to 500 characters, taken from the facts of the original agent');
    noSideEffects = doc.noSideEffects.trim();
  }
  const notApplicable = {};
  if (doc.notApplicable !== undefined) {
    if (!isObj(doc.notApplicable)) bad('notApplicable must be an object');
    for (const [k, reason] of Object.entries(doc.notApplicable)) {
      if (!KINDS.includes(k)) bad(`notApplicable names an unknown kind "${escapeUnsafe(k.slice(0, 40))}". The kinds that can stand there are ${KINDS.filter((x) => !NEVER_NA.has(x)).join(', ')}`);
      if (NEVER_NA.has(k)) bad(`the kind "${k}" can never be marked not applicable${k === 'duplicate' ? '. If the agent changes nothing outside itself, say so in noSideEffects; the check is then optional' : ''}`);
      if (typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 500) bad(`notApplicable.${k} needs a written reason of 10 to 500 characters`);
      notApplicable[k] = reason.trim();
    }
  }
  if (!Array.isArray(doc.scenarios) || doc.scenarios.length === 0 || doc.scenarios.length > 50) bad('scenarios must be a list of 1 to 50 entries');
  const ids = new Set();
  const scenarios = doc.scenarios.map((s, i) => {
    const where = `scenarios[${i}]`;
    if (!isObj(s)) bad(`${where} must be an object`);
    checkKeys(s, ['id', 'kind', 'message', 'metadata', 'sideEffects', 'testAccount', 'expect', 'followUp', 'probe', 'settleSeconds', 'cancelAt', 'cancelAfterSeconds', 'note', 'turns', 'freshContext', 'otherCaller', 'before'], where);
    if (typeof s.id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(s.id)) bad(`${where}.id must be 1 to 64 letters, digits, dot, dash or underscore`);
    if (ids.has(s.id)) bad(`the id "${s.id}" is used twice`);
    ids.add(s.id);
    if (!KINDS.includes(s.kind)) bad(`${where}.kind must be one of ${KINDS.join(', ')}`);
    if (notApplicable[s.kind]) bad(`the kind "${s.kind}" is marked not applicable and also has a scenario`);
    if (typeof s.sideEffects !== 'boolean') bad(`${where}.sideEffects must be true or false`);
    if (noSideEffects && s.sideEffects) bad(`noSideEffects says the agent has no side effects, but ${where}.sideEffects is true`);
    if (s.testAccount !== undefined && !isStr(s.testAccount)) bad(`${where}.testAccount must be a non-empty text`);
    if (s.metadata !== undefined && !isObj(s.metadata)) bad(`${where}.metadata must be an object`);
    if (s.note !== undefined && (typeof s.note !== 'string' || s.note.length > 500)) bad(`${where}.note must be a text of at most 500 characters`);
    const out = { id: s.id, kind: s.kind, sideEffects: s.sideEffects, testAccount: s.testAccount, metadata: s.metadata };
    if (s.turns !== undefined) Object.assign(out, validateTurns(s, where));
    else {
      if (s.freshContext !== undefined) bad(`${where}.freshContext is only used with turns`);
      out.message = validateMessage(s.message, `${where}.message`);
      out.expect = validateExpect(s.expect, where);
    }
    if (s.otherCaller !== undefined) out.otherCaller = validateOtherCaller(s, where);
    checkKindStates(s, out, where);
    if (s.before !== undefined) {
      if (!['needs-input', 'non-interactive'].includes(s.kind)) bad(`${where}.before is only for needs-input and non-interactive scenarios. ${s.kind === 'behaviour' ? 'Use turns' : 'Put the first message into message, and the later ones into followUp'}`);
      out.before = validateSteps(s.before, `${where}.before`);
    }
    out.followUp = [];
    if (s.kind === 'needs-input') {
      if (s.followUp === undefined) bad(`${where}.followUp is required for a needs-input scenario`);
      out.followUp = validateSteps(s.followUp, `${where}.followUp`, { lastNeedsExpect: true });
      if (!out.followUp.at(-1).expect.states.some((x) => FINAL_STATES.has(x) || x === 'input-required' || x === 'error')) bad(`${where}.followUp.expect.states must name how the task ends`);
    } else if (s.followUp !== undefined) {
      if (s.turns !== undefined) bad(`${where} has turns, so further messages belong there, not in followUp`);
      if (s.kind === 'non-interactive') bad(`${where}.followUp is not for non-interactive scenarios: nobody is there to answer`);
      out.followUp = validateSteps(s.followUp, `${where}.followUp`);
    }
    validateProbe(s, out, where, noSideEffects);
    if (s.settleSeconds !== undefined) {
      if (s.kind !== 'cancel') bad(`${where}.settleSeconds is only for cancel scenarios`);
      if (typeof s.settleSeconds !== 'number' || !(s.settleSeconds >= 1 && s.settleSeconds <= 120)) bad(`${where}.settleSeconds must be a number from 1 to 120`);
      out.settleSeconds = s.settleSeconds;
    }
    if (s.cancelAt !== undefined || s.cancelAfterSeconds !== undefined) {
      if (s.kind !== 'cancel') bad(`${where}.cancelAt and cancelAfterSeconds are only for cancel scenarios`);
      if (s.cancelAt !== undefined && !['TASK_STATE_WORKING', 'TASK_STATE_INPUT_REQUIRED'].includes(s.cancelAt)) bad(`${where}.cancelAt must be "TASK_STATE_WORKING" or "TASK_STATE_INPUT_REQUIRED"`);
      if (s.cancelAfterSeconds !== undefined && !(typeof s.cancelAfterSeconds === 'number' && s.cancelAfterSeconds >= 0 && s.cancelAfterSeconds <= 600)) bad(`${where}.cancelAfterSeconds must be a number from 0 to 600`);
      out.cancelAfterSeconds = s.cancelAfterSeconds;
    }
    if (s.kind === 'cancel') {
      // A needs-input scenario with the same message shows that this message makes the agent ask.
      const asks = doc.scenarios.some((x) => isObj(x) && x.kind === 'needs-input' && x.before === undefined && JSON.stringify(x.message) === JSON.stringify(s.message)) && !out.followUp.length;
      out.cancelAt = s.cancelAt ? EXPECT_STATE_NAMES.get(s.cancelAt) : asks ? 'input-required' : 'working';
    }
    return out;
  });
  const kinds = new Set(scenarios.map((s) => s.kind));
  if (cancelRequired && notApplicable.cancel && kinds.has('needs-input')) bad('cancel is marked not applicable, but a needs-input scenario shows that a task can wait for input, and such a task can be cancelled. Write a cancel scenario that cancels it (its message is the one that asks for input)');
  const least = noSideEffects ? 2 : 3;
  if (kinds.size < least) bad(`it must hold scenarios of at least ${least} different kinds`);
  return { scenarios, notApplicable, greeting, noSideEffects };
}

// {run} in any text of the scenario file becomes a fresh token for each run, so a second run against the same agent
// does not meet the notes of the first. {scenario} becomes a fresh token for each scenario of each run, so a probe does
// not count what another scenario did.
export function applyRunToken(value, token, scenarioToken = token) {
  if (typeof value === 'string') return value.split('{run}').join(token).split('{scenario}').join(scenarioToken);
  if (Array.isArray(value)) return value.map((v) => applyRunToken(v, token, scenarioToken));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, applyRunToken(v, token, scenarioToken)]));
  return value;
}

// The whole parsed file. newToken() returns another token each time.
export function applyTokens(file, token, newToken) {
  const { scenarios, ...rest } = file;
  return { ...applyRunToken(rest, token), scenarios: scenarios.map((s) => { const own = newToken(); return { ...applyRunToken(s, token, own), token: own }; }) };
}
