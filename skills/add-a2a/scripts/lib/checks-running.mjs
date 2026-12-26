// Work that is still running when the next request comes: a cancel, a repeat, another message.

import { randomUUID } from 'node:crypto';
import { FINAL_STATES, STOP_STATES, wireName } from './constants.mjs';
import { isObj, isStr } from './text.mjs';
import { describeHttpError } from './http.mjs';
import { describeRpcFailure, getTask, holds, observe, pollTask, rpc, rpcStream, says, send, sendParams } from './a2a.mjs';
import { isRunning } from './jobs.mjs';
import { fail, notApplicable, notRun, pass } from './results.mjs';

const INTERNAL = -32603;

export function buildRunningImpls(S) {
  const ctx = S.ctx;
  const impls = {};
  const check = (id, fn) => { impls[id] = async () => S.gate() || fn(); };
  // A job of the file did not serve. That is a limit of this run, so it is noted.
  const noWork = (id, problem) => notApplicable(problem, { note: `${id} was not tested. ${problem}` });

  // ---------------------------------------------------------------- cancel a turn that waits

  check('kit.cancel-queued', async () => {
    const all = S.stoppable();
    if (!all.length) return notApplicable(S.noJob(['cancel']));
    const [sc] = S.usable(all);
    if (!sc) return notRun(`${all[0].id}: ${S.scenarioGate(all[0])}`);
    const a = await S.launch(sc);
    if (a.problem) return noWork('kit.cancel-queued', a.problem);
    if (!isStr(a.obs.task.contextId)) { await S.stop(a.obs); return notApplicable('the running task has no contextId'); }
    const b = await send(ctx, S.iface, sc.message, { metadata: sc.metadata, contextId: a.obs.task.contextId, returnImmediately: true });
    try {
      const what = 'a second message in the same conversation, sent while the first was running,';
      if (b.raw.kind === 'transport') return fail(describeHttpError(ctx, b.raw, `${what} had returnImmediately and must be answered at once`), { rule: 'spec' });
      if (b.raw.kind === 'error') return pass(`the agent refused ${what} with ${b.raw.error.code}`, b.raw.error.code === INTERNAL ? { warning: `${what} was refused with ${INTERNAL} (internal error). Say that the conversation is busy` } : {});
      if (!b.obs.ok) return fail(b.obs.problem);
      if (!b.obs.task || FINAL_STATES.has(b.obs.state) || b.obs.task.id === a.obs.task.id) return notApplicable('the agent did not start a second task for the second message');
      const started = ctx.now();
      const c = observe(ctx, await S.cancelTask(b.obs.task.id), { wrapped: false, what: 'CancelTask' });
      if (!c.ok) return fail(`${c.problem}. The task was the second one in its conversation, and the first was still running`);
      const took = ctx.now() - started;
      const warnings = S.slowCancel(took);
      if (warnings.length && !(await S.stillRuns(a.obs))) return fail(`CancelTask for the second task of a conversation was answered after ${(took / 1000).toFixed(1)} seconds, when the first task was over. It must not wait for the turn in front`);
      if (c.state === 'error' && c.rpcError.code === -32002) warnings.push('CancelTask for the second task of a conversation was refused with -32002, while the first was running. A2A allows this, but a caller expects that a waiting task can be cancelled');
      else if (c.state === 'error') return fail(`CancelTask for the second task of a conversation, while the first was running: JSON-RPC error ${c.rpcError.code} (${ctx.safe(c.rpcError.message, 80)})`);
      else if (c.state !== 'canceled') {
        const p = await pollTask(ctx, S.iface, b.obs.task.id, ctx.limits.cancelWaitSeconds);
        if (p.timedOut) warnings.push(`CancelTask for the second task of a conversation was answered, but the task was still "${wireName(p.obs.state)}" after ${ctx.limits.cancelWaitSeconds} seconds, while the first was running`);
      }
      return pass('CancelTask for the second task of a conversation was answered while the first was still running', { warnings });
    } finally { await S.stop(b.obs, a.obs); }
  });

  // ---------------------------------------------------------------- a repeat with the other returnImmediately

  check('kit.repeat-mode', async () => {
    const all = [...S.stoppable(), ...S.requests('long-running')];
    if (!all.length) return notApplicable(S.noJob(['cancel', 'long-running']));
    const [sc] = S.usable(all);
    if (!sc) return notRun(`${all[0].id}: ${S.scenarioGate(all[0])}`);
    const endless = sc.kind === 'cancel'; // it need not end: the tester sees that the send waits, and cancels
    const messageId = randomUUID();
    const a = await S.launch(sc, { messageId });
    if (a.problem) return noWork('kit.repeat-mode', a.problem);
    // The message that is repeated: the one that started the work. In a job with followUp it is the last step.
    const { last } = a;
    const plain = (x, id, seconds) => send(ctx, S.iface, x.message, { metadata: x.metadata, contextId: x.contextId, taskId: x.taskId, messageId: id, timeoutMs: seconds * 1000 });
    const quickly = { timeoutMs: ctx.limits.heldSendSeconds * 1000 };
    const heldBack = (r) => r.raw.kind === 'transport' && r.raw.error === 'timeout';
    const HELD = `a running message was repeated with returnImmediately, and the repeat was held for more than ${ctx.limits.heldSendSeconds} seconds. Section 3.2.2 asks the agent to return the task at once`;
    const twin = await S.submit(last, { messageId, ...quickly });
    if (!heldBack(twin) && (!isRunning(twin.obs) || twin.obs.task.id !== a.obs.task.id)) {
      await S.stop(a.obs, twin.obs);
      return notApplicable('the agent does not give the running task back for a repeated messageId, so there is no repeat to look at. See kit.duplicate');
    }
    const judge = ({ raw, obs }) => {
      if (raw.kind === 'error') return pass(`a plain repeat of a running message was refused with ${raw.error.code}`);
      if (raw.kind === 'transport' && raw.error === 'timeout') return null;
      if (!obs.ok) return fail(obs.problem);
      if (isRunning(obs)) return fail(`a message was sent with returnImmediately and then repeated as a plain send. The repeat came back at once with "${wireName(obs.state)}". It must wait until the task is final or needs the caller, whatever the first send asked for`);
      S.repeatWaits = true;
      return pass('a plain repeat of a running message waited for the result');
    };
    if (!endless) {
      const started = ctx.now();
      const r = await plain(last, messageId, S.limits().totalSeconds);
      S.excludedMs += ctx.now() - started;
      return judge(r) || notApplicable('the job took longer than the time limit. See kit.time-limit');
    }
    const wait = ctx.limits.repeatWaitSeconds;
    const waiting = plain(last, messageId, wait + ctx.limits.cancelWaitSeconds);
    const early = await Promise.race([waiting, ctx.sleep(wait * 1000).then(() => null)]);
    await S.stop(a.obs);
    await waiting;
    const verdict = early ? judge(early) || pass('a plain repeat of a running message waited') : pass('a plain repeat of a running message waited');
    if (verdict.state === 'fail') return verdict;
    S.repeatWaits = !early;
    if (heldBack(twin)) return { ...verdict, warning: HELD };

    // The other way round: the first send waits, the repeat does not want to.
    const other = randomUUID();
    const next = await S.ready(sc);
    if (next.problem) return verdict;
    const first = plain(next, other, ctx.limits.heldSendSeconds + ctx.limits.cancelWaitSeconds);
    await ctx.sleep(Math.min(300, wait * 1000));
    const quick = await S.submit(next, { messageId: other, ...quickly });
    if (quick.obs.task) await S.stop(quick.obs); else if (next.taskId) await S.cancelTask(next.taskId);
    await first;
    return heldBack(quick) ? { ...verdict, warning: HELD } : verdict;
  });

  // ---------------------------------------------------------------- another message for a running task

  // Everything the agent said in the task, also between the messages of the caller.
  const spoken = (obs) => {
    const history = obs.task && Array.isArray(obs.task.history) ? obs.task.history.filter((m) => isObj(m) && m.role === 'ROLE_AGENT') : [];
    return [obs.text, ...history.flatMap((m) => m.parts.map((p) => p.text).filter(isStr))].join('\n');
  };

  const WHAT = 'a new message to a running task';
  const refused = (r) => {
    if (r.raw.kind !== 'error' && !(r.raw.kind === 'invalid' && r.raw.status >= 400 && r.raw.status < 500)) return null;
    const code = r.raw.kind === 'error' ? r.raw.error.code : `HTTP ${r.raw.status}`;
    return pass(`${WHAT} was refused with ${code}`, code === INTERNAL ? { warning: `${WHAT} was refused with ${INTERNAL} (internal error). Say that the task is still running` } : {});
  };

  // Null when the job was over too soon.
  const secondMessage = async (job, next) => {
    const a = await S.launch(job);
    if (a.problem) return null;
    const lim = S.limits();
    const r = await send(ctx, S.iface, next.message, { taskId: a.obs.task.id, contextId: a.obs.task.contextId, timeoutMs: lim.totalSeconds * 1000, limitText: lim.totalText });
    const no = refused(r);
    if (no) { await S.stop(a.obs); return no; }
    if (!r.obs.ok) { await S.stop(a.obs); return fail(describeRpcFailure(ctx, r.raw, WHAT), r.raw.error === 'timeout' ? { rule: 'kit' } : {}); }
    const done = isRunning(r.obs) ? (await pollTask(ctx, S.iface, r.obs.task.id, lim.totalSeconds)).obs || r.obs : r.obs;
    const text = spoken(done);
    if (holds(next.expect, text)) return pass(`${WHAT} was answered`);
    if (done.state !== 'completed') { await S.stop(a.obs); return pass(`${WHAT}: the task is "${wireName(done.state)}", so the caller sees that the message was not simply done`); }
    if (holds(job.expect, text)) return fail(`${WHAT} was lost: the agent accepted it and gave the result of the first message (${job.id}), with no word about the new one (${next.id}). The caller takes that for the answer`);
    return pass(`${WHAT} got an answer`, { warning: `${WHAT} (${next.id}) was accepted, but the answer has neither the text of that scenario nor the one of ${job.id}: "${ctx.safe(text, 80)}". Check that the message is not lost` });
  };

  check('kit.running-task', async () => {
    const harmless = (kind) => S.usable(S.requests(kind)).filter((s) => !s.sideEffects && says(s.expect));
    const facts = harmless('behaviour');
    // The quickest job that still runs long enough. Behaviour scenarios have run before, so their time is known.
    // The second message is one that the agent answers without a question, if there is one.
    const plainFirst = [...facts].sort((x, y) => x.followUp.length - y.followUp.length);
    const jobs = [
      ...facts.filter((s) => S.took.get(s.id) >= ctx.limits.runningJobMs).sort((x, y) => S.took.get(x.id) - S.took.get(y.id)), ...harmless('long-running'),
    ].map((job) => ({ job, next: plainFirst.find((f) => f !== job && JSON.stringify(f.expect) !== JSON.stringify(job.expect)) })).filter((x) => x.next);
    for (const { job, next } of jobs.slice(0, 2)) {
      const started = ctx.now();
      const r = await secondMessage(job, next);
      if (job.kind === 'long-running') S.excludedMs += ctx.now() - started;
      if (r) return r;
    }
    // A job that is cancelled in the end still shows whether the agent refuses the message. Its answer would never come.
    const [sc] = S.usable(S.stoppable());
    const a = sc ? await S.launch(sc) : null;
    if (a && !a.problem) {
      const r = await S.submit({ message: S.greeting, taskId: a.obs.task.id, contextId: a.obs.task.contextId });
      await S.stop(a.obs);
      return refused(r) || notApplicable(`${WHAT} was accepted. Whether it is answered cannot be seen with ${sc.id}, which is cancelled`, { note: `${WHAT} was accepted, and nobody saw whether it is answered. Write a long-running and a behaviour scenario without side effects, each with a text in expect` });
    }
    if (jobs.length) return notApplicable('every job was over before a second message could be sent');
    return notApplicable('it needs a job that takes a moment, and a behaviour scenario for the second message, both without side effects and with a text in expect. A cancel scenario for running work would do too');
  });

  // ---------------------------------------------------------------- a refused send, sent again

  // An agent that notes the messageId of a request and then refuses it can leave the note behind, and the repeat then
  // waits for work that never began. A message for a task that does not exist is refused before any work.
  check('kit.refused-retry', async () => {
    const warnings = [];
    const streams = isObj(S.card.capabilities) && S.card.capabilities.streaming === true;
    for (const method of ['SendMessage', ...(streams ? ['SendStreamingMessage'] : [])]) {
      const params = sendParams(S.greeting, { taskId: randomUUID(), returnImmediately: method === 'SendMessage' });
      for (const round of [1, 2]) {
        let event = null;
        let r = method === 'SendMessage' ? await rpc(ctx, S.iface, method, params) : await rpcStream(ctx, S.iface, method, params, {
          timeoutMs: ctx.reqMs, onEvent: (e, end) => { event = event || e; end(); },
        });
        if (r.kind === 'stream') r = event || { kind: 'transport', error: 'network', detail: 'the event stream was empty' };
        const what = `${method} for a task that does not exist${round === 2 ? ', sent again with the same messageId' : ''}`;
        if (r.kind === 'transport') return fail(describeHttpError(ctx, r, what));
        if (r.kind === 'result') {
          if (round === 1) warnings.push(`${what} was accepted. Section 3.4.2 asks for -32001 (unknown task)`);
          const t = isObj(r.result) && isObj(r.result.task) ? r.result.task : null;
          if (t && isStr(t.id)) await S.cancelTask(t.id);
          break;
        }
      }
    }
    return pass(`a refused message that is sent again gets an answer${streams ? ', also when it is streamed' : ''}`, { warnings });
  });

  return impls;
}
