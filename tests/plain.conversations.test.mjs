// The default profile: messages at the same moment, the message after a cancel or a failure, agents that ask before every
// answer, work that is counted outside the agent, and memory across callers. Correct unusual agents must pass; a broken
// one must fail on that check and on no other.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chatDoc, MEMORY, withChat, withCounter } from './helpers/chat-agent.mjs';
import { atMost, failing, tmpDir, verify, writeJson } from './helpers/harness.mjs';
import { saidTwice } from '../skills/add-a2a/scripts/lib/a2a.mjs';
import { parseWorkCount } from '../skills/add-a2a/scripts/lib/options.mjs';
import { CANCEL_GOES_ON, isOnlyYes, saysCancelGoesOn, saysClosed, saysGone } from '../skills/add-a2a/scripts/lib/jobs.mjs';

const dir = tmpDir();
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const required = (r) => failing(r).filter((id) => check(r, id).required);
const said = (c) => [c.message, ...(c.warnings || []), ...(c.limitations || [])].join('\n');
const run = (opts, { doc = chatDoc({ memory: MEMORY }), limits, args = [], env } = {}) => withChat(opts, async (a) => Object.assign(await verify(['--url', a.url, '--scenarios', file(doc), '--allow-side-effects', ...args], { env, deps: { limits } }), { agent: a }));
const S = (...x) => ({ states: x.map((s) => `TASK_STATE_${s}`) });
const DONE = (...contains) => ({ ...S('COMPLETED'), contains });
const sent = (r, text) => r.agent.calls('SendMessage').map((c) => c.body.params.message).filter((m) => m && Array.isArray(m.parts) && m.parts[0] && m.parts[0].text === text);
const without = (memory) => ({ ...MEMORY, ...memory });

// The last turn expects a number of messages, as many authors write it with a stand-in for the model.
const COUNTED = without({ turns: [MEMORY.turns[0], { message: 'what is my name?', expect: DONE('(turn 2)') }], freshContext: { expect: DONE('(turn 1)') } });
const FIRST_TURN = without({ turns: [{ ...MEMORY.turns[0], expect: DONE('(turn 1)') }, MEMORY.turns[1]] });
const STOP_HARBOUR = { kind: 'cancel', message: 'wait for the harbour pilot', sideEffects: false, expect: S('CANCELED') };
const SUM = { sum: { kind: 'behaviour', message: 'two plus two', sideEffects: false, expect: DONE('It is 4') } };
const YES = { message: 'yes' };
// Every message needs a yes first.
const APPROVED = () => chatDoc({
  stop: { kind: 'cancel', message: 'forever', sideEffects: false, followUp: YES, expect: S('CANCELED') },
  long: { kind: 'long-running', message: 'slow', sideEffects: false, followUp: YES, expect: DONE('Slow work done') },
  twice: { ...chatDoc().scenarios.find((s) => s.id === 'twice'), followUp: YES, probe: { ...chatDoc().scenarios.find((s) => s.id === 'twice').probe, followUp: YES } },
  ask: { kind: 'needs-input', message: 'two plus two', sideEffects: false, expect: S('INPUT_REQUIRED'), followUp: { ...YES, expect: DONE('It is 4') } },
  fact: { kind: 'behaviour', message: 'capital of France?', sideEffects: false, followUp: YES, expect: { ...S('COMPLETED'), matches: ['(?i)\\bparis\\b'] } },
  sum: { kind: 'behaviour', message: 'two plus two', sideEffects: false, followUp: YES, expect: DONE('It is 4') },
  memory: {
    kind: 'behaviour', sideEffects: false,
    turns: [{ message: 'my name is Zdenka', expect: S('INPUT_REQUIRED') }, { ...YES, expect: DONE('Zdenka') }, { message: 'what is my name?', expect: S('INPUT_REQUIRED') }, { ...YES, expect: DONE('Zdenka') }],
    freshContext: { expect: { ...S('COMPLETED'), notContains: ['Zdenka'] } },
  },
});

