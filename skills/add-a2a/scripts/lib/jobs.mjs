// Scenarios as jobs: other checks run some of them once more. Which one can serve, and how to start it. The work of an
// agent that asks before it acts begins with the last step of followUp, so everything before that step is sent first.

import { STOP_STATES, wireName } from './constants.mjs';
import { getTask, pollTask, send } from './a2a.mjs';

export const isRunning = (obs) => !!obs.task && !STOP_STATES.has(obs.state);
export const isWaiting = (obs) => !!obs.task && ['input-required', 'auth-required'].includes(obs.state);

// A message that says yes and nothing else. In a new conversation it means nothing.
const YES_ONLY = /^\s*(?:y|yes|yep|sure|ok|okay|approved?|accept|allow|confirm(?:ed)?|proceed|continue|go on|go ahead|do it|run it|run)(?:[\s,.!]+(?:please|go on|go ahead|do it|run it|proceed))*[\s.!]*$/i;
export const isOnlyYes = (message) => message.length === 1 && typeof message[0].text === 'string' && YES_ONLY.test(message[0].text);

// "I am busy" and "this conversation is over" are clear answers, in whatever state they come.
const BUSY = /\b(?:busy|too many|at capacity|overloaded|rate.?limit|try again|one (?:request|message|task|turn) at a time|another (?:request|message|task|turn|conversation))\b/i;
// Words may stand between: "the earlier conversation with the agent is gone".
const CLOSED = /\b(?:new|another) (?:conversation|session|chat|contextId|context)\b|\b(?:start|begin) (?:again|over|anew)\b|\b(?:conversation|session|chat|context)s?\b(?:[^.!?\n]{0,40}\b(?:has|have|was|were|is|are))?(?: been)? (?:ended|closed|reset|gone|lost|over)\b/i;
export const saysClosed = (obs) => CLOSED.test(obs.text);
const GONE = /\b(?:earlier|previous|old) (?:conversation|session|chat|context|history|messages)\b[^.!?\n]{0,40}\b(?:gone|lost|deleted|forgotten|(?:not|cannot) be (?:restored|continued|resumed)|(?:not|no longer) (?:available|known))\b/i;
export const saysGone = (obs) => GONE.test(obs.text);

// Does the card tell callers that a cancel does not stop the work? One sentence must say both. Only plain wordings count,
// so that "a cancel stops the work, and nothing goes on" is not taken for it.
export const CANCEL_GOES_ON = 'A cancel does not stop work that has begun.';
const NOT_KILLED = /\b(?:is|are) not (?:killed|stopped|aborted|interrupted|ended)\b/i;
const NOT_STOPPED = /\b(?:does not|doesn't|do not|don't|cannot|can't|can not|will not|won't|may not)(?: \w+){0,2} (?:stop|abort|interrupt)\b/i;
const GOES_ON = /\b(?:work|run|job|command|call|step|request|workflow|tool)\b[^.!?]*\b(?:goes on|continues|keeps (?:running|going|working)|still runs|runs to (?:its|the) end|runs on|(?:may|might|can|could) (?:still )?(?:go on|keep (?:running|going|working)|run on|run to (?:its|the) end)|(?:may|might) (?:still )?(?:continue|run|finish))\b/i;
// The sentences of the card that speak of a cancel.
export const cancelSentences = (card) => [card.description, ...(Array.isArray(card.skills) ? card.skills : []).map((s) => s && s.description)]
  .filter((t) => typeof t === 'string').flatMap((t) => t.split(/(?<=[.!?])\s|\n/)).filter((t) => /\bcancel/i.test(t));
export const saysCancelGoesOn = (card) => cancelSentences(card)
  .some((t) => NOT_STOPPED.test(t) || NOT_KILLED.test(t) || (GOES_ON.test(t) && !/\b(?:no|nothing|not|never)\b/i.test(t)));

// The agent did not do the work and said so: an error other than -32603, HTTP 4xx or 503, a rejected task, or words about being busy.
export function refusalOf(ctx, { raw, obs }) {
  if (raw.kind === 'error') return raw.error.code === -32603 ? null : `${raw.error.code} ${ctx.safe(raw.error.message, 80)}`;
  if (raw.kind === 'invalid' && ((raw.status >= 400 && raw.status < 500) || raw.status === 503)) return `HTTP ${raw.status}`;
  if (obs.state === 'rejected' || (obs.state === 'failed' && BUSY.test(obs.text))) return `${wireName(obs.state)}: ${ctx.safe(obs.text, 80)}`;
  return null;
}

