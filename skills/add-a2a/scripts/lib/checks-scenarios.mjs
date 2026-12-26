// The checks that take their messages and facts from the scenario file.

import { randomUUID } from 'node:crypto';
import { CONCURRENT_SENDS, FINAL_STATES, KINDS, KIND_CHECK, STOP_STATES, wireName } from './constants.mjs';
import { firstFew, isStr, leakInAnswer } from './text.mjs';
import { expectProblem, getTask, observe, pollTask, rpc, saidTwice, send } from './a2a.mjs';
import { CANCEL_GOES_ON, cancelSentences, isOnlyYes, isWaiting as waits, saysCancelGoesOn } from './jobs.mjs';
import { fail, notApplicable, notRun, pass, passLimited } from './results.mjs';

export function buildScenarioImpls(S) {
  const ctx = S.ctx;

  S.scenarioGate = (sc) => {
    if (!sc.sideEffects) return null;
    if (!S.opts.allowSideEffects) return 'it has side effects. Run again with --allow-side-effects and use a test account';
    if (!isStr(sc.testAccount)) return 'it has side effects and names no testAccount';
    return null;
  };

  // The failure when an answer does not meet `expect`, or null. A broken answer is a matter of A2A, not of the scenario.
  const unmet = (expect, r, { before = '', after = '' } = {}) => {
    const p = expectProblem(ctx, expect, r.obs);
    if (!p) return null;
    const protocol = (!r.obs.ok && !r.obs.late) || r.obs.shapeProblems.length > 0;
    return fail(before + p + after, protocol ? { rule: 'spec', hint: 'The answer is not valid A2A. Fix that first; what the scenario is about comes after it.' } : {});
  };
  // The warning for an answer that the caller gets twice in one text, as a list.
  const twiceWarning = (name, expect, obs) => (obs.state === 'completed' && saidTwice(obs, expect ? [...expect.contains, ...expect.containsAny] : [])
    ? [`${name}: the answer holds the same text twice, one after the other: "${ctx.safe(obs.text, 100)}". Look for a place that adds the full answer to the pieces that were already sent`] : []);

  // The warning for a question or a failure text that shows a path of the server, or a stack trace, as a list.
  const leakWarning = (sc, obs, what) => {
    const given = [...(sc.before || []), sc].flatMap((x) => x.message.map((p) => p.text || '')).join('\n');
    const leak = leakInAnswer(obs.text, given);
    return leak ? [`${sc.id}: ${what} shows ${leak.what}${leak.shown ? `: ${ctx.safe(leak.shown, 80)}` : ''}. Callers should not see how the server is set up. Take it out, or make the path relative`] : [];
  };

  // Sends a request ({ message, followUp }) and then its follow-up steps, each when the agent has answered the one before.
  // A step goes into the same task while the agent waits for the caller, else into the same conversation.
  // The steps stop when the agent has failed or refused: there is nothing left to answer. Returns the last answer, with
  //   stepProblem: a result, when a step went wrong; stepIn: where the last step was sent; lastSent: when.
  // A step with onlyIfAsked is left out when the agent did not ask.
  // o.stepIds: message ids of the steps. o.known: tasks that runs with the same message ids have been in. When such a
  // task comes back finished, its question has been answered already and no step is left to send.
  S.flow = flow;
  async function flow(req, { stepIds, known = new Set(), submitLast, ...o } = {}) {
    const steps = req.followUp || [];
    let lastSent = ctx.now();
    let r = await S.converse(req.message, { ...o, submitOnly: submitLast && steps.length === 0 });
    let stepIn = null;
    let asked = null; // the question the last step answered
    for (let i = 0; i < steps.length; i++) {
      const name = steps.length === 1 ? 'follow-up' : `follow-up ${i + 1} of ${steps.length}`;
      if (r.unfinished || !r.obs.ok || r.obs.shapeProblems.length || ['failed', 'canceled', 'rejected', 'error'].includes(r.obs.state)) break;
      const before = r.obs;
      const open = waits(before);
      if (!open && (steps[i].onlyIfAsked || (before.task && known.has(before.task.id)))) break;
      if (open) known.add(before.task.id);
      asked = open ? before : null;
      stepIn = { taskId: open ? before.task.id : undefined, contextId: (before.task || before.message).contextId };
      lastSent = ctx.now();
      r = await S.converse(steps[i].message, { ...o, ...stepIn, was: open ? before : undefined, messageId: stepIds && stepIds[i], submitOnly: submitLast && i === steps.length - 1 });
      if (stepIds && open && r.obs.state === 'error') {
        // A repeated answer may reach a task that has already ended, and an ended task takes no more messages (section 3.1.1).
        const settled = S.settledSince(lastSent, before);
        const p = await pollTask(ctx, S.iface, before.task.id, S.limits().totalSeconds, settled, { credentials: o.credentials });
        if (p.obs && !p.timedOut) r = { ...r, obs: p.obs };
      }
      if (open && r.obs.task && r.obs.task.id !== before.task.id) return { ...r, stepProblem: fail(`${name}: the reply belongs to a different task. Continue the same task, do not start a new one`) };
      if (open && r.obs.message) return { ...r, stepProblem: fail(`${name}: the reply is a message, not the task that asked for input. Answer in the same task`) };
      if (open && r.obs.task && isStr(before.task.contextId) && isStr(r.obs.task.contextId) && r.obs.task.contextId !== before.task.contextId) return { ...r, stepProblem: fail(`${name}: the reply has a different contextId`) };
      if (steps[i].expect) {
        const u = unmet(steps[i].expect, r, { before: `${name}: ` });
        if (u) return { ...r, stepProblem: u };
      }
    }
    return { ...r, stepIn, lastSent, asked };
  }
  // The failure of a flow, or null: a step that went wrong, or an end that does not meet `expect`.
  const flowProblem = (expect, r, text = {}) => (r.stepProblem ? { ...r.stepProblem, message: (text.before || '') + r.stepProblem.message + (text.after || '') } : unmet(expect, r, text));

  // Asks with polling, unless the scenario itself expects an unfinished state.
  const ask = (sc, o = {}) => flow(sc, { metadata: sc.metadata, submitLast: !sc.expect.states.some((x) => STOP_STATES.has(x) || x === 'error'), ...o });
  const judgeFlow = (sc, r) => flowProblem(sc.expect, r) || pass(`ok (state "${r.obs.state}")`);

  // Behaviour is asked with a plain send, as a simple caller does. All other kinds use returnImmediately and GetTask.
  // So a run tries both ways on real work.
  const plainSend = async (req, o) => {
    const r = await flow(req, { ...o, blocking: true });
    if (r.unfinished) r.problem = fail(`a plain send (without returnImmediately) came back with "${wireName(r.obs.state)}". The A2A 1.0 specification (section 3.2.2) requires it to wait until the task is final or needs the caller`, { rule: 'spec' });
    return r;
  };

  async function behaviour(sc) {
    if (sc.turns) return conversation(sc);
    const started = ctx.now();
    const r = await plainSend(sc, { metadata: sc.metadata });
    S.took.set(sc.id, ctx.now() - (r.lastSent ?? started));
    S.whole.set(sc.id, ctx.now() - started);
    S.texts.set(sc.id, r.obs.text);
    if (r.problem && !sc.expect.states.includes(r.obs.state)) return r.problem;
    const res = judgeFlow(sc, r);
    return res.state === 'pass' ? { ...res, warnings: twiceWarning(sc.id, sc.expect, r.obs) } : res;
  }

  async function conversation(sc) {
    let contextId;
    let open = null; // the last answer, when its task still waits for the caller
    const rounds = []; // see S.talks
    const warnings = [];
    for (let i = 0; i < sc.turns.length; i++) {
      const t = sc.turns[i];
      const name = `turn ${i + 1} of ${sc.turns.length}`;
      const started = ctx.now();
      const r = await plainSend(t, { metadata: sc.metadata, contextId, taskId: open ? open.task.id : undefined, was: open || undefined });
      if (r.problem) return { ...r.problem, message: `${name}: ${r.problem.message}` };
      const got = (r.obs.task || r.obs.message || {}).contextId;
      if (i > 0 && isStr(got) && got !== contextId) return fail(`${name}: the tester sent the contextId of turn 1, but the answer has another one. An agent must not replace a caller's contextId (section 3.4.1)`, { rule: 'spec', hint: 'Keep the contextId the caller sent, and look up the conversation under it.' });
      const u = unmet(t.expect, r, { before: `${name}: ` });
      if (u) return u;
      if (i === 0) {
        if (!isStr(got)) return fail(`${name}: the answer has no contextId, so a caller cannot continue the conversation`, { rule: 'spec', hint: 'Put a contextId into every task and every message you return, and keep the conversation under that id.' });
        contextId = got;
      }
      if (open) {
        const round = rounds.at(-1);
        round.followUp.push({ message: t.message, onlyIfAsked: true });
        Object.assign(round, { expect: t.expect, took: round.took + ctx.now() - started, text: r.obs.text });
      } else rounds.push({ message: t.message, followUp: [], expect: t.expect, took: ctx.now() - started, text: r.obs.text });
      warnings.push(...twiceWarning(`${sc.id}, ${name}`, t.expect, r.obs));
      open = waits(r.obs) ? r.obs : null;
    }
    S.talks.set(sc.id, { contextId, rounds });
    // Without a message of its own: the last request of the conversation, with the answers to the questions it brings.
    const again = sc.freshContext.message ? sc.freshContext : rounds.at(-1);
    const f = await plainSend({ message: again.message, followUp: again.followUp }, { metadata: sc.metadata });
    if (f.problem) return f.problem;
    if (f.stepProblem) return f.stepProblem;
    const got = (f.obs.task || f.obs.message || {}).contextId;
    if (isStr(got) && got === contextId) return fail('a message without a contextId was put into the earlier conversation. Give each new conversation its own contextId');
    const u = unmet(sc.freshContext.expect, f, { before: 'the last message in a new conversation: ', after: '. The agent must not know the earlier conversation there' });
    if (u) return u;
    const notes = isOnlyYes(again.message) ? [`${sc.id}: in the new conversation the tester sent only "${ctx.safe(again.message[0].text, 40)}", which asks for nothing. So it was not seen whether a new conversation knows the earlier one. Give freshContext a message that asks for the fact, and followUp if the agent asks first`] : [];
    return pass(`${sc.turns.length} turns in one conversation, and a new conversation gave the expected answer`, { warnings, notes });
  }

  // `expect` is the question here. The follow-up steps say what comes after it.
  async function needsInput(sc) {
    const first = await S.raise(sc);
    if (!first.raw) return fail(first.obs.problem);
    const u = unmet(sc.expect, first);
    if (u) return u;
    if (!first.obs.task) return fail('the first answer was a message, so there is no task to continue');
    return { ...await S.answerQuestion(sc, first.obs), warnings: leakWarning(sc, first.obs, 'the question') };
  }
  // Sends the follow-up steps to a task that waits, seen as `asked`.
  S.answerQuestion = async (sc, asked) => {
    let was = asked;
    for (let i = 0; i < sc.followUp.length; i++) {
      const step = sc.followUp[i];
      const name = sc.followUp.length === 1 ? 'follow-up' : `follow-up ${i + 1} of ${sc.followUp.length}`;
      const { id, contextId } = asked.task;
      const r = await S.converse(step.message, { taskId: id, contextId, was });
      const u2 = step.expect ? unmet(step.expect, r, { before: `${name}: ` }) : !waits(r.obs) ? fail(`${name}: ${r.obs.ok ? `the task ended "${wireName(r.obs.state)}", but more steps follow` : r.obs.problem}`) : null;
      if (u2) return u2;
      const t = r.obs.task;
      if (!t) return fail(`${name}: the reply is a message, not the task that asked for input. Answer in the same task`);
      if (t.id !== id) return fail(`${name}: the reply belongs to a different task. Continue the same task, do not start a new one`);
      if (isStr(contextId) && isStr(t.contextId) && t.contextId !== contextId) return fail(`${name}: the reply has a different contextId`);
      was = r.obs;
    }
    return pass('asked, then continued with the same taskId and contextId');
  };

  // Did two sends with one messageId get the same thing? Null, or why not.
  const differs = (a, b, name) => {
    if (a.task && b.task) return a.task.id === b.task.id ? null : `${name} with the same messageId got a new task. Return the task of the first send for a repeated messageId`;
    if (a.message && b.message) return a.text === b.text ? null : `${name} with the same messageId got a different answer. Return the same answer for a repeated messageId`;
    return `one send got a task and ${name} a message, or the other way round. A repeated messageId must get the same answer`;
  };
  const newIds = (sc) => ({ messageId: randomUUID(), stepIds: sc.followUp.map(() => randomUUID()), known: new Set() });

  // Runs the scenario again with the message ids of a run that ended with `first`, as a caller does that got no answer.
  async function repeat(sc, ids, first) {
    if (first.obs.task) ids.known.add(first.obs.task.id);
    const r = await ask(sc, ids);
    // The agent gave the finished task back at once. Repeat the last step too: it is the one that lets the work start.
    if (first.stepIn && !r.stepIn) await S.converse(sc.followUp.at(-1).message, { metadata: sc.metadata, ...first.stepIn, messageId: ids.stepIds.at(-1) });
    return r;
  }
  async function burstOf(sc) {
    await ctx.room(CONCURRENT_SENDS * (1 + sc.followUp.length));
    const ids = newIds(sc);
    const all = await Promise.all(Array.from({ length: CONCURRENT_SENDS }, () => ask(sc, ids)));
    for (let i = 0; i < all.length; i++) {
      const p = flowProblem(sc.expect, all[i], { before: `concurrent send ${i + 1} of ${CONCURRENT_SENDS} (same messageId, same moment): ` });
      if (p) return { problem: p };
    }
    return { all };
  }

  // Nothing to count: the agent has no lasting effects, or no request that shows how many there are. Then a repeat must
  // get back the same task (or, for a message answer, the same text). The simultaneous repeat is only for an agent with
  // effects: elsewhere a repeat is only a cost, and eight model calls to prove that would be another one.
  async function duplicateWithoutCount(sc) {
    const ids = newIds(sc);
    const a = await ask(sc, ids);
    const pa = flowProblem(sc.expect, a, { before: 'first send: ' });
    if (pa) return pa;
    const b = await repeat(sc, ids, a);
    const pb = flowProblem(sc.expect, b, { before: 'second send (same messageId): ' });
    if (pb) return pb;
    const d = differs(a.obs, b.obs, 'the second send');
    if (d) return fail(d);
    const same = a.obs.task ? 'task' : 'answer';
    if (S.noSideEffects) {
      return passLimited(
        `a repeated messageId got the same ${same}. Effects were not counted, because the scenario file says the agent has no side effects`,
        { note: `${sc.id}: effects were not counted. The scenario file says the agent has no side effects (${ctx.safe(S.noSideEffects, 200)}). Only checked that a repeated messageId gets the same task or answer` },
      );
    }
    const { all, problem } = await burstOf(sc);
    if (problem) return problem;
    for (let i = 1; i < all.length; i++) {
      const x = differs(all[0].obs, all[i].obs, `send ${i + 1} of ${CONCURRENT_SENDS} at the same moment`);
      if (x) return fail(x);
    }
    return passLimited(
      `a repeated messageId got the same ${same}, one after the other and for ${CONCURRENT_SENDS} sends at the same moment. Effects were not counted, because the scenario has no probe`,
      { note: `${sc.id}: effects were not counted, because the scenario has no probe. The agent gave the same ${same} back for a repeated messageId, but the tester did not see whether the work was done twice. Look at the test account once by hand: this scenario should leave at most two effects there, or one if the agent itself ignores an equal request. More means repeated work` },
    );
  }

  async function duplicate(sc) {
    if (S.noSideEffects || !sc.probe) return duplicateWithoutCount(sc);
    const probe = () => flow(sc.probe);
    // Once without a credential: it was refused in kit.auth-required, and the probe now shows that no work was done either.
    let refusedFirst = '';
    if (S.authEnforced) {
      const { raw } = await send(ctx, S.iface, sc.message, { metadata: sc.metadata, credentials: [], returnImmediately: true });
      if (raw.kind !== 'result') refusedFirst = '. The tester also sent this message once without a credential. The agent refused it, but if the count is one too high, it did the work all the same';
    }
    const ids = newIds(sc);
    const a = await ask(sc, ids);
    const pa = flowProblem(sc.expect, a, { before: 'first send: ' });
    if (pa) return pa;
    const pb = flowProblem(sc.expect, await repeat(sc, ids, a), { before: 'second send (same messageId): ' });
    if (pb) return pb;
    const pp = flowProblem(sc.probe.expect, await probe(), { before: 'probe: ', after: refusedFirst });
    if (pp) return pp;
    const pc = flowProblem(sc.expect, await ask(sc), { before: 'third send (same text, new messageId): ' });
    if (pc) return pc;
    const pq = flowProblem(sc.probe.expectAfterNewMessageId, await probe(), { before: 'probe after the same text with a new messageId (it is a new request and needs its own effect): ' });
    if (pq) return pq;
    // Concurrent repeat: one fresh messageId, sent CONCURRENT_SENDS times at the same moment.
    // Exactly one more effect must happen. Every reply must meet `expect`, and the probe is asked
    // twice, with a pause between, so an effect that lands late is seen too.
    const { problem } = await burstOf(sc);
    if (problem) return problem;
    for (let round = 1; round <= 2; round++) {
      if (round === 2) await ctx.sleep(ctx.limits.concurrentRecheckMs);
      const pz = flowProblem(sc.probe.expectAfterConcurrent, await probe(), { before: `probe after ${CONCURRENT_SENDS} sends with the same messageId at the same moment (exactly one more effect is allowed${round === 2 ? ', checked again after a pause' : ''}): ` });
      if (pz) return pz;
    }
    return pass(`the same messageId gave one effect when sent twice in a row and when sent ${CONCURRENT_SENDS} times at the same moment, and the same text with a new messageId gave a separate effect. A restart was not tested`);
  }

  // Some SDKs let a plain send wait for a fixed time only, such as 30 seconds. A plain repeat of the running message shows
  // that without more work: the agent gives repeats the same task (kit.repeat-mode). Returns a failure, or null.
  async function plainTwin(sc, messageId, asking) {
    let over = false;
    asking.finally(() => { over = true; }).catch(() => {});
    for (const end = ctx.now() + ctx.limits.heldSendSeconds * 1000; !over && ctx.now() < end;) await ctx.sleep(ctx.limits.pollIntervalMs);
    if (over) return null;
    const from = ctx.now();
    const { obs } = await send(ctx, S.iface, sc.message, { metadata: sc.metadata, messageId, timeoutMs: S.limits().totalSeconds * 1000 });
    if (!obs.task || STOP_STATES.has(obs.state)) return null;
    return fail(`a plain send (without returnImmediately) came back with "${wireName(obs.state)}" after ${((ctx.now() - from) / 1000).toFixed(1)} seconds, while the job was still running. It must wait until the task is final or needs the caller. Look for a time limit in the SDK or the server`, { rule: 'spec', hint: 'Raise or remove the limit on how long a plain send waits. Some SDKs have a default, such as 30 seconds.' });
  }

  async function longRunning(sc) {
    const started = ctx.now();
    const messageId = randomUUID();
    const asking = ask(sc, { messageId });
    const twin = S.repeatWaits && !sc.followUp.length ? plainTwin(sc, messageId, asking) : null;
    const r = await asking;
    const took = ctx.now() - started;
    S.excludedMs += took;
    S.took.set(sc.id, ctx.now() - (r.lastSent ?? started));
    S.whole.set(sc.id, took);
    const early = await twin;
    const res = judgeFlow(sc, r);
    if (res.state === 'pass' && early) return early;
    // What a pass did not show belongs under limitations.
    res.notes = [];
    if (res.state === 'pass' && r.obs.state !== 'completed') {
      res.notes.push(`${sc.id}: the job ended "${wireName(r.obs.state)}", which the scenario allows. So the run did not show that the agent's longest job can succeed`);
    }
    if (res.state === 'pass' && took / 1000 < ctx.limits.timeLimitExerciseSeconds) {
      res.notes.push(`${sc.id}: the agent answered in ${(took / 1000).toFixed(1)} s, so the time limit was not exercised. Use a message for the agent's longest real job, or mark long-running not applicable if every job is quick`);
    }
    if (r.held && r.obs.task) res.warning = `${sc.id}: the agent held a call with returnImmediately for ${(r.submitMs / 1000).toFixed(1)} seconds. Section 3.2.2 asks it to return the task at once, and callers with a short time limit will give up`;
    return res;
  }

  // --work-count around a cancel. before: the number before the job was sent. atCancel: right before CancelTask. after: when the
  // task was cancelled. end: when the tester stopped watching. Returns { state: 'fail' | 'limited' | 'ok' | 'blind', text }.
  function judgeWork({ before, atCancel, after, end }) {
    const bad = [before, atCancel, after, end].find((x) => x.problem);
    if (bad) return { state: 'blind', text: `the work count could not be used: ${bad.problem}` };
    const more = end.n - after.n;
    const range = `from ${after.n} to ${end.n}`;
    if (more < 0) return { state: 'blind', text: `the work count went down ${range}, so it says nothing` };
    if (more > 1) return { state: 'fail', text: `after the cancel the work went on: the work count rose ${range}` };
    if (more === 1) return { state: 'limited', text: `after the cancel the work count still rose ${range}. The step that was running was not stopped and ran to its end, but no more work was counted. If the job had no further step, this does not show whether one would have begun` };
    if (atCancel.n === before.n) return { state: 'blind', text: `the work count stayed at ${end.n} while the job ran, so it does not see this work, or the cancel came before the first call. In that case set cancelAfterSeconds in the scenario, so that the job is past its first call` };
    return { state: 'ok', text: `the work count stayed at ${end.n} after it` };
  }

  async function cancel(sc) {
    const before = ctx.workCountUrl && sc.cancelAt === 'working' ? await S.steadyWorkCount() : null;
    const r = await flow(sc, { metadata: sc.metadata, submitLast: true });
    if (r.stepProblem) return r.stepProblem;
    const { obs } = r;
    const ran = () => `${((ctx.now() - r.lastSent) / 1000).toFixed(1)} s`;
    const over = (state, o) => (['failed', 'rejected'].includes(state)
      ? fail(`the job ended "${state}" by itself ${ran()} after the message was sent, before the tester wanted to cancel it${o.text ? `: "${ctx.safe(o.text, 160)}"` : ''}. Find out why it failed`, { hint: 'The job of the cancel scenario failed on its own. Look for the cause in the log of the agent, then run the tester again.' })
      : fail(`the task was already "${state}" when the tester wanted to cancel it, ${ran()} after the message was sent. So nothing was cancelled. Use a message for a slower job${sc.cancelAt === 'working' ? ', or a smaller cancelAfterSeconds' : ''}`));
    if (!obs.ok) return fail(obs.problem);
    if (obs.state === 'error') return fail(`SendMessage: JSON-RPC error ${obs.rpcError.code} (${ctx.safe(obs.rpcError.message, 80)}), so there was no task to cancel`);
    if (obs.shapeProblems.length) return fail(`the reply is not a valid A2A result (${firstFew(obs.shapeProblems)})`);
    if (!obs.task) return fail('the agent answered with a message, so there was no running task to cancel');
    if (FINAL_STATES.has(obs.state)) return over(obs.state, obs);
    const id = obs.task.id;
    const notes = [];

    // A cancel that comes before the work has begun proves nothing. Wait until the agent works, or asks.
    const asked = S.settledSince(r.lastSent, r.stepIn && r.stepIn.taskId ? r.asked : undefined);
    const begun = (o) => FINAL_STATES.has(o.state) || (sc.cancelAt === 'working' && o.state === 'working') || (STOP_STATES.has(o.state) && asked(o));
    const lim = S.limits();
    let now = begun(obs) ? { obs } : await pollTask(ctx, S.iface, id, sc.cancelAt === 'working' ? Math.min(ctx.limits.cancelStartSeconds, lim.totalSeconds) : lim.totalSeconds, begun);
    if (now.problem) return fail(now.problem, { rule: 'spec' });
    if (now.timedOut && sc.cancelAt === 'input-required') return fail(`the task did not ask for input within ${lim.totalSeconds} seconds. It is "${wireName(now.obs.state)}". ${lim.totalText}`);
    if (now.timedOut) notes.push(`${sc.id}: the task never showed TASK_STATE_WORKING, so it was cancelled as "${wireName(now.obs.state)}". The agent may not have begun the work`);
    else if (!FINAL_STATES.has(now.obs.state)) {
      const wait = sc.cancelAfterSeconds ?? (now.obs.state === 'working' ? ctx.limits.cancelAfterSeconds : 0);
      if (wait > 0) {
        await ctx.sleep(wait * 1000);
        now = await getTask(ctx, S.iface, id);
        if (!now.obs.task) return fail(`GetTask could not read the running task: ${now.obs.problem || firstFew(now.obs.shapeProblems) || ctx.safe(now.obs.text, 80)}`, { rule: 'spec' });
      }
    }
    if (FINAL_STATES.has(now.obs.state)) return over(now.obs.state, now.obs);
    const parked = STOP_STATES.has(now.obs.state);
    if (parked && sc.cancelAt === 'working') notes.push(`${sc.id}: the task was waiting for the caller when it was cancelled, so stopping running work was not shown. If the agent asks for approval first, answer it with followUp`);
    const when = parked ? `while it waited for the caller, ${ran()} after the message was sent` : `after it had run for ${ran()}`;
    const count = before && !parked ? { before, atCancel: await S.workCount() } : null;
    const cancelled = ctx.now();
    const co = observe(ctx, await rpc(ctx, S.iface, 'CancelTask', { id }), { wrapped: false, what: 'CancelTask' });
    if (!co.ok) return fail(co.problem);
    const warnings = S.slowCancel(ctx.now() - cancelled);
    if (co.state === 'error') return fail(`CancelTask: JSON-RPC error ${co.rpcError.code} (${ctx.safe(co.rpcError.message, 80)})${co.rpcError.code === -32002 ? '. A2A allows this answer when work cannot be stopped, but then the scenario file must not claim that it can: mark cancel not applicable with that reason' : ''}`);
    if (co.shapeProblems.length) return fail(`CancelTask: ${firstFew(co.shapeProblems)}`);
    if (co.state !== 'canceled') {
      // The cancel may take a moment. A task that still waits for input has not been cancelled yet.
      const p = await pollTask(ctx, S.iface, id, ctx.limits.cancelWaitSeconds, (o) => FINAL_STATES.has(o.state));
      if (p.problem) return fail(p.problem);
      if (p.obs.state !== 'canceled') return fail(`after CancelTask the task is "${p.obs.state}", not canceled${p.timedOut ? ` (the tester waited ${ctx.limits.cancelWaitSeconds} seconds)` : ''}`);
    }
    if (count) count.after = await S.workCount();
    // Keep watching. A task that flips back to another state later was not really cancelled.
    const settleMs = (sc.settleSeconds ?? ctx.limits.cancelSettleSeconds) * 1000;
    const end = ctx.now() + settleMs;
    for (;;) {
      const { obs: again } = await getTask(ctx, S.iface, id);
      if (co.state === 'canceled' && again.state === 'error' && again.rpcError.code === -32001) {
        // Section 3.3.1 allows an agent to forget a task once it is cancelled.
        notes.push(`${sc.id}: the agent removed the task after the cancel, which A2A allows. So the tester could not watch it, and a caller who asks later gets "unknown task"`);
        if (end > ctx.now()) await ctx.sleep(end - ctx.now());
        break;
      }
      if (!again.ok || again.state === 'error' || again.shapeProblems.length) return fail('the cancelled task can no longer be read');
      if (again.state !== 'canceled') return fail(`the task changed to "${again.state}" after it was cancelled`);
      const left = end - ctx.now();
      if (left <= 0) break;
      await ctx.sleep(Math.min(ctx.limits.pollIntervalMs, left));
    }
    const work = count && judgeWork({ ...count, end: await S.workCount() });
    // Work that goes on is a failure, unless the card tells callers so. Then the tester says it too, and no more.
    const told = saysCancelGoesOn(S.card);
    const [spoken] = cancelSentences(S.card);
    const SAY = `If it really cannot be stopped, say so in the description of the card: "${CANCEL_GOES_ON}"${spoken && !told ? ` The card speaks of a cancel, but the tester does not find this in it: "${ctx.safe(spoken, 120)}"` : ''}`;
    const wentOn = (what, problem) => {
      if (!told) return { ...problem, hint: `The task is cancelled, but the agent goes on and costs money or changes things. Stop the work itself: abort the model call, end the process, and check for the cancel before each step and each retry. ${SAY}. The result is then LIMITED` };
      return passLimited(`the task was cancelled ${when}, but the work was not stopped, as the card says: ${what}`, { notes: [...notes, `${sc.id}: a cancel does not stop the work of this agent, and the card says so. ${what}`], warnings: [...warnings, `${sc.id}: ${what}. TASK_STATE_CANCELED does not mean here that nothing more happens`] });
    };
    if (work && work.state === 'fail') { const what = `${work.text} within ${settleMs / 1000} s`; return wentOn(what, fail(`${what}, although the task says TASK_STATE_CANCELED`)); }
    if (work && work.state === 'blind') notes.push(`${sc.id}: ${work.text}`);
    if (work && work.state === 'limited') {
      notes.push(`${sc.id}: ${work.text}`);
      if (!told) warnings.push(`${sc.id}: ${work.text}. ${SAY}`);
    }
    if (work && work.state === 'ok' && !sc.probe) notes.push(`${sc.id}: the work count sees only what passes the counter. A command or a tool that was running at the cancel is not seen; a probe would show its effect`);
    const calls = 'Whether other work, such as calls to a model, went on was not counted (--work-count)';
    if (sc.probe) {
      const p = await flow(sc.probe);
      const pp = flowProblem(sc.probe.expect, p, { before: 'probe after the cancel: ' });
      // Only an answer that shows something else than expected means an effect. A probe that breaks is a failure of its own.
      if (pp) return !p.stepProblem && p.obs.ok && sc.probe.expect.states.includes(p.obs.state) ? wentOn(pp.message, pp) : pp;
      if (!work && !parked) notes.push(`${sc.id}: the probe showed no later effect. ${calls}`);
      return (work && work.state === 'limited' ? passLimited : pass)(`the task was cancelled ${when}, stayed cancelled for ${settleMs / 1000} s and the probe shows no later effect${work && work.state !== 'blind' ? `; ${work.text}` : ''}`, { notes, warnings });
    }
    if (work && work.state === 'ok') return pass(`the task was cancelled ${when}, stayed cancelled for ${settleMs / 1000} s, and ${work.text}`, { notes, warnings });
    if (work && work.state === 'limited') return passLimited(`the task was cancelled ${when}, and stayed cancelled for ${settleMs / 1000} s; ${work.text}`, { notes, warnings });
    if (parked) {
      notes.push(`${sc.id}: only the task state was checked. The task was waiting for an answer, so no work was running that a count could show`);
      return passLimited(`the task was cancelled ${when}, and stayed cancelled for ${settleMs / 1000} s. Only the task state was seen`, { notes, warnings });
    }
    notes.push(`${sc.id}: only the task state was checked. No probe was given, so the tester did not check whether the work stopped or left an effect later${work ? '' : `. ${calls}`}`);
    return passLimited(`the task was cancelled ${when}, and stayed cancelled for ${settleMs / 1000} s. No probe was given, so whether the work stopped was not seen`, { notes, warnings });
  }

  const nonInteractive = async (sc) => {
    const key = S.platform && S.platform.nonInteractiveKey;
    const at = await S.leadIn(sc);
    if (at.why) return fail(at.why);
    return judgeFlow(sc, await ask(sc, { ...at, ...(key ? { requestMetadata: { [key]: true } } : {}) }));
  };

  // A rejected task, or an error that JSON-RPC or A2A has for a request: nothing in the agent has failed.
  const isRefusal = (state, code) => state === 'rejected' || (state === 'error' && ([-32700, -32600, -32601, -32602].includes(code) || (code <= -32001 && code >= -32009)));
  const failure = async (sc) => {
    const r = await ask(sc);
    const res = judgeFlow(sc, r);
    if (res.state === 'pass') { res.warnings = leakWarning(sc, r.obs, 'the text of the failure'); S.failedAs.set(sc.id, r.obs.state); res.refused = isRefusal(r.obs.state, r.obs.rpcError && r.obs.rpcError.code) && (r.obs.rpcError ? String(r.obs.rpcError.code) : wireName(r.obs.state)); }
    return res;
  };

  const run = {
    failure,
    behaviour, 'needs-input': needsInput, 'non-interactive': nonInteractive, duplicate, 'long-running': longRunning, cancel,
  };

  // What a kind without a scenario means.
  const missing = (kind) => {
    if (!S.scenarioFileGiven) return notRun('no --scenarios file was given');
    if (kind === 'non-interactive' && !S.platform) return notApplicable('optional, and the scenario file has none');
    if (kind === 'duplicate' && S.noSideEffects) return notApplicable('optional for an agent without side effects, and the scenario file has none');
    return notRun(`the scenario file has no "${kind}" scenario${kind === 'duplicate' ? '. If the agent changes nothing outside itself, say so in noSideEffects; the check is then optional' : ''}`);
  };

  // An agent that never asks answers an ordinary request in the same way when nobody can answer. So any request will do.
  const plainRequest = () => S.requests('behaviour').find((s) => !s.sideEffects && !s.followUp.length);

  const impls = {};
  for (const kind of KINDS) {
    impls[KIND_CHECK[kind]] = async () => {
      if (S.notApplicable[kind]) return notApplicable(`marked not applicable: ${ctx.safe(S.notApplicable[kind], 200)}`);
      let list = S.scenarios.filter((s) => s.kind === kind);
      if (!list.length && kind === 'non-interactive' && S.platform && S.notApplicable['needs-input'] && plainRequest()) list = [plainRequest()];
      if (list.length === 0) return missing(kind);
      if (kind === 'non-interactive' && !S.platform && list.every((s) => !s.metadata)) return notApplicable('optional. A2A 1.0 has no standard way to say that the caller cannot answer questions, and the scenario names no metadata that says so');
      const g = S.gate();
      if (g) return g;
      const results = [];
      for (const sc of list) {
        const why = S.pastDeadline() ? S.deadlineText : S.scenarioGate(sc);
        if (why) { results.push({ id: sc.id, ...notRun(`scenario not run: ${why}`) }); continue; }
        let r;
        await ctx.room(12);
        try { r = await run[kind](sc); } catch (e) { r = fail(`the tester could not run the scenario (${ctx.safe(e && e.message, 80)})`); }
        if (sc.kind === kind && (r.state === 'pass' || r.state === 'pass_limited')) S.met.add(sc.id);
        if (kind === 'duplicate' && r.state === 'fail') S.repeatsWork = true;
        results.push({ id: sc.id, token: sc.token, ...r });
      }
      const failed = results.filter((r) => r.state === 'fail');
      const skipped = results.filter((r) => r.state === 'not_run');
      const limited = results.filter((r) => r.state === 'pass_limited');
      const summary = results.length === 1 ? results[0].message : `${results.length} scenarios passed`;
      const out = failed.length
        ? { ...failed[0], message: `${failed[0].id}: ${failed[0].message}` }
        : skipped.length ? notRun(`${skipped[0].id}: ${skipped[0].message}`)
          : limited.length ? passLimited(results.length === 1 ? summary : `${summary}; ${limited[0].id}: ${limited[0].message}`) : pass(summary);
      delete out.id; delete out.token; delete out.note; delete out.warning; delete out.refused;
      out.scenarios = results.map((r) => ({ id: r.id, token: r.token, state: r.state, message: r.message }));
      out.notes = results.flatMap((r) => [...(r.notes || []), ...(r.note ? [r.note] : [])]);
      out.warnings = results.flatMap((r) => [...(r.warnings || []), ...(r.warning ? [r.warning] : [])]);
      if (kind === 'failure' && out.state === 'pass' && results.every((r) => r.refused)) {
        const list = results.map((r) => `${r.id}: ${r.refused}`).join(', ');
        return { ...passLimited(`every failure scenario was refused (${list}). No failure of the agent's own work was seen`), scenarios: out.scenarios, warnings: out.warnings,
          notes: [...out.notes, `No failure inside the agent was seen, such as a model or a tool that does not work: every failure scenario was refused (${list}). Make the agent's own work fail once, in a scenario or by hand, and see that the task ends TASK_STATE_FAILED with the cause`] };
      }
      return out;
    };
  }
  return impls;
}