// check -> [name, agent, state, what the check says, options of the run]. broken: it must fail there and nowhere else.
const RULES = {
  'kit.parallel-turns': {
    right: [
      ['the last turn is always sent', {}, 'pass', /gave the answer that it gives/],
      ['the last turn expects a number of messages, and the agent counts right', { counts: true }, 'pass', undefined, { doc: chatDoc({ memory: COUNTED }) }],
      ['the same, one turn at a time', { counts: true, serial: true }, 'pass', undefined, { doc: chatDoc({ memory: COUNTED }) }],
      ['the first turn expects to be the first', { counts: true, serial: true }, 'pass', undefined, { doc: chatDoc({ memory: FIRST_TURN }) }],
      ['the message with the fact is refused, and works when it is sent again', { busy: -32004 }, 'pass', /refuses one of two messages .*goes on afterwards/],
      ['one is refused, and the last turn expects a number of messages: nothing can be said', { busy: -32004, counts: true }, 'pass_limited', /name only the fact/, { doc: chatDoc({ memory: COUNTED }) }],
      ['a conversation with a turn that must fail', {}, 'pass', undefined, { doc: chatDoc({ memory: without({ turns: [{ message: 'impossible', expect: S('FAILED') }, ...MEMORY.turns] }) }) }],
      ['a question that asks for the message right before it: nothing can be said', { counts: true }, 'pass_limited', /name only the fact/, { doc: chatDoc({ memory: without({ turns: [MEMORY.turns[0], { message: 'capital of France?', expect: { ...S('COMPLETED'), matches: ['(?i)paris[\\s\\S]*turn 2'] } }], freshContext: { expect: { ...S('COMPLETED'), contains: ['turn 1'] } } }) }) }],
    ],
    broken: [
      ['the fact is lost, although the turn with it got another answer than alone', { bad: 'lost-turn', firstMs: 60, counts: true }, /did not know what one of them had said.*After the same messages one by one it did/, { doc: chatDoc({ memory: FIRST_TURN }) }],
      ['a lost message shows in the number', { counts: true, bad: 'lost-count' }, /The answer was ".*turn 3\)", and after the same messages one by one ".*turn 4\)"/, { doc: chatDoc({ memory: COUNTED }) }],
    ],
  },
  'kit.parallel-contexts': {
    right: [
      ['each message gets its own answer', {}, 'pass', /4 messages at the same moment .* each got the expected answer/, { doc: chatDoc(SUM) }],
      ['a second message is refused with an error: a warning', { limit: 1 }, 'pass', /refused \(-32004 Too many requests at once\)/, { doc: chatDoc(SUM) }],
      ['a rejected task: a warning', { limit: 1, busyAs: 'rejected' }, 'pass', /refused \(TASK_STATE_REJECTED: Too much to do\.\)/, { doc: chatDoc(SUM) }],
      ['a failed task that says that the agent is busy: a warning', { limit: 1, busyAs: 'failed' }, 'pass', /refused \(TASK_STATE_FAILED: I am busy/, { doc: chatDoc(SUM) }],
      ['one after the other, although each takes a moment: a warning', { oneAtATime: true, workMs: 60 }, 'pass', /took 0\.\d s\. One by one they take 0\.\d s, so they seem to run one after the other/, { doc: chatDoc(SUM) }],
      ['a quick message waits for a slow job in another conversation: a warning', { oneAtATime: true }, 'pass', /while stop ran, the test message in another conversation got no answer within 0\.\d s/, { doc: chatDoc(SUM), limits: { runningJobMs: 600, besideJobSeconds: 0.3 } }],
      ['quick answers next to a slow job', {}, 'pass', undefined, { doc: chatDoc(SUM), limits: { runningJobMs: 600 } }],
      ['one scenario to work with', {}, 'pass'],
    ],
    broken: [
      ['two runs at once break each other', { bad: 'fails-together' }, /got a wrong answer: state is "TASK_STATE_FAILED".*duplicate column name.*Sent alone it is answered/, { doc: chatDoc(SUM) }],
      ['two runs at once wait for each other for ever', { bad: 'blocks-together' }, /got no answer within the time limit, and after that it got none alone either/, { doc: chatDoc(SUM), andMore: true, limits: { taskSeconds: 1 } }],
      ['a caller gets the answer to somebody else', { bad: 'mixes-conversations' }, /That is the answer to (fact|sum)/, { doc: chatDoc(SUM) }],
    ],
  },
  'kit.next-turn': {
    right: [
      ['the conversation goes on', {}, 'pass', /after a cancelled and after a failed turn/],
      ['without a conversation in the file', { serial: true }, 'pass', /after a cancelled and after a failed turn/, { doc: chatDoc() }],
      ['the agent says that the conversation is over: a warning', { afterBreak: 'closed' }, 'pass', /was refused \(TASK_STATE_REJECTED: This conversation has ended/],
      ['the conversation begins anew without a word: a warning', { bad: 'forgets-after-break' }, 'pass', /after a cancelled turn the agent no longer knew what was said before, and the tester found no words about it.*\n.*after a failed turn the agent no longer knew/],
      ['it begins anew, and a new conversation cannot do what is asked: a warning', { bad: 'forgets-after-break', unknownName: 'TASK_STATE_FAILED' }, 'pass', /after a cancelled turn the agent no longer knew/, { doc: chatDoc({ memory: without({ freshContext: { expect: { ...S('FAILED'), notContains: ['Zdenka'] } } }) }) }],
      ['the message that failed stays in the conversation and fails again: a warning', { failsAgain: true }, 'pass', /after a failed turn .* failed in the same words \("I cannot do that"\)/],
      ['the last turn expects a number of messages', { counts: true }, 'pass', undefined, { doc: chatDoc({ memory: COUNTED }) }],
      ['the cancelled request still counts: a warning', { counts: true, bad: 'keeps-cancelled' }, 'pass', /after a cancelled turn \(stop\) the answer to the next message is "You are Zdenka\. \(turn 3\)"\. The same messages without the cancel give "You are Zdenka\. \(turn 2\)".*cannot prove it/],
      ['the same, and the last turn expects the number', { counts: true, bad: 'keeps-cancelled' }, 'pass', /The same messages without the cancel give/, { doc: chatDoc({ memory: COUNTED }) }],
      ['the same without a conversation in the file', { counts: true, bad: 'keeps-cancelled' }, 'pass', /is "Hello! \(turn 2\)"\. The same messages without the cancel give "Hello! \(turn 1\)"/, { doc: chatDoc() }],
      ['the cancelled request is answered together with the next message: a warning', { bad: 'answers-both', echo: true }, 'pass', /the answer to the next message speaks of the cancelled one: "You said: wait for the harbour/, { doc: chatDoc({ stop: STOP_HARBOUR, memory: MEMORY }) }],
      ['other words each time: nothing can be said', { wording: (t) => `${t} ${Math.random()}` }, 'pass', /could not be seen, because this agent words the same answer in different ways/],
      ['a text is added to the right answer', { noteAfterBreak: 'The last request was stopped.' }, 'pass'],
      ['it begins anew and says so in words of its own', { bad: 'forgets-after-break', noteAfterBreak: 'The earlier conversation with the agent is gone; this answer does not remember it.' }, 'pass'],
      ['it says that the conversation is gone, but still knows the fact: a warning', { noteAfterBreak: '(Note: the earlier conversation is gone. The agent began a new one.)' }, 'pass', /after a cancelled turn the answer says that the earlier conversation is gone, but it still knows .*began a new one\.\)"/],
      ['it offers a new conversation, and nothing is lost', { noteAfterBreak: 'You can start a new conversation at any time.' }, 'pass'],
      ['a memory of the caller survives, and the conversation is gone', { remembers: 'caller', noteAfterBreak: 'The earlier conversation is gone.' }, 'pass', undefined, { doc: chatDoc({ memory: without({ freshContext: { expect: DONE('Zdenka') } }) }) }],
      ['a failure that belongs to no conversation comes first in the file: the next one is used', {}, 'pass', /after a cancelled and after a failed turn/, { doc: chatDoc({ fail: { kind: 'failure', message: { parts: [{ text: 'x' }, { raw: 'aGk=', mediaType: 'application/pdf', filename: 'a.pdf' }] }, sideEffects: false, expect: { states: ['JSONRPC_ERROR'] } }, fail2: chatDoc().scenarios.find((s) => s.id === 'fail') }), agent: { file: -32005 } }],
      ['the work cannot be stopped, the card says so, and the next message waits for it: a warning', { bad: 'cancel-keeps-lock', card: { description: `Talks. ${CANCEL_GOES_ON}` } }, 'pass', /got no answer within 1\.\d s\. The card says that a cancel does not stop the work/, { limits: { patienceSeconds: 1 } }],
      ['the next message waits a little for the cancelled work: a warning', { bad: 'cancel-keeps-lock', foreverMs: 800 }, 'pass', /took 0\.\d s\. Usually it takes 0\.\d s\. Look whether it waits/, { limits: { slowNextMs: 200, patienceSeconds: 2 } }],
    ],
    broken: [
      ['the next message gets the answer to the cancelled one', { bad: 'answers-cancelled', echo: true }, /^after a cancelled turn \(stop\) the next message in the conversation got the answer to the cancelled one: "You said: wait for the harbour.*The new message was lost\. Without the cancel it is answered: "You are Zdenka\."/, { doc: chatDoc({ stop: STOP_HARBOUR, memory: MEMORY }) }],
      ['the same without a conversation in the file', { bad: 'answers-cancelled', echo: true }, /got the answer to the cancelled one: "You said: wait for the harbour/, { doc: chatDoc({ stop: STOP_HARBOUR }) }],
      ['the next message waits for the cancelled work', { bad: 'cancel-keeps-lock' }, /after a cancelled turn the next message in the conversation got no answer within 1\.\d s/],
      ['the old cancel hits the next message', { bad: 'break-poisons' }, /after a cancelled turn .*AbortError: This operation was aborted/],
    ],
  },
};

// More than one group at a time, to keep this file short.
describe('groups', { concurrency: atMost(3) }, () => {
for (const [id, { right, broken }] of Object.entries(RULES)) {
  describe(id, { concurrency: atMost(8) }, () => {
    for (const [name, opts, state, says, how] of right) {
      test(`correct: ${name}`, async () => {
        const r = await run({ ...opts, ...(how && how.agent) }, how);
        assert.deepEqual(required(r), [], r.stdout);
        assert.equal(r.code, 0, r.stdout);
        const c = check(r, id);
        assert.equal(c.state, state, said(c));
        if (says) assert.match(said(c), says);
        else assert.deepEqual([c.warnings, state === 'pass' && c.limitations], [undefined, id === 'kit.parallel-contexts' ? c.limitations : state === 'pass' && undefined]);
      });
    }
    for (const [name, opts, says, how] of broken) {
      test(`broken: ${name}`, async () => {
        const r = await run(opts, how);
        // An agent that hangs for ever also fails what comes after it.
        if (how && how.andMore) assert.ok(required(r).includes(id), r.stdout);
        else assert.deepEqual(required(r), [id], r.stdout);
        assert.equal(r.code, 1);
        assert.match(check(r, id).message, says);
        assert.equal(check(r, id).origin, 'kit');
      });
    }
  });
}

describe('an agent that asks before every answer', { concurrency: atMost(8) }, () => {
  const JOBS = ['kit.cancel-queued', 'kit.repeat-mode', 'kit.hang-up', 'kit.running-task', 'kit.parallel-turns', 'kit.parallel-contexts', 'kit.next-turn'];
  test('its slow jobs and its conversation serve every check', async () => {
    const r = await run({ approves: true, slowMs: 100 }, { doc: APPROVED() });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.report.warnings.filter((w) => !/unsupported-part/.test(w)), []);
    for (const id of JOBS) assert.equal(r.states[id], 'pass', `${id}: ${check(r, id).message}`);
    assert.ok(sent(r, 'yes').every((m) => m.taskId), 'a yes goes only to a task that asked');
    const open = [...r.agent.tasks.values()].filter((t) => ['TASK_STATE_WORKING', 'TASK_STATE_SUBMITTED'].includes(t.status.state));
    assert.deepEqual(open.map((t) => t.id), []);
  });
  test('the same, one turn at a time in a conversation', async () => {
    const r = await run({ approves: true, serial: true, slowMs: 100 }, { doc: APPROVED() });
    assert.equal(r.code, 0, r.stdout);
    for (const id of JOBS) assert.equal(r.states[id], 'pass', `${id}: ${check(r, id).message}`);
  });
  for (const [bad, id] of [['repeat-unfinished', 'kit.repeat-mode'], ['answers-old', 'kit.running-task'], ['global-memory', 'kit.behaviour']]) {
    test(`broken: ${bad}`, async () => assert.deepEqual(required(await run({ approves: true, slowMs: 100, bad }, { doc: APPROVED() })), [id]));
  }
  test('a new conversation gets the last request with its answers, not a bare yes', async () => {
    const r = await run({ approves: true }, { doc: APPROVED() });
    const fresh = sent(r, 'what is my name?').filter((m) => !m.contextId);
    assert.ok(fresh.length >= 1);
  });
  test('freshContext with its own message and followUp', async () => {
    const doc = APPROVED();
    doc.scenarios.find((s) => s.id === 'memory').freshContext = { message: 'capital of France?', followUp: YES, expect: { ...S('COMPLETED'), notContains: ['Zdenka'], contains: ['aris'] } };
    assert.equal((await run({ approves: true }, { doc })).states['kit.behaviour'], 'pass');
  });
  test('an agent that asks in a finished answer: a yes alone in a new conversation shows nothing, and the report says so', async () => {
    const doc = chatDoc({ memory: without({ turns: [MEMORY.turns[0], { message: 'yes', expect: DONE('Hello') }], freshContext: { expect: { ...S('COMPLETED'), notContains: ['Zdenka'] } } }) });
    assert.ok((await run({}, { doc })).report.limitations.some((l) => /^memory: .*sent only "yes", which asks for nothing/.test(l)));
    assert.ok(isOnlyYes([{ text: 'Yes, go on.' }]) && !isOnlyYes([{ text: 'yes, and what is my name?' }]));
  });
  test('the reasons say what is missing', async () => {
    const waiting = await run({}, { doc: chatDoc({ stop: { kind: 'cancel', message: 'ask me', sideEffects: false, expect: S('CANCELED') } }) });
    assert.match(check(waiting, 'kit.cancel-queued').message, /stop cancels a task that waits for an answer/);
    const none = await run({}, { doc: chatDoc({ stop: null, long: null }, { notApplicable: { cancel: 'Every answer comes at once.', 'long-running': 'Every answer comes at once.' } }) });
    assert.match(check(none, 'kit.repeat-mode').message, /marks cancel and long-running not applicable/);
    const effects = await run({ workMs: 20, slowMs: 400 }, { limits: { runningJobMs: 300 }, doc: chatDoc({ stop: null, ask: null, long: { kind: 'long-running', message: 'slow', sideEffects: true, testAccount: 'test', expect: S('COMPLETED') } }, { notApplicable: { cancel: 'The work cannot be stopped.', 'needs-input': 'It never asks for more.' } }) });
    assert.match(check(effects, 'kit.hang-up').message, /^the jobs that take long enough have side effects \(long\)/);
  });
});

describe('--work-count', { concurrency: atMost(8) }, () => {
  const doc = (over = {}) => chatDoc({ stop: { kind: 'cancel', message: 'forever', sideEffects: false, cancelAfterSeconds: 0.1, settleSeconds: 1, expect: S('CANCELED'), ...over } });
  const counted = (opts, o = {}) => withCounter((counter) => run({ counter, ...opts }, { doc: doc(o.scenario), args: ['--work-count', counter.url], limits: { workCountPauseMs: 60 } }).then((r) => Object.assign(r, { counter })), o.server);
  test('the work stops: a full pass without a probe', async () => {
    const r = await counted({});
    assert.equal(r.code, 0, r.stdout);
    const c = check(r, 'kit.cancel');
    assert.equal(c.state, 'pass', said(c));
    assert.match(c.message, /the work count stayed at \d+ after it/);
    assert.match(c.limitations[0], /A command or a tool that was running at the cancel is not seen/);
    assert.ok(r.counter.log.length >= 5 && r.counter.log.every((h) => !h.authorization));
  });
  test('the task is cancelled, but the work goes on: a failure', async () => {
    const r = await counted({ bad: 'cancel-leaves-work' });
    assert.deepEqual(required(r), ['kit.cancel'], r.stdout);
    assert.match(check(r, 'kit.cancel').message, /after the cancel the work went on: the work count rose from \d+ to \d+ within 1 s/);
  });
  const SAYS = { card: { description: `Talks. ${CANCEL_GOES_ON}` } };
  test('the same, and the card tells callers so: LIMITED, and the report says it', async () => {
    const r = await counted({ bad: 'cancel-leaves-work', ...SAYS });
    assert.equal(r.code, 0, r.stdout);
    const c = check(r, 'kit.cancel');
    assert.equal(c.state, 'pass_limited');
    assert.match(c.message, /the work was not stopped, as the card says: after the cancel the work went on/);
    assert.ok(r.report.limitations.some((l) => /^stop: a cancel does not stop the work of this agent/.test(l)));
    assert.match(c.warnings[0], /TASK_STATE_CANCELED does not mean here that nothing more happens/);
  });
  test('an effect after the cancel: a failure, or LIMITED when the card says so', async () => {
    const scenario = { probe: { message: 'read late', expect: DONE('Lines: 0') } };
    const r = await counted({ lateEffect: 'late' }, { scenario });
    assert.deepEqual(required(r), ['kit.cancel'], r.stdout);
    assert.match(check(r, 'kit.cancel').hint, /say so in the description of the card: "A cancel does not stop work that has begun\."/);
    assert.equal((await counted({ lateEffect: 'late', ...SAYS }, { scenario })).states['kit.cancel'], 'pass_limited');
    const broken = await counted({ lateEffect: 'late', ...SAYS }, { scenario: { probe: { message: 'impossible', expect: DONE('Lines: 0') } } });
    assert.equal(broken.states['kit.cancel'], 'fail', 'a probe that breaks shows nothing');
  });
  test('what counts as such a sentence in the card', () => {
    const says = (description, skill = '') => saysCancelGoesOn({ description, skills: [{ description: skill }] });
    for (const t of [CANCEL_GOES_ON, 'A cancel cannot abort a running report.', 'After a cancel the running command goes on.', 'You can cancel. Cancelling won\'t stop the current step!', 'While the agent uses tools, a cancel ends the task but the work on the server may go on.', 'Cancel stops further steps only: a command or model call already running is not killed and still has its effect.', 'After a cancel the running model call can still run to its end.']) assert.ok(says(t) && says('Talks.', t), t);
    for (const t of ['Talks.', 'A cancel stops the work, and nothing goes on.', 'A cancel ends the run. It does not stop at errors.', 'Cancels orders.', 'You can cancel at any time and the job never continues.', 'You can cancel a job and it can continue later.', 'A cancel ends the work at once.']) assert.ok(!says(t), t);
  });
  test('also after an approval', async () => {
    const scenario = { message: 'order forever', sideEffects: true, testAccount: 'test', followUp: YES };
    assert.deepEqual(required(await counted({ bad: 'cancel-leaves-work' }, { scenario })), ['kit.cancel']);
    assert.equal((await counted({}, { scenario })).states['kit.cancel'], 'pass');
  });
  test('only the running step comes to its end: LIMITED, with a warning', async () => {
    const r = await counted({ lastStep: true });
    assert.equal(r.code, 0, r.stdout);
    const c = check(r, 'kit.cancel');
    assert.equal(c.state, 'pass_limited');
    assert.match(c.warnings[0], /still rose from \d+ to \d+\. The step that was running was not stopped.*does not show whether one would have begun.*say so in the description of the card/);
    const told = check(await counted({ lastStep: true, ...SAYS }), 'kit.cancel');
    assert.deepEqual([told.state, told.warnings], ['pass_limited', undefined]);
  });
  test('a number that does not see the work proves nothing', async () => {
    const c = check(await counted({ counter: null }), 'kit.cancel');
    assert.equal(c.state, 'pass_limited');
    assert.match(said(c), /stayed at 0 while the job ran, so it does not see this work/);
  });
  test('an address that gives no number is refused before anything is sent', async () => {
    for (const [server, says] of [[{ status: 404 }, /HTTP 404/], [{ status: 302 }, /HTTP 302/], [{ body: () => '{"n": 1}' }, /not a whole number/]]) {
      await withCounter((counter) => withChat({}, async (a) => {
        const r = await verify(['--url', a.url, '--work-count', counter.url], { report: false });
        assert.equal(r.code, 3);
        assert.match(r.stderr, says);
        assert.equal(a.log.length, 0);
      }), server);
    }
  });
  test('only a plain http address on this computer, and never the agent', () => {
    assert.equal(parseWorkCount('http://127.0.0.1:26300/calls?of=me', ['http://127.0.0.1:1']), 'http://127.0.0.1:26300/calls?of=me');
    for (const u of ['http://192.168.1.2/', 'https://example.com/n', 'file:///etc/passwd', 'x', 'http://a:b@127.0.0.1/']) assert.throws(() => parseWorkCount(u, []), /--work-count/);
    assert.throws(() => parseWorkCount('http://localhost:26300/n', ['http://127.0.0.1:26300']), /must not be the agent itself/);
  });
  test('the scenario file cannot name an address', async () => {
    for (const key of ['workCount', 'work-count', 'count']) {
      const r = await verify(['--url', 'http://127.0.0.1:26399', '--scenarios', file(doc({ [key]: 'http://127.0.0.1:1/' }))], { report: false });
      assert.equal(r.code, 3);
      assert.match(r.stderr, /unknown property/);
    }
  });
});

describe('memory across two callers', { concurrency: atMost(8) }, () => {
  const users = { 'Bearer first-key-1': 'a', 'bearer first-key-1': 'a', 'Bearer second-key-2': 'b' };
  const auth = { users, schemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } } };
  const one = { args: ['--header-env', 'Authorization=A'], env: { A: 'Bearer first-key-1', B: 'Bearer second-key-2' } };
  const two = { ...one, args: [...one.args, '--other-header-env', 'Authorization=B'] };
  const otherCaller = { expect: { ...S('COMPLETED'), notContains: ['Zdenka'] } };
  const KNOWS = without({ freshContext: { expect: DONE('Zdenka') } });
  const doc = (memory) => chatDoc({ memory });
  test('the job that kit.caller-isolation starts does not count as work after the cancel', async () => {
    // One running step always comes to its end, long after the count seemed quiet.
    const stop = { kind: 'cancel', message: 'forever', sideEffects: false, cancelAfterSeconds: 0.1, settleSeconds: 1, expect: S('CANCELED') };
    const r = await withCounter((counter) => run({ ...auth, counter, lastStep: true, stepMs: 700 }, { env: two.env, args: [...two.args, '--work-count', counter.url], limits: { workCountPauseMs: 60 }, doc: chatDoc({ stop }) }));
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.cancel'], 'pass_limited');
    assert.equal(r.states['kit.caller-isolation'], 'pass');
    assert.ok(r.report.limitations.some((l) => /second caller can learn what the first one said was not tested: no scenario has otherCaller/.test(l)));
  });
  test('memory per conversation, and a second caller with the same contextId', async () => {
    const r = await run(auth, { ...two, doc: doc(without({ otherCaller })) });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.caller-memory'], 'pass');
  });
  test('long memory of one caller, across that caller\'s conversations', async () => {
    const r = await run({ ...auth, remembers: 'caller' }, { ...two, doc: doc({ ...KNOWS, otherCaller }) });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.caller-memory'], 'pass');
  });
  test('one memory for everybody fails', async () => {
    const r = await run({ ...auth, bad: 'global-memory' }, { ...two, doc: doc({ ...KNOWS, otherCaller }) });
    assert.deepEqual(required(r), ['kit.caller-memory'], r.stdout);
    assert.match(check(r, 'kit.caller-memory').message, /a second caller, in a conversation of its own, got what the first caller had said/);
  });
  test('a conversation that belongs to nobody fails', async () => {
    const r = await run({ ...auth, bad: 'context-of-anybody' }, { ...two, doc: doc(without({ otherCaller: { ...otherCaller, message: 'what is my name?' } })) });
    assert.deepEqual(required(r), ['kit.caller-memory'], r.stdout);
    assert.match(check(r, 'kit.caller-memory').message, /sent the contextId of the first/);
  });
  test('without a second credential the check did not run; without otherCaller the report names the gap', async () => {
    const r = await run(auth, { ...one, doc: doc({ ...KNOWS, otherCaller }) });
    assert.equal(r.states['kit.behaviour'], 'fail', 'this agent does not remember across conversations');
    const s = await run({ ...auth, remembers: 'caller' }, { ...one, doc: doc({ ...KNOWS, otherCaller }) });
    assert.deepEqual([s.code, s.states['kit.caller-memory']], [2, 'not_run']);
    const t = await run({ ...auth, remembers: 'caller' }, { ...one, doc: doc(KNOWS) });
    assert.equal(t.code, 0, t.stdout);
    assert.ok(t.report.limitations.some((l) => /^memory: the agent remembers across conversations.*otherCaller/.test(l)));
  });
});

describe('an answer counts once', { concurrency: atMost(8) }, () => {
  const exact = { exact: { kind: 'behaviour', message: 'two plus two', sideEffects: false, expect: { ...S('COMPLETED'), matches: ['^It is 4$'] } } };
  for (const places of ['artifact', 'status', 'both']) {
    test(`in the ${places}: a pattern for the whole answer matches, and there is no warning`, async () => {
      const r = await run({ places }, { doc: chatDoc(exact) });
      assert.equal(r.code, 0, r.stdout);
      assert.deepEqual(r.report.warnings, []);
    });
  }
  test('in the status, and in pieces in the artifact', async () => assert.equal((await run({ places: 'pieces' }, { doc: chatDoc(exact) })).states['kit.behaviour'], 'pass'));
  test('an answer that holds the same text twice is a warning', async () => {
    const r = await run({ bad: 'doubled', places: 'both' }, { doc: chatDoc(SUM) });
    assert.equal(r.code, 0, r.stdout);
    assert.ok(r.report.warnings.some((w) => /^kit\.behaviour: sum: the answer holds the same text twice, one after the other: "It is 4It is 4"/.test(w)), r.report.warnings.join('\n'));
  });
  test('what counts as twice', () => {
    const twice = (text, expected) => saidTwice({ text }, expected);
    for (const t of ['The answer is 42.The answer is 42.', 'The answer is 42.\n\nThe answer is 42.']) assert.ok(twice(t), t);
    assert.ok(twice('4242', ['42']) && twice('B\nB', ['B']));
    for (const t of ['4242', 'bye bye', '-'.repeat(80), 'ha '.repeat(20), 'The answer is 42.', '', 'one two three four one two three five']) assert.equal(twice(t), null, t);
    assert.equal(twice('1212', ['1212']), null);
    assert.ok(saidTwice({ text: 'Done.\nx', places: ['Done.', 'A long enough answer.\nA long enough answer.'] }));
  });
});

test('words for a conversation that is over', () => {
  for (const text of ['The earlier conversation is gone.', 'The earlier conversation with the agent is gone; ask again.', 'Your previous session was lost.', 'The earlier conversation and its copy are gone. This is a new copy.', 'Your earlier sessions have been closed, and the old history is lost.']) assert.ok(saysClosed({ text }) && saysGone({ text }), text);
  for (const text of ['Start a new conversation.', 'This conversation has ended.']) assert.ok(saysClosed({ text }) && !saysGone({ text }), text);
  for (const text of ['The earlier conversation could not be restored.', 'The previous messages are no longer available.']) assert.ok(saysGone({ text }), text);
  for (const text of ['We talked about a lost dog.', 'The conversation goes on. Your key is gone.']) assert.ok(!saysClosed({ text }) && !saysGone({ text }), text);
});

test('a job that fails before the cancel is named as the cause', async () => {
  const r = await run({}, { doc: chatDoc({ stop: { kind: 'cancel', message: 'impossible', sideEffects: false, expect: S('CANCELED') } }) });
  assert.match(check(r, 'kit.cancel').message, /the job ended "failed" by itself .*"I cannot do that"\. Find out why it failed/);
  assert.doesNotMatch(check(r, 'kit.cancel').message, /slower job/);
});
});