export function buildJobs(S) {
  const ctx = S.ctx;

  // Scenarios of one kind that hold one request, and those of them that this run may use.
  S.requests = (kind) => S.scenarios.filter((s) => s.kind === kind && s.message);
  S.usable = (list) => list.filter((s) => !S.scenarioGate(s));
  // Jobs that can be started and cancelled. The ones that need no approval come first: they cost less.
  S.stoppable = () => S.requests('cancel').filter((s) => s.cancelAt === 'working').sort((a, b) => a.followUp.length - b.followUp.length);

  // Why the file offers no slow job.
  S.noJob = (kinds) => {
    if (kinds.every((k) => S.notApplicable[k])) return `it needs a slow job, and the scenario file marks ${kinds.join(' and ')} not applicable`;
    const asks = kinds.includes('cancel') && S.requests('cancel').find((s) => s.cancelAt !== 'working');
    if (asks) return `it needs a cancel scenario for running work. ${asks.id} cancels a task that waits for an answer`;
    return `it needs a scenario with a slow job: ${kinds.length > 1 ? 'a cancel scenario for running work, or a long-running one' : 'a cancel scenario for running work'}`;
  };

  // Sends everything before the message that starts the work. Returns that message and its place, or { problem }.
  S.ready = async (sc, { contextId } = {}) => {
    const steps = sc.followUp || [];
    if (!steps.length) return { message: sc.message, metadata: sc.metadata, contextId };
    const r = await S.flow({ message: sc.message, followUp: steps.slice(0, -1) }, { metadata: sc.metadata, contextId });
    const at = r.obs.task || r.obs.message;
    if (r.stepProblem || !at || !(isWaiting(r.obs) || r.obs.state === 'completed')) {
      return { problem: `${sc.id}: the job did not get as far as its last followUp step (${r.stepProblem ? r.stepProblem.message : r.obs.ok ? wireName(r.obs.state) : r.obs.problem})` };
    }
    return { message: steps.at(-1).message, metadata: sc.metadata, contextId: at.contextId, ...(isWaiting(r.obs) ? { taskId: at.id, was: r.obs } : {}) };
  };
  // Sends the message that ready() returned, without waiting for the work.
  S.submit = (last, o = {}) => send(ctx, S.iface, last.message, { metadata: last.metadata, contextId: last.contextId, taskId: last.taskId, returnImmediately: true, ...o });

  // Starts a job. Returns { raw, obs, last }, or { problem } when it did not begin to work or was over at once.
  S.launch = async (sc, { contextId, messageId } = {}) => {
    await ctx.room(4);
    const last = await S.ready(sc, { contextId });
    if (last.problem) return last;
    const sent = ctx.now();
    let { raw, obs } = await S.submit(last, { messageId });
    if (last.taskId && isWaiting(obs)) {
      // The old question may still show for a moment.
      const fresh = S.settledSince(sent, last.was);
      const p = await pollTask(ctx, S.iface, obs.task.id, S.limits().totalSeconds, (x) => isRunning(x) || fresh(x));
      if (p.obs) obs = p.obs;
    }
    if (isRunning(obs)) return { raw, obs, last };
    if (isWaiting(obs)) await S.stop(obs);
    return { raw, obs, last, problem: `${sc.id}: ${obs.task ? `the job was already "${wireName(obs.state)}"` : raw.kind === 'result' ? 'the agent answered with a message, not with a running task' : obs.problem || `the agent answered with ${obs.text}`}, so there was no running work` };
  };

  // Cancels what the tester started and still runs or waits.
  S.stop = async (...observations) => {
    for (const o of observations) if (o && (isRunning(o) || isWaiting(o))) await S.cancelTask(o.task.id);
  };

  // A request with its steps as plain sends. Some SDKs let a plain send wait for a fixed time only; then the task is read.
  S.say = async (req, o = {}) => {
    const r = await S.flow(req, { metadata: req.metadata, ...o, blocking: true });
    if (!r.unfinished) return r;
    const p = await pollTask(ctx, S.iface, r.obs.task.id, (o.limits || S.limits()).totalSeconds, undefined, { credentials: o.credentials });
    return p.problem ? { ...r, obs: { ...r.obs, ok: false, problem: p.problem } } : p.timedOut ? { ...r, obs: { ...p.obs, ok: false, late: true, problem: `the task was still "${wireName(p.obs.state)}"` } } : { ...r, obs: p.obs };
  };

  // One more message that is answered without a question left open: the test message, else a behaviour scenario with its steps.
  // text: the answer that it got.
  S.anyMessage = () => {
    if (S.final && S.final.state === 'completed') return { id: 'the test message', message: S.greeting, text: S.final.text };
    const sc = S.usable(S.requests('behaviour')).find((s) => !s.sideEffects && S.met.has(s.id));
    return sc && { ...sc, text: S.texts.get(sc.id) };
  };

  S.stillRuns = async (obs) => isRunning((await getTask(ctx, S.iface, obs.task.id)).obs);
}
