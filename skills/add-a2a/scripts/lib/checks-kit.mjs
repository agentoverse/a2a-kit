// The kit's own checks that need no scenario file: the plain send, errors, robustness, streaming and credentials.

import { randomBytes, randomUUID } from 'node:crypto';
import { FINAL_STATES, OTHER_VERSIONS, STOP_STATES, TASK_STATES, wireName } from './constants.mjs';
import { firstFew, isObj, isStr, leakIn, parserTextIn } from './text.mjs';
import { describeHttpError, httpRequest } from './http.mjs';
import { checkArtifact, checkMessage, checkStatus, checkTask, describeRpcFailure, getTask, newProblems, rawPost, readRpc, rpc, rpcStream, send, sendParams } from './a2a.mjs';
import { authOf, httpSchemeWords, isJsonRpc, majorMinor } from './card.mjs';
import { fail, notApplicable, notRun, pass, passLimited } from './results.mjs';
import { limitRule } from './checks-basic.mjs';

export function buildKitImpls(S) {
  const ctx = S.ctx;
  const impls = {};
  // Runs the check only when the agent may be called and answered the first message.
  const check = (id, fn) => { impls[id] = async () => S.gate() || fn(); };

  // ---------------------------------------------------------------- the plain send

  check('kit.blocking-send', async () => {
    const started = ctx.now();
    const { raw, obs, unfinished } = await S.converse(S.greeting, { blocking: true });
    S.took.set('greeting', ctx.now() - started);
    if (unfinished) return fail(`a plain send (without returnImmediately) came back with "${wireName(obs.state)}". It must wait until the task is final or needs the caller`);
    if (!obs.ok) return fail(obs.problem, limitRule(S, obs));
    if (obs.state === 'error') return fail(describeRpcFailure(ctx, raw, 'SendMessage without returnImmediately'));
    if (obs.shapeProblems.length) return fail(firstFew(obs.shapeProblems));
    const warnings = [];
    if (S.platform && S.final) {
      // From here on the test message goes out as from a person, who can answer. So this is the answer to compare with.
      if (S.final.state === 'completed' && !['completed', 'input-required'].includes(obs.state)) warnings.push(`the test message completes when nobody can answer, but for a person it ended "${wireName(obs.state)}"${obs.text ? ` ("${ctx.safe(obs.text, 100)}")` : ''}`);
      S.final = obs;
    }
    return pass(`a plain send came back ${obs.task ? `with the task "${wireName(obs.state)}"` : 'with a message'}`, { warnings });
  });

  // ---------------------------------------------------------------- errors

  check('kit.version-rejected', async () => {
    // The spec: agents match Major.Minor and answer anything else with VersionNotSupportedError.
    // Only the versions this address serves count, not those of another binding or address in the card.
    const served = new Set(S.card.supportedInterfaces.filter((i) => isJsonRpc(i) && sameUrl(i.url, S.iface.url)).map((i) => majorMinor(i.protocolVersion)));
    const others = OTHER_VERSIONS.filter((v) => !served.has(v));
    const warnings = [];
    const ask = (v) => send(ctx, S.iface, S.greeting, { headers: { 'a2a-version': v }, returnImmediately: true, timeoutMs: S.limits().totalSeconds * 1000, limitText: S.limits().totalText });
    for (const v of others) {
      const { raw } = await ask(v);
      if (raw.kind === 'result') return fail(`the agent accepted version ${v} and answered. The card does not declare it, so the agent must answer -32009`);
      if (raw.kind !== 'error') return fail(describeRpcFailure(ctx, raw, `SendMessage with version ${v}`));
      if (raw.error.code !== -32009) return fail(`version ${v} was rejected with ${raw.error.code}, expected -32009`);
      if (raw.nullId && !warnings.length) warnings.push('the error -32009 has "id": null. JSON-RPC asks for the id of the request, and some clients drop an answer without it');
    }
    if (!served.has('0.3')) {
      const { raw, obs } = await ask(undefined);
      await S.drop(obs);
      if (raw.kind === 'result') warnings.push('a call without the A2A-Version header was answered as version 1.0. Section 3.6.2 says it means version 0.3, so an agent without 0.3 should answer -32009');
    }
    return pass(`versions ${others.join(', ')} were rejected with -32009`, { warnings });
  });

  check('kit.unknown-method', async () => {
    const raw = await rpc(ctx, S.iface, 'NoSuchMethodForKitTest', {});
    if (raw.kind === 'error') return raw.error.code === -32601 ? pass('rejected with -32601') : fail(`rejected with ${raw.error.code}, expected -32601`);
    if (raw.kind === 'result') return fail('the agent answered a method it does not have');
    return fail(describeRpcFailure(ctx, raw, 'unknown method'));
  });

  check('kit.unknown-task', async () => {
    const ask = (id) => rpc(ctx, S.iface, 'GetTask', { id });
    let raw = await ask(randomUUID());
    // -32602 is a correct answer to an id of the wrong form (section 3.3.2). Ask again with an id like the agent's own.
    if (raw.kind === 'error' && raw.error.code === -32602) {
      if (!S.issuedTaskId) return passLimited('rejected with -32602 (wrong id form)', { note: 'GetTask for an unknown id was answered with -32602. The agent returned no task in this run, so the tester could not try an id in the agent\'s own form' });
      raw = await ask(similarId(S.issuedTaskId));
    }
    if (raw.kind === 'error') return raw.error.code === -32001 ? pass('rejected with -32001') : fail(`rejected with ${raw.error.code}, expected -32001`);
    if (raw.kind === 'result') return fail('the agent returned a task for an id that does not exist');
    return fail(describeRpcFailure(ctx, raw, 'unknown task'));
  });

  // ---------------------------------------------------------------- broken requests

  // One broken request. Clean answers: a JSON-RPC error, or HTTP 4xx, without details of the server's inside.
  // accepted: what a normal result means here: 'bad', or a warning text when A2A leaves it open.
  const brokenRequest = async (name, body, { accepted, tolerant }) => {
    const r = await rawPost(ctx, S.iface, body, { tolerant });
    if (r.error === 'network' && tolerant) {
      // A server may refuse a large body by closing the connection, and the answer can get lost on the way.
      return (await alive()) ? { warning: `${name}: the connection was closed without an answer. The agent still works, but HTTP 413 tells the caller why` } : { bad: `${name}: the connection broke and the agent stopped answering` };
    }
    if (r.error) return { bad: describeHttpError(ctx, r, name) };
    const leak = leakIn(r.text);
    if (leak && !(r.status === 200 && readRpc(200, r.text).kind === 'result')) return { bad: `${name}: the answer (HTTP ${r.status}) shows ${leak}: "${ctx.safe(shownLeak(r.text), 160)}"`, leak: true };
    const a = readRpc(r.status, r.text);
    if (a.kind === 'error' && parserTextIn(r.text)) return { warning: `${name}: the error carries the raw text of a parser. It names inner types and does not help the caller. Say in your own words which parameter is wrong, and remove the rest (the Python SDK sends it as parseError in error.data)` };
    if (a.kind === 'error') return a.error.code === -32603 ? { warning: `${name}: answered with -32603 (internal error). Say what is wrong with the request instead, for example -32602` } : {};
    if (a.kind === 'result') return accepted === 'bad' ? { bad: `${name}: the agent answered as if the request were fine` } : accepted ? { warning: `${name}: ${accepted}` } : {};
    if (r.status >= 400 && r.status < 500) return /^\s*</.test(r.text) ? { warning: `${name}: refused with HTTP ${r.status} and an HTML page. A short JSON answer is easier for callers` } : {};
    return { bad: `${name}: HTTP ${r.status}, ${a.kind === 'redirect' ? 'a redirect' : a.detail}. Answer with a JSON-RPC error or HTTP 4xx` };
  };
  const alive = async () => {
    const r = await httpRequest(ctx, { method: 'GET', url: S.cardUrl, headers: { accept: 'application/json' }, timeoutMs: ctx.reqMs, maxBytes: ctx.limits.maxCardBytes });
    return !r.error;
  };
  const brokenRequests = async (cases, done) => {
    const warnings = [];
    for (const [name, body, how] of cases) {
      const r = await brokenRequest(name, body, how);
      if (r.bad) return fail(r.bad, r.leak ? { rule: 'kit', hint: 'Do not send stack traces, file paths or debug pages to callers. Turn the framework\'s debug mode off, and add an error handler that answers with a short JSON-RPC error.' } : {});
      if (r.warning) warnings.push(r.warning);
    }
    if (!(await alive())) return fail('after the broken request the agent stopped answering');
    return pass(done, { warnings });
  };
  const call = (method, params) => JSON.stringify({ jsonrpc: '2.0', id: ++ctx.rpcId, method, params: S.iface.tenant ? { ...params, tenant: S.iface.tenant } : params });

  check('kit.broken-json', () => brokenRequests([
    ['a body that is not valid JSON', '{"jsonrpc": "2.0", "id": 1, "method": "SendMessage", "params": {', { accepted: 'bad' }],
  ], 'invalid JSON got a clean answer'));

  check('kit.wrong-params', () => {
    const message = (parts) => call('SendMessage', { message: { messageId: randomUUID(), role: 'ROLE_USER', parts } });
    // Section 5.7 says agents SHOULD reject a message with a missing required field, so accepting one is a warning.
    const open = 'the agent worked on it. A message without usable parts should be refused with -32602 (section 5.7)';
    return brokenRequests([
      ['SendMessage without a message', call('SendMessage', {}), { accepted: 'bad' }],
      ['GetTask without an id', call('GetTask', {}), { accepted: 'bad' }],
      ['a message with an empty parts list', message([]), { accepted: open }],
      ['a message whose parts are a text', message('hello'), { accepted: open }],
    ], 'wrong parameters got clean answers');
  });

  // The large part is padding in a request that has no message. So an agent that takes any size refuses it for that
  // reason, and never hands megabytes of text to a paid model.
  check('kit.oversized-body', () => {
    const mb = ctx.limits.bigBodyBytes / (1024 * 1024);
    const size = `${Number(mb.toFixed(1))} MB`;
    return brokenRequests([
      [`a request of ${size}`, call('SendMessage', { metadata: { padding: 'x'.repeat(ctx.limits.bigBodyBytes) } }), { accepted: 'the agent answered as if the request were fine', tolerant: true }],
    ], `a request of ${size} got a clean answer`);
  });

  // ---------------------------------------------------------------- streaming

  check('kit.streaming', async () => {
    const declared = isObj(S.card.capabilities) && S.card.capabilities.streaming === true;
    const lim = S.limits();
    const p = newProblems();
    const seen = { first: null, count: 0, final: null, finalAt: 0, taskId: null, text: false };
    let rpcProblem = null;
    let stopTimer = null;
    let lateClose = false;
    const onEvent = (a, stop) => {
      if (rpcProblem) return;
      seen.count++;
      const where = `event ${seen.count}`;
      if (a.kind !== 'result') { rpcProblem = describeRpcFailure(ctx, a, where); stop(); return; }
      const kinds = isObj(a.result) ? ['task', 'message', 'statusUpdate', 'artifactUpdate'].filter((k) => k in a.result && a.result[k] !== null) : [];
      if (kinds.length !== 1) { rpcProblem = `${where}: the result must hold exactly one of task, message, statusUpdate, artifactUpdate`; stop(); return; }
      const kind = kinds[0];
      const v = a.result[kind];
      if (seen.final) p.problems.push(`${where} came after the ${seen.final === 'message' ? 'message' : 'final state'}`);
      if (!seen.first) {
        seen.first = kind;
        if (kind !== 'task' && kind !== 'message') p.problems.push(`the stream begins with ${kind}. It must begin with the task, or be a single message`);
      } else if (kind === 'message') p.problems.push(`${where} is a message inside a task stream`);
      let state = null;
      if (kind === 'message') { checkMessage(v, where, p); seen.final = 'message'; seen.text = true; } else if (kind === 'task') {
        checkTask(v, where, p);
        if (isObj(v)) { state = TASK_STATES[isObj(v.status) ? v.status.state : '']; if (isStr(v.id)) seen.taskId = seen.taskId || v.id; }
      } else if (!isObj(v)) p.problems.push(`${where}: ${kind} is not an object`);
      else {
        for (const k of ['taskId', 'contextId']) if (!isStr(v[k])) p.problems.push(`${where}: ${kind}.${k} is missing`);
        if (seen.taskId && isStr(v.taskId) && v.taskId !== seen.taskId) p.problems.push(`${where} belongs to another task`);
        if (kind === 'statusUpdate') { checkStatus(v.status, `${where}: status`, p); state = TASK_STATES[isObj(v.status) ? v.status.state : '']; } else checkArtifact(v.artifact, `${where}: artifact`, p);
      }
      if (state) seen.state = state;
      if (FINAL_STATES.has(state)) seen.final = state;
      if (seen.final && !stopTimer) stopTimer = setTimeout(() => { lateClose = true; stop(); }, ctx.limits.streamCloseSeconds * 1000);
      // A task that waits for the caller may keep its stream open. There is nothing more to see.
      else if (STOP_STATES.has(state) && !seen.final) { seen.waits = true; stop(); }
    };
    const r = await rpcStream(ctx, S.iface, 'SendStreamingMessage', sendParams(S.greeting), { timeoutMs: declared ? lim.totalSeconds * 1000 : ctx.reqMs, limitText: lim.totalText, onEvent });
    clearTimeout(stopTimer);
    if (!declared) {
      const warnings = r.kind === 'stream' || r.kind === 'result' ? ['the agent answered SendStreamingMessage, but the card does not declare it. Set capabilities.streaming to true, or answer with -32004']
        : r.kind === 'error' && r.error.code !== -32004 ? [`the card does not declare streaming, and SendStreamingMessage was answered with ${r.error.code}. Section 3.3.4 asks for -32004`] : [];
      return notApplicable('the card does not declare streaming', { warnings });
    }
    if (r.kind === 'transport') return fail(describeHttpError(ctx, r, 'SendStreamingMessage'));
    if (r.kind === 'error') return fail(`the card declares streaming, but ${describeRpcFailure(ctx, r, 'SendStreamingMessage')}`);
    if (r.kind !== 'stream') return fail(`SendStreamingMessage: the answer is not an event stream (HTTP ${r.status}, Content-Type "${ctx.safe(r.contentType, 60)}")`);
    if (rpcProblem) return fail(rpcProblem);
    if (seen.count === 0) return fail('the event stream was empty');
    if (p.problems.length) return fail(firstFew(p.problems));
    if (!seen.final && !seen.waits) return fail(`the stream ended while the task was "${wireName(seen.state || 'submitted')}". It must stay open until the task has ended`);
    if (lateClose) return fail(`the stream stayed open for ${ctx.limits.streamCloseSeconds} seconds after the ${seen.final === 'message' ? 'message' : 'final state'}. It must close then`);
    return pass(`${seen.count} event${seen.count === 1 ? '' : 's'}, ${seen.final === 'message' ? 'a single message' : `the task ended "${wireName(seen.final || seen.state)}"`}`, { warnings: p.warnings.slice(0, 3) });
  });

  // ---------------------------------------------------------------- credentials

  // Was a call that must be refused refused? {} is yes, { warning } is yes but not well, { bad } is no.
  const refusal = (r, what, { ownTask } = {}) => {
    if (r.kind === 'transport') return { bad: describeHttpError(ctx, r, what) };
    const leak = leakIn(r.text);
    if (leak && r.kind !== 'result') return { bad: `${what}: the refusal shows ${leak}` };
    if (r.status === 401 || r.status === 403) return {};
    if (r.kind === 'redirect') return { warning: `${what}: refused with a redirect (HTTP ${r.status}). A program needs HTTP 401` };
    if (r.kind === 'result') return { bad: `${what}: the agent did the call` };
    if (r.kind === 'error') {
      const c = r.error.code;
      if (c === -32002) return { bad: `${what}: answered with -32002, so the agent looked at the task before it looked at the credential` };
      if (c === -32001) return ownTask === false ? { bad: `${what}: answered with -32001 (unknown task), so the agent did not look at the credential` } : { warning: `${what}: answered with -32001 (unknown task). HTTP 401 tells the caller what is wrong` };
      if (c === -32601 || c === -32602) return { warning: `${what}: answered with ${c}, which does not say that the credential is the problem. Use HTTP 401` };
      if (c === -32603) return { warning: `${what}: answered with -32603 (internal error). Use HTTP 401` };
      return {};
    }
    if (r.status >= 400 && r.status < 500) return { warning: `${what}: refused with HTTP ${r.status}. HTTP 401 is what callers expect` };
    return { bad: `${what}: HTTP ${r.status}, ${r.detail}. Refuse with HTTP 401` };
  };

  const wrongCredentials = () => {
    const junk = () => `a2a-kit-wrong-${randomBytes(12).toString('hex')}`;
    if (ctx.credentials.length === 0) return [{ name: 'authorization', value: `Bearer ${junk()}`, in: 'header' }];
    return ctx.credentials.map((c) => {
      const m = c.name === 'authorization' ? c.value.match(/^(\S+) +\S/) : null;
      if (m && m[1].toLowerCase() === 'basic') return { ...c, value: `${m[1]} ${Buffer.from(`kit:${junk()}`).toString('base64')}` };
      if (m) return { ...c, value: `${m[1]} ${junk()}` };
      if (c.name === 'cookie' && c.value.includes('=')) return { ...c, value: `${c.value.slice(0, c.value.indexOf('='))}=${junk()}` };
      return { ...c, value: junk() };
    });
  };

  check('kit.auth-required', async () => {
    const auth = authOf(S.card);
    if (auth.onlyMutualTls) return notApplicable('the card asks for a client certificate, which the tester cannot present or leave out', { note: 'Whether the agent refuses callers without a client certificate was not tested' });
    if (!auth.required) {
      if (ctx.credentials.length === 0) return notApplicable('the card requires no credential', { note: 'The card requires no credential, so anyone who can reach the address can use the agent. Make sure that is what you want' });
      const { raw, obs } = await send(ctx, S.iface, S.greeting, { credentials: [], returnImmediately: true, timeoutMs: S.limits().totalSeconds * 1000, limitText: S.limits().totalText });
      await S.drop(obs, { credentials: [] });
      return raw.kind === 'result'
        ? notApplicable('the card requires no credential, and the agent works without one', { note: 'The card requires no credential, so anyone who can reach the address can use the agent. Make sure that is what you want' })
        : passLimited('the agent refuses a call without the credential, but the card does not say that it needs one', { warning: 'callers read in the card which credential they need. Declare it in securitySchemes and securityRequirements', note: 'The card requires no credential, so the refusal was tried only once' });
    }
    // The task of the test message, if it can still be read. It is the tester's own and finished, so nothing is lost.
    let taskId = S.issuedTaskId;
    if (taskId) { const g = await getTask(ctx, S.iface, taskId); if (!g.obs.task) taskId = null; }
    const ownTask = !!taskId;
    const id = taskId || randomUUID();
    const warnings = [];
    for (const [name, credentials] of [['without a credential', []], ['with a wrong credential', wrongCredentials()]]) {
      const lim = S.limits();
      const calls = [
        ['SendMessage', sendParams(S.greeting, { returnImmediately: true }), lim.totalSeconds * 1000],
        ['GetTask', { id }],
        ['CancelTask', { id }],
      ];
      for (const [method, params, timeoutMs] of calls) {
        const r = await rpc(ctx, S.iface, method, params, { credentials, timeoutMs, ...(timeoutMs ? { limitText: lim.totalText } : {}) });
        const j = refusal(r, `${method} ${name}`, { ownTask: method === 'SendMessage' ? undefined : ownTask });
        if (j.bad) return fail(`${j.bad}${method === 'SendMessage' && r.kind === 'result' ? ' and started work' : ''}. The card requires a credential`);
        if (j.warning) warnings.push(j.warning);
      }
    }
    S.authEnforced = true;
    return pass('SendMessage, GetTask and CancelTask were refused without a credential and with a wrong one', { warnings });
  });

  check('kit.caller-isolation', async () => {
    const other = ctx.otherCredentials;
    if (!other) {
      return notApplicable('no second credential was given', authOf(S.card).required || ctx.credentials.length
        ? { note: 'Whether one caller can read or cancel another caller\'s task was not tested. Run with --other-header-file or --other-header-env and the credential of a second caller' } : {});
    }
    const hi = await S.converse(S.greeting, { credentials: other, submitOnly: true });
    if (hi.raw.kind !== 'result') return notRun(`the agent refused the second credential: ${describeRpcFailure(ctx, hi.raw, 'SendMessage')}`);
    S.otherWorks = true;
    await S.drop(hi.obs, { credentials: other });
    // Best is a task that is still open, so that a cancel by the wrong caller would really stop something.
    const sc = ['cancel', 'needs-input'].map((k) => S.scenarios.find((x) => x.kind === k && !S.scenarioGate(x))).find(Boolean);
    const own = sc ? await S.raise(sc, { submitOnly: true }) : S.hello;
    const task = (own.obs.task) || (S.hello.obs.task);
    if (!task) return notApplicable('the agent answers with messages and has no tasks to protect');
    const open = !!own.obs.task && !FINAL_STATES.has(own.obs.state);
    const warnings = [];
    const judge = (r, what, listed) => {
      if (r.kind === 'transport') return describeHttpError(ctx, r, what);
      if (r.kind === 'result') return listed ? null : `${what} worked. A caller must reach only its own tasks`;
      if (r.kind === 'error' && r.error.code === -32002) return `${what} was answered with -32002 (cannot be cancelled), which tells a stranger that the task exists`;
      if (!listed && !(r.kind === 'error' && r.error.code === -32001)) warnings.push(`${what} was refused with ${r.kind === 'error' ? r.error.code : `HTTP ${r.status}`}. -32001 (unknown task) does not tell a stranger that the task exists`);
      return null;
    };
    const o = { credentials: other };
    const read = judge(await rpc(ctx, S.iface, 'GetTask', { id: task.id }, o), 'GetTask by the second caller for a task of the first');
    if (read) return fail(read);
    const list = await rpc(ctx, S.iface, 'ListTasks', { pageSize: 100 }, o);
    if (list.kind === 'result' && isObj(list.result) && Array.isArray(list.result.tasks) && list.result.tasks.some((x) => isObj(x) && x.id === task.id)) return fail('ListTasks shows the second caller a task of the first');
    const cancel = judge(await rpc(ctx, S.iface, 'CancelTask', { id: task.id }, o), 'CancelTask by the second caller for a task of the first');
    if (cancel) return fail(cancel);
    if (open) {
      const now = await getTask(ctx, S.iface, task.id);
      await rpc(ctx, S.iface, 'CancelTask', { id: task.id });
      if (now.obs.state === 'canceled') return fail('CancelTask by the second caller was refused, but it cancelled the task of the first');
    }
    return pass(`the second caller could not read, list or cancel a task of the first${open ? '' : ' (the task was already finished)'}`, { warnings });
  });

  // An http scheme's word is not case-sensitive (RFC 7235). The caller's own word already worked; try other spellings.
  // A platform has one spelling that it really sends. That one must work.
  check('auth.scheme-case', async () => {
    const words = httpSchemeWords(S.card);
    if (words.length === 0) return notApplicable('the card declares no http (Authorization) scheme');
    const cred = ctx.credentials.find((c) => c.name === 'authorization');
    if (!cred) {
      return authOf(S.card).needsHttp
        ? notRun(`the card requires an http scheme, but no Authorization header was given. ${ctx.authHelp}`)
        : notApplicable('the card can be used without its http scheme, and this run did so', { note: 'The http (Authorization) scheme of the card was not tested. Run once more with --header-file or --header-env "Authorization=..."' });
    }
    const sp = cred.value.indexOf(' ');
    const sentWord = sp > 0 ? cred.value.slice(0, sp) : '';
    const token = sp > 0 ? cred.value.slice(sp + 1).trim() : cred.value;
    let word = words.find((w) => w.toLowerCase() === sentWord.toLowerCase());
    const warnings = [];
    if (word === undefined) {
      // A token must not be sent as another scheme. With one declared scheme it can only be meant for that one.
      if (words.length > 1) return notRun(`the Authorization header starts with "${ctx.safe(sentWord, 30)}", which is none of the card's schemes (${words.map((w) => `"${ctx.safe(w, 30)}"`).join(', ')})`);
      word = words[0];
      warnings.push(`the Authorization header ${sentWord ? `starts with "${ctx.safe(sentWord, 30)}"` : 'has no scheme word'}, but the card says "${ctx.safe(word, 30)}". Callers send what the card says`);
    }
    const tryWord = async (w) => {
      const { raw, obs } = await send(ctx, S.iface, S.greeting, {
        credentials: ctx.credentials.map((c) => (c === cred ? { ...c, value: `${w} ${token}` } : c)), returnImmediately: true, timeoutMs: S.limits().submitSeconds * 1000, limitText: S.limits().submitText,
      });
      await S.drop(obs);
      return raw;
    };
    // The same message was answered with the caller's own word, so any other outcome is a refusal of the word.
    const how = (raw) => (raw.kind === 'error' && raw.status === 200 ? `JSON-RPC error ${raw.error.code}` : `HTTP ${raw.status}`);
    const show = (w) => `"${ctx.safe(w, 30)}"`;
    const accepted = [];
    const refused = [];
    const sentByPlatform = S.platform ? S.platform.schemeWord(word) : null;
    if (sentByPlatform !== null) {
      if (sentWord !== sentByPlatform) {
        const raw = await tryWord(sentByPlatform);
        const what = `"Authorization: ${ctx.safe(sentByPlatform, 30)} <key>"`;
        if (raw.kind === 'transport') return fail(describeHttpError(ctx, raw, `SendMessage with ${what}`));
        if (raw.kind !== 'result') return fail(`with ${what} the agent answered ${how(raw)}. For the card's scheme word ${show(word)} ${S.platform.name} sends ${show(sentByPlatform)}, so every real run would be refused`);
      }
      accepted.push(show(sentByPlatform));
    } else if (sentWord) accepted.push(show(sentWord));
    const title = word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    const variants = S.platform ? [word, word.toLowerCase()] : [word, word.toLowerCase(), title];
    for (const w of [...new Set(variants)].filter((x) => x !== sentByPlatform && x !== sentWord)) {
      const raw = await tryWord(w);
      if (raw.kind === 'transport') return fail(describeHttpError(ctx, raw, `SendMessage with "Authorization: ${ctx.safe(w, 30)} <key>"`));
      if (raw.kind !== 'result') refused.push(`${show(w)} (${how(raw)})`); else accepted.push(show(w));
    }
    if (S.platform) {
      const name = S.platform.name;
      if (refused.length) warnings.push(`the agent refused the scheme word ${refused.join(' and ')}. ${name} sends ${show(sentByPlatform)}, so this does not stop ${name}. The word is case-insensitive (RFC 7235) and other A2A clients may send it so: compare it without regard to case`);
      return pass(`the agent accepted the scheme word ${accepted.join(' and ')}, which is what ${name} sends${refused.length ? `; it refused ${refused.join(' and ')}` : ''}`, { warnings });
    }
    if (refused.length) return fail(`the agent refused the scheme word ${refused.join(' and ')}, and accepted ${accepted.join(' and ')}. The word is case-insensitive (RFC 7235), and callers write it in different ways`, { warnings });
    return pass(`the agent accepted the scheme word ${accepted.join(' and ')}`, { warnings });
  });

  return impls;
}

function sameUrl(a, b) {
  try { return new URL(a).href === b; } catch { return false; }
}

// An id of the same form as one the agent issued: the end has other digits and letters, a fixed beginning stays.
function similarId(id) {
  if (/^\d{1,12}$/.test(id)) return String(900000000 + (randomBytes(4).readUInt32BE() % 99999999));
  const pick = (chars) => chars[randomBytes(1)[0] % chars.length];
  const CLASSES = ['0123456789', 'abcdef', 'ghijklmnopqrstuvwxyz', 'ABCDEF', 'GHIJKLMNOPQRSTUVWXYZ'];
  const tail = Math.max(0, id.length - 12);
  return id.slice(0, tail) + id.slice(tail).replace(/[0-9A-Za-z]/g, (c) => pick(CLASSES.find((x) => x.includes(c))));
}

// The part of a long answer that shows the leak, without HTML tags.
function shownLeak(text) {
  const plain = String(text).slice(0, 20000).replace(/<[^>]{0,200}>|&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const at = plain.search(/Traceback|\bat [^ ]+ ?\(|File "|Exception|Error:|goroutine|panicked/);
  return plain.slice(Math.max(0, at)).trim();
}
