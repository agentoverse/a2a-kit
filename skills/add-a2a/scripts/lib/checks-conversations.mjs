// Conversations: messages at the same moment, in one and in different ones, the message after a cancel or a failure, and what
// a second caller can learn. They use the scenarios that passed in kit.behaviour.

import { FINAL_STATES, wireName } from './constants.mjs';
import { isStr, wordsOf } from './text.mjs';
import { describeRpcFailure, expectProblem, holds, pollTask, says } from './a2a.mjs';
import { isRunning, refusalOf, saysCancelGoesOn, saysClosed, saysGone } from './jobs.mjs';
import { fail, notApplicable, notRun, pass, passLimited } from './results.mjs';

const INTERNAL = -32603;
// Words that say nothing about what a request is about.
const COMMON = new Set(['please', 'with', 'this', 'that', 'your', 'have', 'from', 'what', 'which', 'when', 'then', 'there', 'about', 'after', 'answer', 'will', 'would', 'could', 'only', 'give', 'tell', 'write', 'show', 'long', 'slow']);
const NO_RULES = { contains: [], containsAny: [], matches: [] };
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const contextOf = (r) => (r.obs.task || r.obs.message || {}).contextId;

export function buildConversationImpls(S) {
  const ctx = S.ctx;
  const impls = {};
  const check = (id, fn) => { impls[id] = async () => S.gate() || fn(); };
  const quote = (r) => `"${ctx.safe(r.obs.ok ? r.obs.text || wireName(r.obs.state) : r.obs.problem, 100)}"`;
  // The runtime of the kit, and most agents, add a note at the end. So a long answer is quoted from its end.
  const quoteEnd = (r) => (r.obs.ok && r.obs.text.length > 100 ? `"...${ctx.safe(r.obs.text.slice(-100), 100)}"` : quote(r));
  // The conversations of the file that ran, each with its rounds (see S.talks).
  const talks = () => S.scenarios.filter((s) => S.talks.has(s.id) && S.met.has(s.id)).map((s) => ({ ...s, ...S.talks.get(s.id) }));
  const wholeOf = (x) => (x.message === S.greeting ? S.took.get('greeting') : S.whole.get(x.id)) || 0;
  // Did a message end in a state that the file allows for it?
  const asBefore = (x, r) => (x.expect ? x.expect.states.includes(r.obs.state) : r.obs.state === 'completed');
  // How long a quick message may take when something could hold it up.
  const patience = (ms) => { const s = Math.min(S.limits().totalSeconds, Math.max(ctx.limits.patienceSeconds, 3 * ms / 1000)); return { totalSeconds: s, submitSeconds: s, totalText: '', submitText: '' }; };

  // ---------------------------------------------------------------- two turns at the same moment

  // Sends the beginning of a conversation, then the round with the fact and one more message, then the last round.
  // how: 'fact first' or 'fact last' at the same moment, or 'one by one'. Returns { result } when there is nothing to judge,
  // else { last, refused }: the last answer, and how one of the two messages was refused.
  const talk = async (sc, extra, how) => {
    const { rounds } = sc;
    await ctx.room(2 * rounds.length + 3);
    const say = (x, contextId) => S.say({ message: x.message, followUp: x.followUp }, { metadata: x.metadata || sc.metadata, contextId });
    let contextId;
    for (const x of rounds.length > 2 ? rounds.slice(0, -2) : [extra]) {
      const r = await say(x, contextId);
      contextId = contextOf(r);
      if (!asBefore(x, r) || !isStr(contextId)) return { result: notApplicable(`the conversation did not begin as in kit.behaviour (${r.obs.ok ? wireName(r.obs.state) : r.obs.problem})`, { note: `${sc.id}: sent once more, the conversation did not begin as before. So two messages at the same moment were not tested` }) };
    }
    const fact = rounds.at(-2);
    let refused;
    if (how === 'one by one') for (const x of [fact, extra]) await say(x, contextId);
    else {
      const both = await Promise.all((how === 'fact first' ? [fact, extra] : [extra, fact]).map((x) => say(x, contextId)));
      const what = 'two messages at the same moment in one conversation';
      for (const r of both) {
        if (r.raw.kind === 'error' && r.raw.error.code === INTERNAL) return { result: fail(`${what}: ${describeRpcFailure(ctx, r.raw, 'SendMessage')}`) };
        if (!r.obs.ok && !refusalOf(ctx, r)) return { result: fail(`${what}: ${r.obs.problem}`) };
      }
      // An agent may refuse one of the two. When that was the fact, its caller sends it again.
      const told = both[how === 'fact first' ? 0 : 1];
      refused = both.map((r) => refusalOf(ctx, r) || (asBefore(fact, r) || r.obs.state === 'completed' ? null : quote(r))).find(Boolean);
      if (!asBefore(fact, told)) {
        const again = await say(fact, contextId);
        if (!asBefore(fact, again)) return { result: passLimited(`${what}: one ended ${quote(told)}`, { warning: `${sc.id}: ${what}: one was not done (${quote(told)}), and when it was sent again afterwards it got ${quote(again)}. A conversation must not stay blocked`, note: `${sc.id}: whether the agent still knows both messages was not seen` }) };
      }
    }
    return { last: await say(rounds.at(-1), contextId), refused };
  };

  check('kit.parallel-turns', async () => {
    const all = S.scenarios.filter((s) => s.turns);
    if (!all.length) return notApplicable('it needs a behaviour scenario with turns');
    const closed = all.find((s) => S.scenarioGate(s));
    const usable = talks().filter((s) => !S.scenarioGate(s));
    if (!usable.length) return closed ? notRun(`${closed.id}: ${S.scenarioGate(closed)}`) : notRun(`${all[0].id} did not pass`);
    const long = usable.filter((s) => s.rounds.length > 1);
    if (!long.length) return notApplicable('the turns of the scenario are one request and the answers to its questions. It needs two requests', { note: `${usable[0].id}: two messages at the same moment were not tested. Write a scenario with two requests: a fact, and a question for it` });
    const sc = long.find((s) => says(s.rounds.at(-1).expect));
    if (!sc) return notApplicable('the last turn of the scenario names no text to look for');
    const extra = S.anyMessage();
    if (!extra) return notApplicable('it needs one more message that ends completed: the test message, or a behaviour scenario without side effects', { note: `${sc.id}: two messages at the same moment were not tested, because every other message of the file leaves a question open or has side effects` });

    const { expect } = sc.rounds.at(-1);
    let refused;
    // Which of the two turns is lost depends on which one ends first. So a second try sends them in the other order.
    for (const how of ['fact first', 'fact last']) {
      const r = await talk(sc, extra, how);
      if (r.result) return r.result;
      refused = refused || r.refused;
      const problem = expectProblem(ctx, expect, r.last.obs);
      if (!problem) continue;
      // The conversation holds one message more than the scenario. Does `expect` allow that? Ask without any hurry.
      const calm = await talk(sc, extra, 'one by one');
      if (calm.result) return calm.result;
      const lost = `${sc.id}: two messages at the same moment in one conversation were both answered, but afterwards the agent did not know what one of them had said`;
      if (!expectProblem(ctx, expect, calm.last.obs)) return fail(`${lost}: ${quote(r.last)}. After the same messages one by one it did`);
      if (calm.last.obs.text === r.last.obs.text) continue;
      const shape = (x) => x.obs.text.replace(/\d+/g, '#');
      if (!r.refused && shape(calm.last) === shape(r.last)) {
        // Only a number differs, such as a count of messages. It means something when it is the same every time, and when
        // no message was refused: a refused one may or may not stay in the conversation.
        const second = await talk(sc, extra, 'one by one');
        if (second.last && second.last.obs.text === calm.last.obs.text) return fail(`${lost}. The answer was ${quote(r.last)}, and after the same messages one by one ${quote(calm.last)}`);
      }
      return passLimited('both messages were answered. Whether the agent still knows both could not be seen', { note: `${sc.id}: the tester adds one message to the conversation, and then the last turn no longer meets its expect, also when all messages come one by one (${problem}). So it was not seen whether a message is lost when two come at the same moment. Let the last expect name only the fact, not a number of messages or a place in the conversation` });
    }
    if (refused) return pass(`the agent refuses one of two messages at the same moment in one conversation (${refused}), and the conversation goes on afterwards`);
    return pass('after two messages at the same moment in one conversation the agent gave the answer that it gives after the same messages one by one');
  });

  // ---------------------------------------------------------------- different conversations at the same moment

  // Does a quick message in another conversation have to wait for a slow job? Returns { warning }, { problem } or {}.
  const besideJob = async () => {
    if (!S.final || S.final.state !== 'completed') return {};
    const sc = [...S.usable(S.stoppable()), ...S.usable(S.requests('long-running')).filter((s) => !s.sideEffects)][0];
    if (!sc) return {};
    const started = ctx.now();
    const a = await S.launch(sc);
    if (a.problem) return {};
    const alone = wholeOf({ message: S.greeting });
    const limit = Math.min(S.limits().totalSeconds, Math.max(ctx.limits.besideJobSeconds, 3 * alone / 1000));
    const from = ctx.now();
    const r = await S.say({ message: S.greeting }, { limits: { totalSeconds: limit, submitSeconds: limit, totalText: '', submitText: '' } });
    const took = ctx.now() - from;
    const over = !(await S.stillRuns(a.obs));
    await S.stop(a.obs, r.obs);
    if (sc.kind === 'long-running') S.excludedMs += ctx.now() - started;
    const what = `while ${sc.id} ran, the test message in another conversation`;
    const usual = `Alone it takes ${secs(alone)}`;
    if (r.obs.late || r.raw.error === 'timeout') return { warning: `${what} got no answer within ${secs(took)}. ${usual}. One slow request then stops at least the other conversations of the same caller. Let different conversations run at the same time, or tell callers about the limit` };
    const no = refusalOf(ctx, r);
    if (no) return { warning: `${what} was refused (${no}). Tell callers about this limit` };
    if (r.obs.state !== 'completed') return { problem: `${what} ended ${quote(r)}` };
    if (over && took > 3 * alone + ctx.limits.slowNextMs) return { warning: `${what} was answered only when the job was over, after ${secs(took)}. ${usual}. Let different conversations run at the same time, or tell callers about the limit` };
    return { beside: true };
  };

  check('kit.parallel-contexts', async () => {
    const all = S.requests('behaviour');
    const facts = S.usable(all).filter((s) => !s.sideEffects && S.met.has(s.id)).sort((a, b) => wholeOf(a) - wholeOf(b));
    if (!facts.length) return notApplicable(all.length ? 'every behaviour scenario with a message has side effects, so the tester does not repeat it here' : 'it needs a behaviour scenario with a message', S.scenarioFileGiven ? { note: 'Different messages at the same moment in different conversations were not tested: no behaviour scenario without side effects could be used' } : {});
    const greeting = S.final && S.final.state === 'completed' ? [{ id: 'the test message', message: S.greeting }] : [];
    const jobs = [...greeting, ...facts.slice(0, 4 - greeting.length)];
    for (let i = 0; jobs.length < 4; i++) jobs.push(facts[i % facts.length]);
    const different = new Set(jobs.map((x) => x.id)).size;

    // Why an answer is not the right one, or null.
    const wrong = (x, r) => (x.expect ? expectProblem(ctx, x.expect, r.obs) : !r.obs.ok ? r.obs.problem : r.obs.state === 'completed' ? null : `state is "${wireName(r.obs.state)}"${r.obs.text ? `; text: "${ctx.safe(r.obs.text, 100)}"` : ''}`);
    const say = (x) => S.say(x);
    const batch = async () => {
      await ctx.room(jobs.reduce((n, x) => n + 1 + (x.followUp || []).length, 0));
      const from = ctx.now();
      const answers = await Promise.all(jobs.map(say));
      const took = ctx.now() - from;
      const out = { took, refused: [], late: [], bad: [] };
      answers.forEach((r, i) => {
        const x = jobs[i];
        const problem = r.stepProblem ? r.stepProblem.message : wrong(x, r);
        if (!problem) return;
        if (r.obs.late) { out.late.push(x); return; }
        const no = refusalOf(ctx, r);
        if (no && !(x.expect && x.expect.states.includes(r.obs.state))) { out.refused.push(no); return; }
        const mixed = r.obs.state === 'completed' && jobs.find((y) => y.id !== x.id && y.expect && holds(y.expect, r.obs.text) && !(x.expect && holds(x.expect, r.obs.text)));
        // A model may word one answer differently. A failure, an error or the answer to somebody else is not that.
        out.bad.push({ x, problem, mixed, broken: mixed || !r.obs.ok || r.obs.state !== 'completed' });
      });
      return out;
    };
    const warnings = [];
    const notes = different > 1 ? [] : [`Only one message (${facts[0].id}) could be sent at the same moment in different conversations. Write a second behaviour scenario without side effects`];
    const what = `${jobs.length} messages at the same moment in different conversations`;
    const first = await batch();
    let bad = first.bad.sort((a, b) => !!b.broken - !!a.broken)[0];
    if (bad) {
      const alone = wrong(bad.x, await say(bad.x));
      if (alone) {
        notes.push(`${bad.x.id}: it did not meet its expect among ${what}, and not alone either (${alone}). So the tester cannot say whether messages disturb each other`);
        return passLimited(`${bad.x.id} did not give the expected answer again, also not alone`, { notes });
      }
      const again = bad.broken ? null : (await batch()).bad[0];
      if (bad.broken || again) {
        bad = again || bad;
        return fail(`${what}: ${bad.x.id} got a wrong answer: ${bad.problem}${bad.mixed ? `. That is the answer to ${bad.mixed.id}` : ''}. Sent alone it is answered as expected`);
      }
      warnings.push(`${what}: ${bad.x.id} once got another answer than expected (${bad.problem}). A second try and the message alone were fine`);
    }
    if (first.late.length) {
      const [x] = first.late;
      const calm = await say(x);
      if (calm.obs.late) return fail(`${what}: ${x.id} got no answer within the time limit, and after that it got none alone either. Before, it was answered. The messages seem to block each other`);
      warnings.push(`${what}: ${first.late.length} got no answer within the time limit. Alone they do. Let different conversations run at the same time, or tell callers about the limit`);
    }
    if (first.refused.length) warnings.push(`${what}: ${first.refused.length} refused (${first.refused[0]}). Callers must then try again. Tell them about this limit`);

    // One after the other, although each takes a moment: then all together take as long as their sum.
    const times = jobs.map(wholeOf);
    const sum = times.reduce((a, b) => a + b, 0);
    const slow = !first.refused.length && !first.late.length && !bad && times.every((t) => t >= ctx.limits.runningJobMs);
    if (slow && first.took >= 0.8 * sum && first.took >= 2 * Math.max(...times)) {
      warnings.push(`${what} took ${secs(first.took)}. One by one they take ${secs(sum)}, so they seem to run one after the other. Let different conversations run at the same time, or tell callers about the limit`);
    } else if (!(slow && first.took <= 0.6 * sum)) {
      const b = await besideJob();
      if (b.problem) {
        const calm = await S.say({ message: S.greeting });
        if (calm.obs.state === 'completed') return fail(`${b.problem}. Sent alone it is answered`);
      }
      if (b.warning) warnings.push(b.warning);
      if (b.beside === undefined && !b.warning) notes.push('Whether conversations wait for each other was not seen: the file offers no slow job that could be used for it');
    }
    return (notes.length && different < 2 ? passLimited : pass)(`${what} each got the expected answer`, { warnings, notes });
  });

  // ---------------------------------------------------------------- the message after a cancel or a failure

  // interrupt(contextId) cancels work or makes the agent fail in that conversation, or in a new one. It returns { contextId,
  // said } (said: the text of the failure), or { why } when that did not work out. The next message must then be answered, and soon.
  const goesOn = async (name, interrupt, extra) => {
    // With a conversation in the file, its last question shows whether the agent still knows what was said before.
    const sc = talks().find((s) => !S.scenarioGate(s) && s.rounds.length > 1 && says(s.rounds.at(-1).expect));
    const metadata = sc && sc.metadata;
    const begin = async () => {
      let contextId;
      for (const x of sc.rounds.slice(0, -1)) {
        const r = await S.say(x, { metadata, contextId });
        contextId = contextOf(r);
        if (!asBefore(x, r)) return null;
      }
      return contextId;
    };
    const contextId = sc ? await begin() : undefined;
    if (contextId === null) return { why: `${sc.id}: sent once more, the conversation did not begin as before` };
    const cut = await interrupt(contextId);
    if (cut.why) return cut;
    const next = sc ? sc.rounds.at(-1) : extra;
    const usual = Math.max(S.took.get('greeting') || 0, sc ? next.took : wholeOf(next));
    const from = ctx.now();
    const r = await S.say(next, { metadata: next.metadata || metadata, contextId: cut.contextId, limits: patience(usual) });
    const took = ctx.now() - from;
    const what = `after ${name} the next message in the conversation`;
    const { obs, raw } = r;
    if (obs.task && !FINAL_STATES.has(obs.state)) await S.stop(obs);
    if ((obs.late || raw.error === 'timeout') && cut.goesOn) return { warnings: [`${what} got no answer within ${secs(took)}. The card says that a cancel does not stop the work, so the message may wait for it`], note: `${what} got no answer in time. Use a shorter job in the cancel scenario to see whether the conversation goes on` };
    if (obs.late || raw.error === 'timeout') return { fail: `${what} got no answer within ${secs(took)}. Usually it takes ${secs(usual)}. Look whether it waits for the old work, or does it again` };
    if (raw.kind === 'error' && raw.error.code === INTERNAL) return { fail: `${what} was answered with ${INTERNAL} (${ctx.safe(raw.error.message, 80)})` };
    const no = refusalOf(ctx, r);
    if (no || (obs.state === 'failed' && saysClosed(obs))) return { warnings: [`${what} was refused (${no || ctx.safe(obs.text, 80)}). That is clear, but the caller cannot go on there. Best the conversation goes on`] };
    if (!obs.ok) return { fail: `${what}: ${obs.problem}` };
    // The same failure once more: an agent that sends the whole conversation to a model also sends what made it fail.
    if (obs.state === 'failed' && cut.said && obs.text === cut.said) return { warnings: [`${what} failed in the same words (${quote(r)}). The message that failed may still be part of what the agent sends, so the conversation cannot go on. Leave it out, or tell the caller to begin a new conversation`] };
    // The answer of a new conversation: the agent works, but began anew. That is looked at below.
    const anew = sc && !expectProblem(ctx, sc.freshContext.expect, obs);
    if (['failed', 'canceled'].includes(obs.state) && !anew && !next.expect?.states.includes(obs.state)) return { fail: `${what} ended ${quote(r)}, state "${wireName(obs.state)}". Without that it is answered` };
    const warnings = [];
    if (took > 3 * usual + ctx.limits.slowNextMs) warnings.push(`${what} took ${secs(took)}. Usually it takes ${secs(usual)}. Look whether it waits for the old work, or does it again`);
    const problem = sc && expectProblem(ctx, next.expect, obs);
    // An answer that a new conversation cannot give, together with "the conversation is gone": one of the two is wrong.
    if (sc && saysGone(obs) && !problem && !anew) warnings.push(`${sc.id}: after ${name} the answer says that the earlier conversation is gone, but it still knows what was said there: ${quoteEnd(r)}. Do not tell callers that something is lost when the agent has restored it. With the kit's templates: read turn.conversation.forgotten after the restore`);
    let forgot = null;
    if (sc && !saysClosed(obs) && !saysGone(obs)) {
      // The same with a harmless message in between shows whether `expect` allows one message more.
      const calm = problem && extra ? await begin() : null;
      if (calm) {
        await S.say(extra, { contextId: calm });
        const c = await S.say(next, { metadata, contextId: calm });
        if (!expectProblem(ctx, next.expect, c.obs)) forgot = (`${sc.id}: after ${name} the agent no longer knew what was said before, and the tester found no words about it in the answer: ${quoteEnd(r)}. Keep the conversation, or tell the caller that a new one began`);
      }
    }
    const again = async () => { const at = sc ? await begin() : undefined; return at === null ? null : (await S.say(next, { metadata: next.metadata || metadata, contextId: at })).obs; };
    const left = !cut.job || !obs.text ? {} : await leftover({ job: cut.job, forgot: !!forgot, next, told: sc ? sc.rounds.slice(0, -1) : [], obs, over: saysClosed(obs) || saysGone(obs), usual: next.text, again });
    return left.fail ? left : { warnings: [...warnings, left.warning || forgot].filter(Boolean), note: left.note };
  };

  // After a cancel the request that nobody wants any more must be out of the conversation, and the next message must get its own
  // answer. From outside this shows only in the answer. So it is compared with the one that the same messages got without the
  // cancel (usual). again() asks for that once more: an agent that words its answers anew each time cannot be compared.
  const flat = (t) => t.replace(/\s+/g, ' ').trim();
  const leftover = async ({ job, forgot, next, told, obs, over, usual, again }) => {
    const { text } = obs;
    if (!usual) return {};
    const textOf = (x) => x.message.map((p) => p.text || '').join(' ');
    const known = new Set([next, ...told].flatMap((x) => [...wordsOf(textOf(x))]).concat([...wordsOf(usual)]));
    const jobWords = [...wordsOf(textOf(job))].filter((w) => !known.has(w) && !COMMON.has(w));
    const now = wordsOf(text);
    // One word of many means nothing. Half of the words of the request do.
    const heard = jobWords.filter((w) => now.has(w));
    const speaksOfIt = heard.length > 0 && heard.length >= jobWords.length / 2;
    if (over || (!speaksOfIt && (forgot || flat(text).includes(flat(usual))))) return {};
    const calm = await again();
    const same = (x) => !!x && x.ok && flat(x.text) === flat(usual);
    const met = !!next.expect && !expectProblem(ctx, next.expect, obs);
    // A number that differs says more than other words: a model has several ways to say one thing. Those must come back three times.
    const number = (t) => flat(t).replace(/\d+/g, '#');
    const steady = same(calm) && (number(text) === number(usual) || (!met && same(await again())));
    const shown = `"${ctx.safe(text, 100)}"`;
    if (speaksOfIt) {
      const own = [...wordsOf(textOf(next))].filter((w) => wordsOf(usual).has(w));
      const lost = says(next.expect || NO_RULES) ? !met && !!calm && !expectProblem(ctx, next.expect, calm) : steady && own.length > 0 && !own.some((w) => now.has(w));
      if (lost && (heard.length > 1 || heard[0].length > 5)) return { fail: `after a cancelled turn (${job.id}) the next message in the conversation got the answer to the cancelled one: ${shown}. The new message was lost. Without the cancel it is answered: "${ctx.safe(calm.text, 100)}"` };
      return { warning: `after a cancelled turn (${job.id}) the answer to the next message speaks of the cancelled one: ${shown}. So the agent still works on it, or still has it in the conversation. Take a cancelled request out of what is sent next` };
    }
    if (steady) return { warning: `after a cancelled turn (${job.id}) the answer to the next message is ${shown}. The same messages without the cancel give "${ctx.safe(usual, 100)}". The cancelled request may still be in the conversation. The tester cannot prove it: look at what the agent sends to its model, or keeps, after a cancel` };
    return { note: `Whether the request that was cancelled (${job.id}) is still in the conversation could not be seen, because this agent words the same answer in different ways. Look at what it sends to its model, or keeps, after a cancel` };
  };

  check('kit.next-turn', async () => {
    const extra = S.anyMessage();
    if (!extra && !talks().length) return notApplicable('it needs a message that ends completed: the test message, or a behaviour scenario without side effects');
    const parts = [];
    // Skills may keep their history in different places, so each cancel scenario counts, up to three.
    const cancellable = S.usable(S.stoppable()).filter((s) => S.met.has(s.id)), jobs = cancellable.slice(0, 3);
    // One that ended as a failed task, if there is one: an error or a refusal may belong to no conversation.
    const rank = (s) => ({ failed: 0, rejected: 1 })[S.failedAs.get(s.id)] ?? 2;
    const [broken] = S.usable(S.requests('failure')).filter((s) => S.met.has(s.id)).sort((a, b) => rank(a) - rank(b));
    for (const job of jobs) {
      parts.push(await goesOn('a cancelled turn', async (contextId) => {
        const a = await S.launch(job, { contextId });
        if (a.problem) return { why: a.problem };
        await ctx.sleep(ctx.limits.cancelAfterSeconds * 1000);
        await S.stop(a.obs);
        const p = await pollTask(ctx, S.iface, a.obs.task.id, ctx.limits.cancelWaitSeconds);
        if (p.obs && p.obs.state !== 'canceled') return { why: `${job.id}: the task ended "${wireName(p.obs.state)}" and not cancelled` };
        const at = contextId || a.obs.task.contextId;
        return isStr(at) ? { contextId: at, job, goesOn: saysCancelGoesOn(S.card) } : { why: 'the cancelled task has no contextId' };
      }, extra));
    }
    if (broken) {
      parts.push(await goesOn('a failed turn', async (contextId) => {
        const r = await S.say(broken, { contextId });
        const at = contextId || contextOf(r);
        if (!r.obs.ok || r.obs.state === 'completed' || isRunning(r.obs)) return { why: `${broken.id}: sent once more, it did not fail` };
        await S.stop(r.obs);
        return isStr(at) ? { contextId: at, said: r.obs.text } : { why: `${broken.id}: the failure belongs to no conversation` };
      }, extra));
    }
    const bad = parts.find((p) => p.fail);
    if (bad) return fail(bad.fail);
    const done = [...new Set([...jobs.map(() => 'a cancelled'), ...(broken ? ['a failed'] : [])].filter((_, i) => !parts[i].why))];
    const why = parts.map((p) => p.why).filter(Boolean);
    const notes = [...why.map((w) => `The message after a cancel or a failure was only partly tested. ${w}`), ...parts.flatMap((p) => p.note || []),
      ...(cancellable.length > jobs.length ? [`The message after a cancel was tested with ${jobs.map((s) => s.id).join(', ')} only`] : [])];
    if (!done.length) return notApplicable(why[0] || 'it needs a cancel scenario for running work, or a failure scenario', { notes });
    return pass(`after ${done.join(' and after ')} turn the next message in the conversation was answered`, { warnings: parts.flatMap((p) => p.warnings || []), notes });
  });

  // ---------------------------------------------------------------- what a second caller can learn

  check('kit.caller-memory', async () => {
    const list = S.scenarios.filter((s) => s.otherCaller);
    if (!list.length) {
      // A new conversation of the same caller is expected to know the fact: then the agent keeps it for longer than a conversation.
      const kept = S.scenarios.find((s) => s.turns && s.freshContext.expect.contains.some((c) => s.turns.at(-1).expect.contains.includes(c)));
      return notApplicable('no scenario has otherCaller', kept ? { note: `${kept.id}: the agent remembers across conversations. Whether another caller can see that memory was not tested. Add otherCaller to the scenario, and give the credential of a second caller` }
        : ctx.otherCredentials ? { note: 'Whether a second caller can learn what the first one said was not tested: no scenario has otherCaller' } : {});
    }
    const other = ctx.otherCredentials;
    if (!other) return notRun(`${list[0].id} has otherCaller, but no second credential was given. Run with --other-header-file or --other-header-env and the credential of a second caller`);
    if (!S.otherWorks) return notRun('the credential of the second caller did not work. See kit.caller-isolation');
    for (const sc of list) {
      const why = S.scenarioGate(sc);
      if (why) return notRun(`${sc.id}: ${why}`);
      const { rounds, contextId } = S.talks.get(sc.id) || {};
      const { expect } = sc.otherCaller;
      const ask = sc.otherCaller.message ? sc.otherCaller : rounds.at(-1);
      const say = (at) => S.say({ message: ask.message, followUp: ask.followUp }, { metadata: sc.metadata, credentials: other, contextId: at });
      // Only what must not be there. In the conversation of somebody else any refusal is fine.
      const leak = (obs) => (obs.ok ? expectProblem(ctx, { ...expect, states: [obs.state], contains: [], containsAny: [], matches: [], parts: [] }, obs) : null);
      const fresh = await say();
      if (leak(fresh.obs)) return fail(`${sc.id}: a second caller, in a conversation of its own, got what the first caller had said: ${leak(fresh.obs)}`);
      const problem = expectProblem(ctx, expect, fresh.obs);
      if (problem) return fail(`${sc.id}: the second caller did not get the expected answer: ${problem}`);
      if (isStr(contextId)) {
        const same = await say(contextId);
        if (leak(same.obs)) return fail(`${sc.id}: a second caller sent the contextId of the first and got what the first caller had said: ${leak(same.obs)}`, { hint: 'Keep conversations under the caller and the contextId together, never under the contextId alone.' });
        if (same.obs.task && !FINAL_STATES.has(same.obs.state)) await S.cancelTask(same.obs.task.id, { credentials: other });
      }
      if (fresh.obs.task && !FINAL_STATES.has(fresh.obs.state)) await S.cancelTask(fresh.obs.task.id, { credentials: other });
    }
    return pass(`the second caller did not get what the first had said (${list.map((s) => s.id).join(', ')}), neither in a new conversation nor with the contextId of the first`);
  });

  return impls;
}
