// What a caller may send that the agent did not expect: nothing at all, a file, or an example from the card.

import { randomBytes } from 'node:crypto';
import { FINAL_STATES, STOP_STATES, wireName } from './constants.mjs';
import { isObj, isStr, leakIn } from './text.mjs';
import { describeRpcFailure, getTask, holds, pollTask, rpc, send } from './a2a.mjs';
import { limitRule } from './checks-basic.mjs';
import { fail, notApplicable, notRun, pass } from './results.mjs';

const INTERNAL = -32603;
const APPROVAL = /^\s*(?:y|yes|ok|okay|approved?|accept|allow|confirm(?:ed)?|proceed|go on|go ahead|do it|run it|run)\b/i;

export function buildInputImpls(S) {
  const ctx = S.ctx;
  const impls = {};
  const check = (id, fn) => { impls[id] = async () => S.gate() || fn(); };

  // Why the answer to an empty message is a breakdown and not an answer, or null. Which clean answer it is, is up to the agent.
  const breakdown = ({ raw, obs }, what) => {
    if (raw.kind === 'error' && raw.error.code === INTERNAL) return `${what} was answered with ${INTERNAL} (${ctx.safe(raw.error.message, 80)}). That says the agent broke, but the message was the problem`;
    const leak = raw.kind !== 'result' || ['failed', 'rejected'].includes(obs.state) ? leakIn(raw.kind === 'result' ? obs.text : raw.text) : null;
    if (leak) return `the answer to ${what} shows ${leak}`;
    if (raw.kind === 'invalid' && raw.status >= 400 && raw.status < 500) return null;
    if (raw.kind === 'result' || raw.kind === 'error') return null;
    return describeRpcFailure(ctx, raw, what);
  };

  check('kit.empty-text', async () => {
    // Once as a plain send, once with returnImmediately: some agents break only on the first way.
    const plain = await send(ctx, S.iface, [{ text: '' }]);
    const warnings = [];
    if (plain.raw.kind === 'transport' && plain.raw.error === 'timeout') warnings.push(`a message with an empty text got no answer within ${ctx.reqMs / 1000} seconds. Refuse it at once, or answer with a short help text`);
    else {
      const p = breakdown(plain, 'a message with an empty text');
      if (p) return fail(p);
    }
    const blank = await send(ctx, S.iface, [{ text: ' \n ' }], { returnImmediately: true, timeoutMs: S.limits().submitSeconds * 1000, limitText: S.limits().submitText });
    const p = breakdown(blank, 'a message with only spaces');
    if (p) return fail(p, limitRule(S, { late: blank.raw.error === 'timeout' }));
    // Nobody waits for this answer, so do not let the agent work on it.
    if (blank.obs.task && !STOP_STATES.has(blank.obs.state)) await rpc(ctx, S.iface, 'CancelTask', { id: blank.obs.task.id });
    return pass('a message without text got a clean answer', { warnings });
  });

  check('kit.blank-answer', async () => {
    const all = S.scenarios.filter((s) => s.kind === 'needs-input');
    if (!all.length) return notApplicable('it needs a needs-input scenario');
    const sc = all.find((s) => !S.scenarioGate(s));
    if (!sc) return notRun(`${all[0].id}: ${S.scenarioGate(all[0])}`);
    const first = await S.raise(sc);
    if (!first.obs.task || first.obs.state !== 'input-required') return notApplicable('the agent did not ask when the message was sent again', { note: `${sc.id}: sent once more, the message did not make the agent ask. So an empty answer to its question was not tested` });
    const { id, contextId } = first.obs.task;
    // Spaces, not an empty text: some SDKs refuse that on their own, and the agent would never see it.
    const r = await send(ctx, S.iface, [{ text: '  ' }], { taskId: id, contextId, timeoutMs: S.limits().totalSeconds * 1000, limitText: S.limits().totalText });
    const broken = breakdown(r, 'an empty answer to its question');
    if (broken) return fail(broken, limitRule(S, { late: r.raw.error === 'timeout' }));
    // The question itself says whether it is still open, whatever the answer looked like.
    const p = await pollTask(ctx, S.iface, id, S.limits().totalSeconds);
    const now = p.obs || (r.obs.task && r.obs.task.id === id ? r.obs : null);
    if (!now) return fail(`after an empty answer the task that asked can no longer be read (${p.problem})`);
    if (['failed', 'rejected', 'canceled'].includes(now.state)) {
      const what = `an empty answer to its question ended the task as "${wireName(now.state)}"`;
      if (!now.text.trim()) return fail(`${what}, with no word about the reason. The caller can no longer answer`);
      return pass(what, { warning: `${sc.id}: ${what} ("${ctx.safe(now.text, 80)}"). A2A allows this, but the question is lost and the caller must begin again. Better ask again in the same task` });
    }
    if (!FINAL_STATES.has(now.state)) await rpc(ctx, S.iface, 'CancelTask', { id });
    // Did the empty text do what the "yes" of the scenario does?
    const [step] = sc.followUp;
    const yes = sc.followUp.length === 1 && step.message.some((x) => typeof x.text === 'string' && APPROVAL.test(x.text));
    if (yes && step.expect.states.includes(now.state) && holds(step.expect, now.text)) return fail(`${sc.id}: an empty answer had the same effect as the approval in the scenario: "${ctx.safe(now.text, 80)}". An empty text must never count as a yes`);
    if (now.state === 'input-required' || now.state === 'auth-required') return pass('after an empty answer the question is still open');
    return pass('an empty answer was taken as an answer', { warning: `${sc.id}: the agent took an empty text as the answer to its question and went on. That is fine when an empty line has a meaning there. It must never count as a yes to an action` });
  });

  // ---------------------------------------------------------------- a part the card does not declare

  check('kit.unsupported-part', async () => {
    const modes = [S.card.defaultInputModes, ...(Array.isArray(S.card.skills) ? S.card.skills.map((s) => s.inputModes) : [])]
      .flatMap((m) => (Array.isArray(m) ? m : [])).filter(isStr).map((m) => m.split(';')[0].trim().toLowerCase());
    const name = `kit-${randomBytes(3).toString('hex')}`;
    const PARTS = [
      ['application/pdf', 'file', { raw: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64'), mediaType: 'application/pdf', filename: `${name}.pdf` }],
      ['image/png', 'file', { raw: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', mediaType: 'image/png', filename: `${name}.png` }],
      ['application/json', 'data', { data: { name }, mediaType: 'application/json' }],
    ];
    const declared = (type, kind) => modes.some((m) => m === type || m === '*' || m === '*/*' || m === `${type.split('/')[0]}/*` || m === type.split('/')[0] || m === kind);
    const found = PARTS.find(([type, kind]) => !declared(type, kind));
    if (!found) return notApplicable('the card accepts files, images and data');
    const [type, , part] = found;
    const { raw, obs } = await S.converse([...S.greeting, part]);
    const what = `a message with a text and a part of type ${type}, which the card does not declare,`;
    if (raw.kind === 'error') {
      return pass(`the agent refused ${what} with ${raw.error.code}`, raw.error.code === INTERNAL ? { warning: `the refusal of a part of type ${type} was ${INTERNAL} (internal error). A2A has an error for this: -32005 (content type not supported)` } : {});
    }
    if (raw.kind === 'invalid' && raw.status >= 400 && raw.status < 500) return pass(`the agent refused ${what} with HTTP ${raw.status}`);
    if (!obs.ok) return fail(obs.problem);
    if (obs.state !== 'completed') return pass(`${what} ended "${wireName(obs.state)}"`);
    // Whether the part was used cannot be proven from outside. A word about it that the plain greeting did not get is
    // enough to pass. Otherwise it is a warning and no failure: the agent may say it in words the tester does not know.
    const before = S.final ? S.final.text.toLowerCase() : '';
    const after = obs.text.toLowerCase();
    const word = [name, ...WORDS].map((w) => new RegExp(`\\b${w}`)).find((w) => w.test(after) && !w.test(before));
    if (word) return pass(`the answer to ${what} speaks about it`);
    return fail(`${what} was answered as if the part were not there ("${ctx.safe(obs.text, 80)}"). The caller believes that it was read. The tester looks for a word about the part and can miss one, so read the answer yourself`);
  });

  // ---------------------------------------------------------------- the examples of the card

  // Letter case, spaces, quotes and the marks of a sentence do not matter. Other signs do: "C++" is not "C#".
  const plain = (t) => t.normalize('NFKC').toLowerCase().replace(/[.,;:!?…"'`´‘’“”„«»()¿¡。，！？、：；]+/gu, ' ').replace(/\s+/g, ' ').trim();
  // Without the tokens of this run: "Add a note test" is used by "Add a note test-{scenario}".
  const bare = (t) => plain(S.tokens.reduce((x, token) => x.split(token).join(' '), t)).replace(/(?:^| )[-_#/]+(?= |$)|[-_#/]+$/g, '').trim() || t.trim();
  const PLACEHOLDER = /(?:^|[\s:="'(])(?:<[a-z][\w -]{0,40}>|\{\{?[a-z][\w -]{0,40}\}\}?|\[(?:your|the|name|insert)\b[\w -]{0,40}\])/i;
  // JSON with its keys in one order, so that two values can be compared.
  const canon = (v) => (Array.isArray(v) ? `[${v.map(canon)}]` : isObj(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)}}` : JSON.stringify(v));
  const sameJson = (text, data) => { try { return canon(JSON.parse(text)) === canon(data); } catch { return false; } };
  impls['kit.card-examples'] = async () => {
    const examples = S.card.skills.flatMap((s) => (Array.isArray(s.examples) ? s.examples : []).filter(isStr).map((text) => ({ skill: s.id, text })));
    if (!examples.length) return notApplicable('the skills of the card have no examples');
    if (!S.scenarioFileGiven) return notRun('no --scenarios file was given');
    // Every message of the file as a caller would send it, and whether its scenario expects that it works.
    const sent = [];
    const add = (id, message, expect, { works = true } = {}) => {
      const texts = message.map((p) => p.text).filter(isStr);
      sent.push({ id, texts: [...texts, ...(texts.length > 1 ? [texts.join(' ')] : [])].map(bare), data: message.map((p) => p.data).filter((d) => d !== undefined),
        works: works && (!expect || expect.states.some((x) => ['completed', 'input-required'].includes(x))), completes: !!expect && expect.states.every((x) => x === 'completed') });
    };
    if (S.customGreeting) add('greeting', S.greeting);
    for (const s of S.scenarios) {
      const works = !['failure', 'cancel'].includes(s.kind);
      if (s.message) add(s.id, s.message, s.expect, { works });
      for (const x of [...(s.turns || []), ...(s.before || []), ...s.followUp]) add(s.id, x.message, x.expect, { works });
      if (s.probe) add(s.id, s.probe.message, s.probe.expect);
      if (s.freshContext && s.freshContext.message) add(s.id, s.freshContext.message, s.freshContext.expect);
    }
    // Why nothing shows that an example works, or null.
    const why = (e) => {
      const text = bare(e.text);
      const exact = sent.filter((m) => m.texts.includes(text) || m.data.some((d) => sameJson(e.text, d)));
      if (PLACEHOLDER.test(e.text) && !exact.some((m) => m.works && m.completes)) return 'it has a placeholder, and callers send an example as it is. Put a real value there';
      if (exact.some((m) => m.works)) return null;
      if (exact.length) return `only ${exact[0].id} sends it, and that scenario expects a failure or cancels it`;
      const part = sent.find((m) => m.texts.some((t) => ` ${t} `.includes(` ${text} `)));
      return part ? `${part.id} sends it only with more text around it` : 'no scenario sends it';
    };
    const open = examples.map((e) => ({ ...e, why: why(e) })).filter((e) => e.why);
    if (!open.length) return pass(`${examples.length === 1 ? 'the example' : `all ${examples.length} examples`} of the card ${examples.length === 1 ? 'is' : 'are'} used by a scenario`);
    const names = open.slice(0, 3).map((e) => `"${ctx.safe(e.text, 60)}" (skill ${ctx.safe(e.skill, 40)}): ${e.why}`).join('; ');
    return fail(`${open.length} of ${examples.length} examples in the card ${open.length === 1 ? 'is' : 'are'} not shown to work. ${names}${open.length > 3 ? `; and ${open.length - 3} more` : ''}. The tester does not send examples on its own, because they may change something`);
  };

  return impls;
}

const WORDS = ['file', 'attach', 'document', 'pdf', 'image', 'picture', 'json', 'media', 'content type', 'content-type', 'unsupported', 'not support', 'only text', 'text only', 'plain text', 'binary', 'upload', 'ignored', 'cannot read', 'can\'t read'];
