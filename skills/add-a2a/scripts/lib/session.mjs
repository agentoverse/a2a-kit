// What the checks of one run share: the card, the interface, the time limits, and one way to have a conversation.

import { FINAL_STATES, STOP_STATES, wireName } from './constants.mjs';
import { isLoopbackHost } from './options.mjs';
import { notRun } from './results.mjs';
import { isStr, plural } from './text.mjs';
import { httpRequest } from './http.mjs';
import { expectProblem, pollTask, rpc, send } from './a2a.mjs';

const SOON = (s) => `The agent has ${plural(s, 'second')} for one message. If its work really takes longer, raise the limit with --task-seconds`;

export function makeSession({ ctx, platform, base, opts, scenarioFile, greeting, runToken, startedAt }) {
  const S = {
    ctx, platform, base, opts,
    // rawCard: the card with every number as it is written, see rawNumbers() in card.mjs.
    card: null, rawCard: null, cardUrl: null, iface: null,
    greeting, customGreeting: !!(scenarioFile && scenarioFile.greeting),
    // The test message: the raw answer and the observation of the first send, how long it took, and what a caller gets for it
    // who can answer questions. On a platform the first send says that nobody can.
    hello: null, helloMs: 0, final: null,
    // Why no further call makes sense (a refused credential, no answer at all), or null.
    blocked: null,
    authEnforced: false,
    // The state in which each failure scenario ended.
    failedAs: new Map(),
    // The credential of the second caller was accepted (kit.caller-isolation).
    otherWorks: false,
    issuedTaskId: null,
    scenarios: scenarioFile ? scenarioFile.scenarios : [],
    notApplicable: scenarioFile ? scenarioFile.notApplicable : {},
    noSideEffects: scenarioFile ? scenarioFile.noSideEffects : null,
    scenarioFileGiven: !!scenarioFile,
    tokens: scenarioFile ? [runToken, ...scenarioFile.scenarios.map((s) => s.token)] : [],
    excludedMs: 0,
    // How long the test message and the behaviour and long-running scenarios took, in milliseconds: the message that started
    // the work (took), and all steps together (whole). Which scenarios passed.
    took: new Map(), whole: new Map(), met: new Set(),
    // The answer of each behaviour scenario with a single message.
    texts: new Map(),
    // Scenarios with turns, as they went in kit.behaviour: { contextId, rounds }. A round is a message with the answers to the
    // questions that came back: { message, followUp, expect, took, text }. text: the last answer.
    talks: new Map(),
    // A plain repeat of a running message was seen to wait for the same task (kit.repeat-mode).
    repeatWaits: false,
    // A repeated messageId was seen to start the work again (kit.duplicate).
    repeatsWork: false,
  };

  // The warning for a CancelTask that was answered late, as a list.
  S.slowCancel = (ms) => (ms > ctx.limits.slowCancelSeconds * 1000 ? [`CancelTask was answered after ${(ms / 1000).toFixed(1)} seconds. Answer at once and stop the work in the background: a caller who waits that long may give up`] : []);

  S.pastDeadline = () => ctx.now() - startedAt - S.excludedMs > ctx.runSeconds * 1000;
  S.deadlineText = `the run took longer than ${ctx.runSeconds} seconds in total. Raise the limit with --run-seconds`;

  S.limits = () => (platform
    ? platform.callLimits(S.rawCard, ctx.limits, ctx.reqMs / 1000)
    : { totalSeconds: ctx.taskSeconds, totalText: SOON(ctx.taskSeconds), submitSeconds: ctx.taskSeconds, submitText: SOON(ctx.taskSeconds) });

  S.otherOriginText = () => {
    const there = ctx.safe(S.iface.origin, 80);
    const local = isLoopbackHost(S.base.hostname) && !isLoopbackHost(new URL(S.iface.url).hostname)
      ? `. If the agent runs here with a placeholder public URL (for example in a container), run with --url ${there} --connect-to ${ctx.safe(S.base.origin, 80)}`
      : '';
    return platform
      ? `the interface is on ${there}. The platform would call it there and send the user's key there too. Serve the endpoint on the card origin, or pass --allow-origin to test it, and only if you trust it with your credentials${local}`
      : `the card says the agent answers at ${there}, which is not the origin of --url. The tester does not call another origin by itself. If the address in the card is wrong (for example left over from a local start), fix it. If it is right, run again with --allow-origin ${there}${local}`;
  };

  S.cancelTask = (id, o) => rpc(ctx, S.iface, 'CancelTask', { id }, o);
  // Ends a task that a check started and has no more use for, so that its work does not run into the next check.
  S.drop = async (obs, { credentials } = {}) => {
    if (!obs.task || FINAL_STATES.has(obs.state)) return;
    await S.cancelTask(obs.task.id, { credentials });
    await pollTask(ctx, S.iface, obs.task.id, ctx.limits.patienceSeconds, undefined, { credentials });
  };

  // --work-count: a number outside the agent that grows with its work. Returns { n } or { problem }.
  S.workCount = async () => {
    const r = await httpRequest(ctx, { method: 'GET', url: ctx.workCountUrl, headers: { accept: 'text/plain, application/json' }, timeoutMs: Math.min(ctx.reqMs, 10000), maxBytes: 1024 });
    if (r.error) return { problem: `it could not be read (${r.error === 'network' ? ctx.safe(r.detail, 60) : r.error})` };
    if (r.status !== 200) return { problem: `HTTP ${r.status} instead of 200` };
    const text = r.text.trim();
    return /^\d{1,15}$/.test(text) ? { n: Number(text) } : { problem: `the answer is not a whole number: "${ctx.safe(text, 60)}"` };
  };
  // The same when nothing seems to run any more. Work that an earlier check cancelled may take a moment to end.
  S.steadyWorkCount = async () => {
    const end = ctx.now() + ctx.limits.patienceSeconds * 1000;
    let last = await S.workCount();
    for (;;) {
      if (last.problem) return last;
      await ctx.sleep(ctx.limits.workCountPauseMs);
      const now = await S.workCount();
      if (now.problem || now.n === last.n) return now;
      if (ctx.now() > end) return { problem: `the number went on growing for ${ctx.limits.patienceSeconds} seconds before the job was sent` };
      last = now;
    }
  };

  // Every check that calls the agent asks this first.
  S.gate = () => {
    if (!ctx.mayCall(S.iface.origin)) return notRun(S.otherOriginText());
    return S.blocked ? notRun(S.blocked) : null;
  };

  // Is an observation the outcome of what was sent at `started`? was: the observation of the question that was answered;
  // the task may still show it for a moment.
  S.settledSince = (started, was) => (x) => {
    if (!STOP_STATES.has(x.state)) return false;
    if (!was || x.state !== was.state) return true;
    const st = (y) => JSON.stringify([y.task.status.timestamp, y.task.status.message && y.task.status.message.messageId, y.text]);
    return st(x) !== st(was) || ctx.now() - started > ctx.limits.followUpGraceSeconds * 1000;
  };

  // Sends a message like a real caller and returns { raw, obs, submitMs, held }.
  // blocking: a plain send, which must come back with a final or interrupted task (section 3.2.2).
  // Otherwise returnImmediately, then GetTask until the task is final or interrupted.
  S.converse = async (message, o = {}) => {
    const lim = o.limits ?? S.limits();
    const started = ctx.now();
    const { raw, obs } = await send(ctx, S.iface, message, {
      messageId: o.messageId, taskId: o.taskId, contextId: o.contextId, metadata: o.metadata, requestMetadata: o.requestMetadata, credentials: o.credentials, headers: o.headers,
      returnImmediately: !o.blocking, maxBytes: o.maxBytes, sizeText: o.sizeText,
      timeoutMs: (o.blocking ? lim.totalSeconds : lim.submitSeconds) * 1000, limitText: o.blocking ? lim.totalText : lim.submitText,
    });
    const submitMs = ctx.now() - started;
    const held = !o.blocking && submitMs > ctx.limits.heldSendSeconds * 1000;
    if (obs.task && !o.credentials) S.issuedTaskId = obs.task.id;
    const fresh = S.settledSince(started, o.was);
    if (raw.kind === 'transport' && raw.error === 'timeout') obs.late = true;
    if (!obs.ok || !obs.task || o.submitOnly || fresh(obs)) return { raw, obs, submitMs, held };
    if (o.blocking && !STOP_STATES.has(obs.state)) return { raw, obs, submitMs, held, unfinished: true };
    const p = await pollTask(ctx, S.iface, obs.task.id, Math.max(0, lim.totalSeconds - (ctx.now() - started) / 1000), fresh, { credentials: o.credentials });
    if (p.problem) return { raw, obs: { ...obs, ok: false, problem: p.problem, pollFailed: true }, submitMs, held };
    if (p.timedOut) return { raw, obs: { ...p.obs, ok: false, late: true, problem: `the task was still "${wireName(p.obs.state)}" after ${lim.totalSeconds} seconds; ${lim.totalText}` }, submitMs, held };
    return { raw, obs: p.obs, submitMs, held };
  };

  // Sends the messages in `before`, in a new conversation. Returns where the scenario's own message then goes:
  // { contextId, taskId, was }, or { why } when one of them did not work out.
  S.leadIn = async (sc) => {
    let at = {};
    for (const [i, x] of (sc.before || []).entries()) {
      const { obs } = await S.converse(x.message, { metadata: sc.metadata, ...at });
      const got = (obs.task || obs.message || {}).contextId;
      const waits = !!obs.task && obs.state === 'input-required';
      const problem = x.expect ? expectProblem(ctx, x.expect, obs)
        : !obs.ok ? obs.problem
          : !waits && obs.state !== 'completed' ? `it ended "${wireName(obs.state)}"${obs.text ? ` ("${ctx.safe(obs.text, 100)}")` : ''}`
            : null;
      if (problem) return { why: `message ${i + 1} of "before": ${problem}` };
      if (!isStr(got)) return { why: `message ${i + 1} of "before": the answer has no contextId, so the conversation cannot go on` };
      at = { contextId: got, ...(waits ? { taskId: obs.task.id, was: obs } : {}) };
    }
    return at;
  };
  // Sends a needs-input scenario up to its question.
  S.raise = async (sc, o = {}) => {
    const at = await S.leadIn(sc);
    if (at.why) return { raw: null, obs: { ok: false, problem: at.why, state: null, text: '', task: null, message: null, shapeProblems: [] } };
    return S.converse(sc.message, { metadata: sc.metadata, ...at, ...o });
  };

  return S;
}
