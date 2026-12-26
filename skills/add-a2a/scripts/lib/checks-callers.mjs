// What real callers do: they hang up, use their own request ids, walk away from a question, send a text in pieces.

import { randomUUID } from 'node:crypto';
import { FINAL_STATES, wireName } from './constants.mjs';
import { isObj, isStr, wordsOf } from './text.mjs';
import { describeHttpError } from './http.mjs';
import { describeRpcFailure, expectProblem, getTask, holds, pollTask, rawPost, readRpc, rpc, says, send } from './a2a.mjs';
import { isRunning } from './jobs.mjs';
import { fail, notApplicable, notRun, pass } from './results.mjs';

const INTERNAL = -32603;

export function buildCallerImpls(S) {
  const ctx = S.ctx;
  const impls = {};
  const check = (id, fn) => { impls[id] = async () => S.gate() || fn(); };
  const cancel = (id) => S.cancelTask(id);
  const harmless = (kind) => S.usable(S.requests(kind)).filter((s) => !s.sideEffects);

  // ---------------------------------------------------------------- request ids

  // GetTask costs nothing. A task that exists shows the way of a result, an unknown one the way of an error.
  check('kit.request-id', async () => {
    const own = S.issuedTaskId && (await getTask(ctx, S.iface, S.issuedTaskId)).obs.task;
    const taskId = own ? own.id : randomUUID();
    const params = S.iface.tenant ? { id: taskId, tenant: S.iface.tenant } : { id: taskId };
    const ask = async (id) => {
      const r = await rawPost(ctx, S.iface, JSON.stringify({ jsonrpc: '2.0', id, method: 'GetTask', params }));
      if (r.error) return { problem: describeHttpError(ctx, r, `a request with the id ${JSON.stringify(id)}`) };
      const a = readRpc(r.status, r.text);
      if (!['result', 'error'].includes(a.kind)) return { problem: describeRpcFailure(ctx, a, `a request with the id ${JSON.stringify(id)}`) };
      return { got: JSON.parse(r.text).id, isError: a.kind === 'error' };
    };
    const wrong = [];
    const warnings = [];
    let always = null; // does an error for an ordinary id have a null id too?
    for (const id of [`kit-${randomUUID()}`, 0, Number.MAX_SAFE_INTEGER]) {
      const r = await ask(id);
      if (r.problem) return fail(r.problem);
      if (r.got === id) continue;
      if (r.got === null && r.isError) {
        always = always ?? (await ask(++ctx.rpcId)).got === null;
        if (always) { if (!warnings.length) warnings.push('an error has "id": null, whatever the id of the request was. JSON-RPC asks for the id of the request, and some clients drop an answer without it'); continue; }
      }
      wrong.push(`${JSON.stringify(id)} ${r.got === undefined ? 'was missing in the answer' : `came back as ${ctx.safe(JSON.stringify(r.got), 60)}`}`);
    }
    return wrong.length ? fail(`the id of a request must come back exactly as it was sent: ${wrong.join('; ')}. The caller cannot match the answer to its request`) : pass('a text, 0 and a large number came back as they were sent', { warnings });
  });

  // ---------------------------------------------------------------- two text parts

  // Two whole messages of the scenario file as the two parts, never a piece of one: "deploy --dry-run" without its end
  // could do harm in an agent that reads the first part only.
  check('kit.text-parts', async () => {
    const texts = (m) => m.filter((p) => typeof p.text === 'string').length;
    const written = S.scenarios.find((s) => s.kind === 'behaviour' && S.met.has(s.id) && [s, ...(s.turns || []), ...s.followUp].some((x) => x.message && texts(x.message) > 1));
    if (written) return pass(`the scenario ${written.id} sends more than one text part and got the expected answer`);
    const all = harmless('behaviour').filter((s) => S.met.has(s.id) && !s.followUp.length && !s.metadata && s.message.length === 1 && texts(s.message) === 1 && says(s.expect));
    const a = all[0];
    const b = a && all.find((s) => s !== a && JSON.stringify(s.expect) !== JSON.stringify(a.expect));
    if (!b) return notApplicable('it needs two behaviour scenarios without side effects and without followUp, each with one text as its message and a text in expect', S.scenarioFileGiven ? { note: 'Whether the agent reads every text part of a message was not tested. Write a behaviour scenario whose message has two text parts' } : {});
    const what = `a message with two text parts (the messages of ${a.id} and ${b.id})`;
    // Which of the two parts was answered: 'both', 'first', 'second' or 'neither'. Or the result of the check.
    const parts = (x, y) => [{ text: `${x.message[0].text}\n` }, y.message[0]];
    const ask = async (x, y, message = parts(x, y)) => {
      const { raw, obs } = await S.converse(message, { blocking: true });
      if (raw.kind === 'error') return pass(`the agent refused ${what} with ${raw.error.code}`, raw.error.code === INTERNAL ? { warning: `${what} was refused with ${INTERNAL} (internal error). Say what is wrong with the message, or read all parts` } : {});
      if (!obs.ok) return fail(obs.problem);
      const [one, two] = [holds(x.expect, obs.text), holds(y.expect, obs.text)];
      // A word that only the unanswered part has shows that it was read.
      const [mine, other] = one ? [x, y] : [y, x];
      const known = wordsOf(mine.message[0].text);
      if (one !== two && [...wordsOf(other.message[0].text)].some((w) => !known.has(w) && wordsOf(obs.text).has(w))) return { found: 'neither' };
      return { found: one && two ? 'both' : one ? 'first' : two ? 'second' : 'neither', text: obs.text };
    };
    const r = await ask(a, b);
    if (r.state) return r;
    if (r.found === 'both') return pass(`the answer to ${what} holds both answers`);
    // A model may simply prefer one request. An agent that reads one part only answers the same place in either order.
    const turned = r.found === 'neither' ? r : await ask(b, a);
    if (turned.state) return turned;
    if (r.found !== 'neither' && turned.found === r.found) {
      // An agent that runs one rule for each message answers one text with both lines in the same way. Then nothing was dropped.
      const joined = await ask(a, b, [{ text: `${a.message[0].text}\n${b.message[0].text}` }]);
      if (joined.found === r.found) return notApplicable(`the agent answers only one request of a message, also when ${a.id} and ${b.id} come as two lines of one text`, { note: 'Whether the agent reads every text part of a message could not be seen. Write a behaviour scenario whose message has two text parts' });
      return fail(`the answer to ${what} holds only the one to the ${r.found} part, in either order: "${ctx.safe(r.text, 100)}". The agent seems to drop the other part. Look at how the text of a message is read`);
    }
    if (turned.found === 'both') return pass(`the answer to ${what} holds both answers`);
    return notApplicable(`the agent did not answer ${what} in a way that shows which parts it read`, { note: 'Whether the agent reads every text part of a message could not be seen. Write a behaviour scenario whose message has two text parts' });
  });

  // ---------------------------------------------------------------- a caller that hangs up

  // The ids of the caller's tasks, or null when the agent does not list them all on one page.
  const taskIds = async () => {
    const r = await rpc(ctx, S.iface, 'ListTasks', { pageSize: 100 });
    if (r.kind !== 'result' || !isObj(r.result) || !Array.isArray(r.result.tasks) || r.result.nextPageToken) return null;
    return new Set(r.result.tasks.filter((t) => isObj(t) && isStr(t.id)).map((t) => t.id));
  };

  // Null when the job was over before the tester could hang up.
  const hangUp = async (job) => {
    const messageId = randomUUID();
    // The message that starts the work. The steps before it, such as the request that the agent wants approved, are sent first.
    const last = await S.ready(job);
    if (last.problem) return null;
    const { metadata, taskId, contextId } = last;
    const before = await taskIds();
    const after = Math.min(job.took === undefined ? Infinity : job.took / 2, ctx.limits.hangUpSeconds * 1000);
    const cut = await send(ctx, S.iface, last.message, { messageId, metadata, taskId, contextId, timeoutMs: after });
    if (cut.raw.kind !== 'transport' || cut.raw.error !== 'timeout') {
      await S.stop(cut.obs);
      return null;
    }
    // The agent needs a moment to see that the connection is gone, as with a real caller who connects again.
    await ctx.sleep(ctx.limits.pollIntervalMs);
    const lim = S.limits();
    const total = job.took === undefined ? lim.totalSeconds : Math.min(lim.totalSeconds, Math.max(ctx.limits.patienceSeconds, 3 * job.took / 1000));
    const what = `the caller hung up after ${(after / 1000).toFixed(1)} s and sent the same message again (${job.id}). `;
    let r;
    let tries = 0;
    let mine = null;
    const work = async () => {
      const end = ctx.now() + (job.endless ? ctx.limits.heldSendSeconds : total) * 1000;
      for (;;) {
        tries++;
        const left = Math.max(1, (end - ctx.now()) / 1000);
        r = await S.converse(last.message, { messageId, metadata, taskId, contextId, was: last.was, submitOnly: job.endless, limits: { totalSeconds: left, submitSeconds: left, totalText: '', submitText: '' } });
        if (taskId && r.raw.kind === 'error' && r.raw.error.code !== INTERNAL) {
          // The repeated step belongs to a task that the caller knows. An agent may refuse it: the result is in the task.
          if (job.endless) { const { obs } = await getTask(ctx, S.iface, taskId); if (obs.task) r = { raw: { kind: 'result' }, obs }; break; }
          const p = await pollTask(ctx, S.iface, taskId, left, S.settledSince(ctx.now(), last.was));
          r = { raw: { kind: 'result' }, obs: p.problem ? { ...r.obs, ok: false, problem: p.problem } : p.timedOut ? { ...p.obs, ok: false, late: true } : p.obs };
          break;
        }
        // "Still busy with it" is a clear answer. Ask again until the work must be over.
        if (r.raw.kind !== 'error' || r.raw.error.code === INTERNAL || ctx.now() + ctx.limits.maxPollIntervalMs > end) break;
        await ctx.sleep(ctx.limits.maxPollIntervalMs);
      }
      const { raw, obs } = r;
      if (obs.task) mine = obs.task.id;
      if (raw.kind === 'error') {
        const code = `${raw.error.code} (${ctx.safe(raw.error.message, 80)})`;
        if (raw.error.code === INTERNAL) return fail(`${what}The repeat was answered with ${code}. The caller cannot get the result of its own request`);
        return job.endless ? pass(`after a hang-up the repeat was refused with ${code}`, { note: `${job.id}: after a hang-up the repeat was refused with ${raw.error.code}. Whether a later repeat gets the result was not seen` })
          : fail(`${what}The repeat was refused ${tries} times, the last time after ${Math.round(total)} seconds, with ${code}. The caller cannot get the result of its own request`);
      }
      if (raw.kind === 'transport' && raw.error === 'timeout') {
        return job.endless ? pass('after a hang-up the repeat waits', { note: `${job.id}: after a hang-up the repeat was held for more than ${ctx.limits.heldSendSeconds} seconds. Whether it gets the result was not seen` })
          : fail(`${what}The repeat got no answer within ${Math.round(total)} seconds`);
      }
      if (obs.late) return fail(`${what}It got a task that was still "${wireName(obs.state || 'working')}" ${Math.round(total)} seconds later${job.took === undefined ? '' : `, although the job takes ${(job.took / 1000).toFixed(1)} s`}. The work stopped with the connection, but nothing says so`);
      if (!obs.ok) return fail(what + obs.problem);
      if (obs.shapeProblems.length) return fail(`${what}The answer is not a valid A2A result (${obs.shapeProblems[0]})`, { rule: 'spec' });
      const other = job.expect && !job.endless ? expectProblem(ctx, job.expect, obs) : null;
      const lost = ['failed', 'canceled', 'rejected'].includes(obs.state) && obs.state !== job.state && (!job.expect || job.endless || other);
      if (lost) return pass(`after a hang-up the repeat got the task, "${wireName(obs.state)}"`, { warning: `${what}It got the task as "${wireName(obs.state)}"${obs.text ? ` ("${ctx.safe(obs.text, 80)}")` : ''}. The hang-up ended the work. Callers lose connections often, so let the work go on` });
      return pass(`after a hang-up the same message got ${obs.task ? 'its task' : 'its answer'}`, other ? { warning: `${what}The answer was not the one of the scenario: ${other}` } : {});
    };
    const verdict = await work();

    // Tasks that appeared since: one belongs to the message. Another one with the same message is the work done twice.
    const now = before && await taskIds();
    const again = [];
    for (const id of now || []) {
      if (before.has(id) || id === mine) continue;
      const { obs } = await getTask(ctx, S.iface, id);
      const history = obs.task && Array.isArray(obs.task.history) ? obs.task.history : [];
      if (history.some((m) => isObj(m) && m.messageId === messageId)) again.push(obs);
    }
    for (const o of again) if (!FINAL_STATES.has(o.state)) await cancel(o.task.id);
    if (r.obs.task && !FINAL_STATES.has(r.obs.state)) await cancel(r.obs.task.id);
    if (verdict.state === 'fail' || !mine || !again.length) return verdict;
    const twice = `${what}The agent began a second task for it. The first one is "${wireName(again[0].state)}"`;
    if (S.noSideEffects || S.repeatsWork) return { ...verdict, warnings: [...(verdict.warning ? [verdict.warning] : []), `${twice}. The work is done and paid twice`], warning: undefined };
    return fail(`${twice}. The work is done twice, and nobody gets the first result`);
  };

  check('kit.hang-up', async () => {
    const slow = (x) => x.took >= ctx.limits.runningJobMs;
    const timed = [
      { id: 'the test message', message: S.greeting, took: S.took.get('greeting'), state: S.final && S.final.state },
      ...harmless('behaviour').filter((s) => S.met.has(s.id)).map((s) => ({ ...s, took: S.took.get(s.id) })),
      ...harmless('long-running').filter((s) => S.met.has(s.id)).map((s) => ({ ...s, took: S.took.get(s.id) })),
    ].filter(slow).sort((x, y) => x.took - y.took);
    const endless = S.usable(S.stoppable()).map((s) => ({ ...s, endless: true }));
    // A cancel scenario costs a second of work, so it comes before a job that takes long.
    const quick = timed.filter((j) => j.took <= ctx.limits.patienceSeconds * 1000 / 3).slice(0, 2);
    const jobs = [...quick, ...endless.slice(0, 1), ...timed.filter((j) => !quick.includes(j)).slice(0, 1)];
    for (const job of jobs) {
      const started = ctx.now();
      const r = await hangUp(job);
      if (job.kind === 'long-running') S.excludedMs += ctx.now() - started;
      if (r) return r;
    }
    const NOTE = 'What a caller gets that hangs up and sends its message again was not tested';
    if (jobs.length) return notApplicable('no job was still running when the tester wanted to hang up', { note: `${NOTE}: every job was over too soon` });
    const kept = S.scenarios.filter((s) => s.sideEffects && slow({ took: S.took.get(s.id) })).map((s) => s.id);
    if (kept.length) return notApplicable(`the jobs that take long enough have side effects (${kept.join(', ')}), so the tester does not repeat them here`, { note: `${NOTE}: a cancel scenario for running work would make it possible` });
    return notApplicable('every answer comes too quickly to hang up before it', { note: `${NOTE}: no job takes long enough` });
  });

  // ---------------------------------------------------------------- a question nobody answers

  check('kit.open-question', async () => {
    const all = S.scenarios.filter((s) => s.kind === 'needs-input');
    if (!all.length) return notApplicable('it needs a needs-input scenario');
    const sc = all.find((s) => !S.scenarioGate(s));
    if (!sc) return notRun(`${all[0].id}: ${S.scenarioGate(all[0])}`);
    const first = await S.raise(sc);
    if (!first.obs.task || first.obs.state !== 'input-required') return notApplicable('the agent did not ask when the message was sent again', { note: `${sc.id}: sent once more, the message did not make the agent ask. So whether an open question blocks other callers was not tested` });
    const { id, contextId } = first.obs.task;
    const seconds = Math.min(S.limits().totalSeconds, Math.max(ctx.limits.patienceSeconds, 3 * (S.took.get('greeting') || 0) / 1000));
    const limits = { totalSeconds: seconds, submitSeconds: seconds, totalText: '', submitText: '' };
    const greet = async (o) => {
      const r = await S.converse(S.greeting, { limits, ...o });
      if (r.obs.task && !FINAL_STATES.has(r.obs.state) && r.obs.task.id !== id) await S.cancelTask(r.obs.task.id, o.credentials ? { credentials: o.credentials } : {});
      return r;
    };
    const warnings = [];
    let open = true;
    try {
      for (const [who, o] of [['another conversation', {}], ...(S.otherWorks ? [['another caller', { credentials: ctx.otherCredentials }]] : [])]) {
        const { raw, obs } = await greet(o);
        const what = `while the agent waited for an answer, the test message in ${who}`.replace('in another caller', 'of another caller');
        if (obs.late) return fail(`${what} got no result within ${Math.round(seconds)} seconds${S.took.has('greeting') ? `. Without the open question it took ${(S.took.get('greeting') / 1000).toFixed(1)} s` : ''}. A caller who asks and walks away then stops the agent for everybody`);
        if (!obs.ok) return fail(`${what}: ${obs.problem}`);
        if (raw.kind === 'error' && raw.error.code === INTERNAL) return fail(`${what} was answered with ${INTERNAL} (${ctx.safe(raw.error.message, 80)})`);
        if (obs.state !== S.final.state && ['error', 'failed', 'rejected', 'canceled'].includes(obs.state)) warnings.push(`${what} was refused ("${ctx.safe(obs.text || wireName(obs.state), 100)}"). A caller who asks and walks away then stops the agent for everybody. Serve others while a question is open, or give the question up after a short time`);
      }
      const { obs } = await getTask(ctx, S.iface, id);
      if (obs.state !== 'input-required') {
        open = false;
        const what = 'after a message in another conversation the task that asked';
        if (['failed', 'rejected', 'canceled'].includes(obs.state) && obs.text.trim()) warnings.push(`${what} was given up ("${ctx.safe(obs.text, 80)}"). Its caller can no longer answer`);
        else return fail(obs.task ? `${what} is "${wireName(obs.state)}". The message was taken as the answer to a question of somebody else` : `${what} can no longer be read (${obs.problem || ctx.safe(obs.text, 80)})`);
      }
      // In the same conversation the agent may refuse the message, take it as the answer, or give the question up. It must
      // only not say that it still waits when the question is gone. That needs the answer, so not with a side effect.
      if (open && isStr(contextId) && !sc.sideEffects) {
        await greet({ contextId });
        const now = await getTask(ctx, S.iface, id);
        open = now.obs.state === 'input-required';
        if (open) {
          const r = await S.answerQuestion(sc, now.obs);
          open = false;
          if (r.state === 'fail') warnings.push(`${sc.id}: a new message without a taskId came into the conversation while a question was open. The task still said TASK_STATE_INPUT_REQUIRED, but then its answer no longer worked: ${r.message}. Remember which task asked, not only which conversation`);
        }
      }
      return pass('an open question did not stop the agent', { warnings });
    } finally { if (open) await cancel(id); }
  });

  return impls;
}
