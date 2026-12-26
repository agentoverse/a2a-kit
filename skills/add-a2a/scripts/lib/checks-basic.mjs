// The card, and the first message.

import { STOP_STATES, wireName } from './constants.mjs';
import { firstFew, isObj, isStr, toText } from './text.mjs';
import { describeHttpError, getFollow } from './http.mjs';
import { describeRpcFailure } from './a2a.mjs';
import { schemeOk } from './options.mjs';
import { authHelp, authOf, isJsonRpc, majorMinor, rawNumbers, schemeFormProblems, schemeKind, schemesOf, withoutNulls } from './card.mjs';
import { fail, notApplicable, notRun, pass } from './results.mjs';

const REFUSED = new Set([401, 403]);

export function connectedText(ctx, what) {
  return `connected to ${ctx.safe(ctx.connect.to.origin, 80)} for ${what}`;
}

export function buildBasicImpls(S, profileDoc) {
  const ctx = S.ctx;
  const impls = {};
  const cardPath = profileDoc.a2a.cardPath;
  const versions = profileDoc.a2a.supportedVersions;

  // ---------------------------------------------------------------- card

  // Where the card may be. Agentoverse reads the host root only. Otherwise: the address the author gave, or the path
  // of --url first (several agents may share a host, and the root may then hold another agent's card), then the root.
  const cardPlaces = () => {
    const root = S.base.origin + cardPath;
    if (S.platform) return [root];
    if (S.base.cardUrl) return [S.base.cardUrl];
    const dir = S.base.path.replace(/\/+$/, '');
    return dir ? [`${S.base.origin}${dir}${cardPath}`, root] : [root];
  };
  const readCard = async (url) => {
    const lim = S.platform ? { s: ctx.limits.platformCardTimeoutSeconds, bytes: ctx.limits.platformReplyBytes } : { s: ctx.reqMs / 1000, bytes: ctx.limits.maxCardBytes };
    const r = await getFollow(ctx, url, { timeoutMs: Math.min(lim.s * 1000, ctx.reqMs), maxBytes: lim.bytes });
    const at = new URL(url).pathname;
    if (r.error) return { problem: describeHttpError(ctx, r, 'card') };
    if (r.status !== 200) return { problem: `card: HTTP ${r.status} instead of 200 at ${ctx.safe(at, 100)}${REFUSED.has(r.status) ? '. The tester reads the card without a credential, as a caller does who does not know yet which one is needed' : ''}` };
    try { return { card: JSON.parse(r.text), text: r.text, at }; } catch { return { problem: `card: the body at ${ctx.safe(at, 100)} is not JSON` }; }
  };
  impls['card.fetch'] = async () => {
    const problems = [];
    for (const url of cardPlaces()) {
      const r = await readCard(url);
      if (r.problem) { problems.push(r.problem); continue; }
      S.cardUrl = url;
      const { card, names } = withoutNulls(r.card);
      S.card = card;
      S.rawCard = rawNumbers(r.text);
      ctx.authHelp = authHelp(card, ctx);
      const extra = {};
      if (names.length) extra.warning = `the card has null in ${ctx.safe(names.slice(0, 5).join(', '), 160)}. A2A 1.0 reads null as "not set"; leave the field out, because not every client does`;
      if (r.at !== cardPath) extra.note = `The card is at ${ctx.safe(url, 200)}, not at ${cardPath} on the host root, where callers look first. Give callers the full card address`;
      return pass(`read ${ctx.safe(r.at, 100)}`, extra);
    }
    return fail(`${problems.join('; ')}${S.platform || S.base.cardUrl ? '' : '. If the card is somewhere else, name it with --card-url'}`);
  };

  impls['card.parse'] = async () => {
    const c = S.card;
    if (!isObj(c)) return fail('the card is not a JSON object');
    if (!('supportedInterfaces' in c) && typeof c.url === 'string') return fail('the card has the old 0.3 shape (a top-level "url"). A 1.0 card lists "supportedInterfaces"');
    const bad = [];
    for (const k of ['supportedInterfaces', 'skills', 'defaultInputModes', 'defaultOutputModes', 'securityRequirements']) if (k in c && !Array.isArray(c[k])) bad.push(`${k} must be a list`);
    for (const k of ['capabilities', 'securitySchemes']) if (k in c && !isObj(c[k])) bad.push(`${k} must be an object`);
    if (!('capabilities' in c)) bad.push('capabilities is missing (it is required, an empty object is fine)');
    if (isObj(c.capabilities) && 'extensions' in c.capabilities && !Array.isArray(c.capabilities.extensions)) bad.push('capabilities.extensions must be a list');
    if (!('supportedInterfaces' in c)) bad.push('supportedInterfaces is missing');
    else if (Array.isArray(c.supportedInterfaces) && c.supportedInterfaces.some((i) => !isObj(i))) bad.push('supportedInterfaces must hold objects');
    if (Array.isArray(c.skills) && c.skills.some((s) => !isObj(s))) bad.push('skills must hold objects');
    if (bad.length) return fail(firstFew(bad), { rule: 'spec' });
    const warnings = [];
    const needed = (c.capabilities.extensions || []).filter((e) => isObj(e) && e.required === true && !ctx.extensions.includes(e.uri)).map((e) => ctx.safe(e.uri, 100));
    if (needed.length) warnings.push(`the card marks the extension ${needed.join(', ')} as required. The agent must then refuse every caller that does not declare it (error -32008), and most callers do not. Set "required": false if callers can do without it, or run the tester with --extension ${needed[0]}`);
    if (Array.isArray(c.security)) warnings.push('the card has a "security" list, which is the 0.3 name. A2A 1.0 callers read "securityRequirements"');
    return pass('the card parses', { warnings });
  };

  impls['card.identity'] = async () => {
    const missing = ['name', 'description', 'version'].filter((k) => !isStr(S.card[k]));
    return missing.length ? fail(`missing or empty: ${missing.join(', ')}`) : pass('name, description and version are set');
  };

  impls['card.interface'] = async () => {
    const list = S.card.supportedInterfaces;
    if (list.length === 0) return fail('supportedInterfaces is empty');
    if (!S.platform && !list.some(isJsonRpc)) {
      return notRun(`the card offers only ${ctx.safe([...new Set(list.map((i) => toText(i.protocolBinding) || 'an unnamed binding'))].join(', '), 100)}. That is valid A2A, but this tester speaks only JSON-RPC, so it cannot check this agent`);
    }
    let firstReason = null;
    for (const i of list) {
      let reason = null;
      let u = null;
      if (!isJsonRpc(i)) reason = `protocolBinding is "${ctx.safe(i.protocolBinding, 30)}", not JSONRPC`;
      else if (!versions.includes(majorMinor(i.protocolVersion))) reason = `protocolVersion "${ctx.safe(i.protocolVersion, 20)}" is not a version such as ${versions.join(', ')} (1.0.3 counts as 1.0)`;
      else {
        try { u = new URL(i.url); } catch { reason = 'url is not an absolute URL'; }
        if (u && !schemeOk(u, ctx.insecure)) reason = `url must use https${S.platform || u.protocol !== 'http:' ? '' : ` (for a private test address, run with --allow-insecure-http ${ctx.safe(u.origin, 80)})`}`;
        else if (u && (u.username || u.password)) reason = 'url must not hold a user name or password';
      }
      if (!reason) {
        S.iface = { url: u.href, origin: u.origin, tenant: isStr(i.tenant) ? i.tenant : undefined };
        const via = ctx.connect && u.origin === ctx.connect.from ? ` (${connectedText(ctx, `the card's ${ctx.safe(u.href, 120)}`)})` : '';
        const patch = !S.platform && majorMinor(i.protocolVersion) !== i.protocolVersion ? { warning: `protocolVersion is "${ctx.safe(i.protocolVersion, 20)}". A card should name only Major.Minor, here "${majorMinor(i.protocolVersion)}"` } : {};
        return pass(`using the JSONRPC interface at ${ctx.safe(u.origin, 80)}${via}`, patch);
      }
      if (!firstReason || isJsonRpc(i)) firstReason = reason;
    }
    return fail(`no usable interface: ${firstReason}`);
  };

  impls['card.skills'] = async () => {
    const s = S.card.skills;
    if (!Array.isArray(s) || s.length === 0) return fail('the card lists no skills');
    const bad = s.findIndex((x) => !isStr(x.id) || !isStr(x.name) || !isStr(x.description));
    if (bad >= 0) return fail(`skill number ${bad + 1} needs a non-empty id, name and description`);
    const noTags = s.findIndex((x) => !Array.isArray(x.tags) || x.tags.length === 0 || x.tags.some((t) => !isStr(t)));
    return noTags >= 0
      ? fail(`skill number ${noTags + 1} needs "tags", a list with at least one keyword. The A2A 1.0 specification requires this`, { rule: 'spec', hint: 'Give every skill a "tags" list with at least one keyword, for example "tags": ["notes"].' })
      : pass(`${s.length} skill(s) listed`);
  };

  impls['card.modes'] = async () => {
    const missing = ['defaultInputModes', 'defaultOutputModes'].filter((k) => !Array.isArray(S.card[k]) || S.card[k].length === 0);
    return missing.length ? fail(`missing or empty: ${missing.join(', ')}`) : pass('input and output modes are declared');
  };

  // Every scheme a requirement names is declared.
  const securityReferences = () => {
    const declared = schemesOf(S.card);
    const lists = [['the card', S.card.securityRequirements], ...(Array.isArray(S.card.skills) ? S.card.skills.map((sk, i) => [`skill number ${i + 1}`, sk.securityRequirements]) : [])];
    let any = false;
    for (const [where, reqs] of lists) {
      if (!Array.isArray(reqs)) continue;
      for (const r of reqs) {
        any = true;
        if (!isObj(r) || !isObj(r.schemes)) return fail(`a security requirement of ${where} has no "schemes" object`);
        for (const name of Object.keys(r.schemes)) if (!Object.prototype.hasOwnProperty.call(declared, name)) return fail(`a requirement of ${where} names "${ctx.safe(name, 40)}", which is not declared in securitySchemes`);
      }
    }
    const n = Object.keys(declared).length;
    if (!any) return pass(n ? `${n} scheme(s) declared, no requirement names one` : 'no security scheme and no requirement');
    return pass('every named scheme is declared');
  };
  impls['card.security'] = async () => {
    const bad = schemeFormProblems(S.card, ctx);
    for (const [name, s] of Object.entries(schemesOf(S.card))) {
      const k = schemeKind(s);
      const n = `the scheme "${ctx.safe(name, 40)}"`;
      if (k.type === 'unknown') bad.push(`${n} is not in the A2A 1.0 JSON form`);
      else if (k.type === 'apiKey' && !k.location) bad.push(`${n} needs a location (header, query or cookie) and a name`);
      else if (k.type === 'http' && !k.word) bad.push(`${n} names no scheme word, such as "Bearer"`);
    }
    if (bad.length) return fail(`${bad[0]}${bad.length > 1 ? ` (and ${bad.length - 1} more)` : ''}`);
    const r = securityReferences();
    if (r.state === 'pass' && authOf(S.card).declared && !(Array.isArray(S.card.securityRequirements) && S.card.securityRequirements.length)) {
      r.warning = 'the card declares security schemes but no "securityRequirements", so it does not say that a caller needs one of them. Add securityRequirements if the agent refuses calls without a credential';
    }
    return r;
  };

  // ---------------------------------------------------------------- the first message

  const helloLimits = () => (S.platform ? {
    totalSeconds: ctx.limits.pollDeadlineSeconds, submitSeconds: ctx.limits.sendTimeoutSeconds,
    submitText: `${S.platform.name} allows its test message no more; no option changes this`, totalText: `${S.platform.name} waits no longer for its test message; no option changes this`,
  } : S.limits());

  impls['call.version'] = async () => {
    const gate = S.gate();
    if (gate) return gate;
    const from = ctx.now();
    // The platform sends its test message as a run in which nobody can answer.
    S.hello = await S.converse(S.greeting, { limits: helloLimits(), ...(S.platform ? { requestMetadata: { [S.platform.nonInteractiveKey]: true }, maxBytes: ctx.limits.platformReplyBytes, sizeText: `${S.platform.name} reads no more of the answer to its test message` } : {}) });
    S.helloMs = ctx.now() - from;
    const r = S.hello.raw;
    return r.kind === 'error' && r.error.code === -32009 ? fail('the agent answered the card\'s own version (1.0) with -32009 (version not supported)') : pass('the version was not rejected');
  };

  impls['call.send'] = async () => {
    const r = S.hello.raw;
    if (r.kind === 'result' && r.status === 200) {
      const wrong = r.contentType && !/^application\/([\w.-]+\+)?json\b/i.test(r.contentType);
      return pass('SendMessage answered with a result', { warnings: [
        ...(wrong ? [`the answer has the Content-Type "${ctx.safe(r.contentType, 60)}". JSON-RPC replies are "application/json" (section 9.1), and some clients refuse others`] : []),
        ...(!r.contentType ? ['the answer has no Content-Type. JSON-RPC replies are "application/json" (section 9.1)'] : []),
      ] });
    }
    if (REFUSED.has(r.status)) S.blocked = `the agent refused the first message with HTTP ${r.status}, so nothing else can be tested. See call.send`;
    else if (r.kind === 'error' && r.error.code === -32008) S.blocked = 'the agent refused the first message because of a required extension, so nothing else can be tested. See call.send';
    else if (r.kind === 'transport') S.blocked = 'the agent gave no usable answer to the first message, so nothing else can be tested. See call.send';
    if (r.kind === 'result') return fail(`SendMessage: HTTP ${r.status} instead of 200`);
    const auth = authOf(S.card);
    const help = r.kind === 'error' && !REFUSED.has(r.status) && auth.required && ctx.credentials.length === 0 ? `. The card requires a credential and the tester was given none. ${ctx.authHelp}` : '';
    return fail(describeRpcFailure(ctx, r, 'SendMessage') + help, limitRule(S, S.hello.obs));
  };

  impls['call.shape'] = async () => {
    const { raw, obs: o } = S.hello;
    if (o.shapeProblems.length) {
      const own = S.platform && o.shapeProblems.length === 1 && o.shapeProblems[0] === S.platform.kindFieldProblem;
      return fail(firstFew(o.shapeProblems), { rule: own ? 'platform' : 'spec' });
    }
    return pass(raw.result.task ? 'a valid task' : 'a valid message', { warnings: o.shapeWarnings.slice(0, 3) });
  };

  impls['call.task'] = async () => {
    const { raw, obs, submitMs, held } = S.hello;
    const task = raw.result.task;
    if (!obs.ok) return fail(obs.problem, limitRule(S, obs));
    S.final = obs;
    const slow = held && task ? { warning: `the agent held a call with returnImmediately for ${(submitMs / 1000).toFixed(1)} seconds before it returned the task. Section 3.2.2 asks it to return the task at once, and callers with a short time limit will give up` } : {};
    if (!task || STOP_STATES.has(shortState(task))) return notApplicable('the answer was already final, so there was nothing to read', slow);
    return pass(`GetTask returned the task until it was "${obs.state}"`, slow);
  };

  impls['call.outcome'] = async () => {
    const { state, text } = S.final;
    const { platform } = S;
    if (['completed', 'input-required'].includes(state)) {
      const warnings = [];
      if (platform && state === 'input-required') warnings.push(`the agent asked a question, although the request says that nobody can answer (${platform.nonInteractiveKey}: true). In a workflow such a run never ends`);
      if (platform && S.helloMs > ctx.limits.slowTestMessageSeconds * 1000) warnings.push(`the test message took ${Math.round(S.helloMs / 1000)} seconds. ${platform.name} has a limit of ${ctx.limits.pollDeadlineSeconds} seconds for its whole check, and this message is only a part of it. Answer a greeting quickly, for example with a help text`);
      return pass(`the final state is "${state}"`, { warnings });
    }
    const ended = `the final state is "${wireName(state)}"${text ? ` ("${ctx.safe(text, 100)}")` : ''}`;
    const greeting = S.customGreeting ? '' : '. If the agent only understands commands, set "greeting" in the scenario file to a harmless read-only request';
    if (platform) {
      return fail(`${ended}. ${platform.name} sends its test message as a run in which nobody can answer (${platform.nonInteractiveKey}: true), and so did the tester. It must complete${greeting}`, {
        hint: 'Let a harmless greeting complete without a question, for example with a short help text, also when the agent asks before everything else. A "greeting" of your own is also the text to type when you register the agent.',
      });
    }
    return fail(`${ended}. The test message must end completed or input-required${greeting}`);
  };

  impls['call.reply'] = async () => {
    if (S.final.state !== 'completed') return notApplicable('the answer is not a completed one');
    if (S.final.text.trim()) return pass('the answer carries text');
    if (!S.platform && S.final.parts.some((p) => !('text' in p))) return pass('the answer carries data or a file');
    return fail('the completed answer has no text');
  };

  return { impls, securityReferences };
}

// A2A sets no time limit. An agent that is only too slow breaks a limit of the platform or of this run.
export const limitRule = (S, obs) => (obs.late ? { rule: S.platform ? 'platform' : 'kit' } : {});

const shortState = (task) => (isObj(task) && isObj(task.status) && typeof task.status.state === 'string' ? task.status.state.replace(/^TASK_STATE_/, '').toLowerCase().replace('_', '-') : null);
