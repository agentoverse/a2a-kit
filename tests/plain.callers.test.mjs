// The default profile: what real callers do. They hang up and ask again, use their own request ids, walk away from a
// question, and send a text in two parts. Correct unusual agents must pass; a broken one must fail on that check only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chatDoc, withChat } from './helpers/chat-agent.mjs';
import { atMost, failing, tmpDir, verify, writeJson } from './helpers/harness.mjs';

const dir = tmpDir();
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const required = (r) => failing(r).filter((id) => check(r, id).required);
const run = (opts, { doc = chatDoc(), limits, args = [], env } = {}) => withChat(opts, async (a) => Object.assign(await verify(['--url', a.url, '--scenarios', file(doc), '--allow-side-effects', ...args], { env, deps: { limits: { patienceSeconds: 3, followUpGraceSeconds: 3, ...limits } } }), { agent: a }));
const said = (c) => [c.message, ...(c.warnings || []), ...(c.limitations || [])].join('\n');
const DONE = (contains) => ({ states: ['TASK_STATE_COMPLETED'], contains: [contains] });

const SUM = { sum: { kind: 'behaviour', message: 'two plus two', sideEffects: false, expect: DONE('It is 4') } };
const TWO_PARTS = { two: { kind: 'behaviour', message: { parts: [{ text: 'capital of France?' }, { text: 'two plus two' }] }, sideEffects: false, expect: DONE('It is 4') } };
const CHAT_ONLY = [{ ask: null, stop: null, twice: null, long: null }, { noSideEffects: 'The agent only talks and stores nothing.', notApplicable: { cancel: 'Every answer comes at once.', 'needs-input': 'It never asks for more.', 'long-running': 'Every answer comes at once.' } }];
const TALK_ONLY = chatDoc(...CHAT_ONLY);
// The test message takes long enough to hang up before its answer.
// Long enough to hang up, and far below a third of patienceSeconds: up to there a job counts as quick, also on a slow machine.
const SLOW = { workMs: 150 };

// check -> [name, agent, state, what the check says, options of the run]. broken: it must fail there and nowhere else.
const RULES = {
  'kit.request-id': {
    right: [
      ['ids come back as they were', {}, 'pass'],
      ['an agent that answers with messages and has no task to ask for', { messageOnly: true }, 'pass', /./, { doc: TALK_ONLY }],
      ['a null id in every error is a warning, when results have the right one', { nullIds: true, messageOnly: true }, 'pass', /"id": null, whatever the id/, { doc: TALK_ONLY }],
    ],
    broken: [
      ['a 32-bit number', { id: (x) => (typeof x === 'number' ? x | 0 : x) }, /9007199254740991 came back as -1\. The caller cannot match/, 'spec'],
      ['every id becomes a text', { id: (x) => (x === 0 || x > 1e9 ? String(x) : x) }, /0 came back as "0"; 9007199254740991 came back as "9007199254740991"/, 'spec'],
      ['0 is taken for no id', { id: (x) => x || null }, /: 0 came back as null/, 'spec'],
      ['a text id is left out', { id: (x) => (/^kit-/.test(x) ? undefined : x) }, /was missing in the answer/, 'spec'],
    ],
  },
  'kit.text-parts': {
    right: [
      ['both parts are answered', {}, 'pass', /holds both answers/, { doc: chatDoc(SUM) }],
      ['two parts are refused', { parts: -32602 }, 'pass', /refused .* with -32602/, { doc: chatDoc(SUM) }],
      ['a command agent that does not understand the joined text: nothing can be said', { parts: 'joined' }, 'not_applicable', /could not be seen/, { doc: chatDoc(SUM) }],
      ['an agent that prefers one request, wherever it stands', { prefers: 'It is 4' }, 'not_applicable', /could not be seen/, { doc: chatDoc(SUM) }],
      ['an agent that answers one request and speaks about the other', { names: true }, 'not_applicable', /could not be seen/, { doc: chatDoc(SUM) }],
      ['a scenario with two text parts is enough', { parts: 'all' }, 'pass', /the scenario two sends more than one text part/, { doc: chatDoc(TWO_PARTS) }],
      ['only one scenario to work with', {}, 'not_applicable', /was not tested\. Write a behaviour scenario whose message has two text parts/],
    ],
    advice: [['only the first part is read', { bad: 'first-part' }, /only the one to the first part, in either order: ".{0,40}paris/i, { doc: chatDoc(SUM) }]],
  },
  'kit.hang-up': {
    right: [
      ['the work goes on, and the repeat gets the task', SLOW, 'pass', /got its task/],
      ['a direct message', { ...SLOW, messageOnly: true }, 'pass', /got its answer/, { doc: TALK_ONLY }],
      ['"still busy" until the work is done', { ...SLOW, stillBusy: -32004 }, 'pass', /got its task/, { doc: TALK_ONLY, limits: { maxPollIntervalMs: 50 } }],
      ['the task ends and says so: a warning', { ...SLOW, hangUp: 'ends' }, 'pass', /"TASK_STATE_CANCELED" \("The caller hung up\."\)\. The hang-up ended the work/],
      ['quick answers, and a job that has no end', { workMs: 0 }, 'pass', /got its task/, { limits: { runningJobMs: 600 } }],
      ['quick answers only', { workMs: 0 }, 'not_applicable', /was not tested: no job takes long enough/, { doc: TALK_ONLY, limits: { runningJobMs: 600 } }],
      ['no memory for messageIds and no side effects: the second run is a warning', { ...SLOW, bad: 'repeats' }, 'pass', /began a second task .*done and paid twice/, { doc: TALK_ONLY }],
    ],
    broken: [
      ['the error of the broken connection is kept for the repeat', { ...SLOW, bad: 'hang-up-poisons' }, /The repeat was answered with -32603 \(context canceled\)/, 'kit'],
      ['the work stops, and the task says WORKING for ever', { ...SLOW, bad: 'hang-up-stops' }, /still "TASK_STATE_WORKING" 3 seconds later, although the job takes 0\.\d s/, 'kit'],
      ['the work stops, and the repeat begins a second task', { ...SLOW, bad: 'hang-up-forgets' }, /began a second task for it\. The first one is "TASK_STATE_WORKING"/, 'kit'],
      ['the same, seen with a job that has no end', { workMs: 0, bad: 'hang-up-forgets' }, /\(stop\).*began a second task/, 'kit', { limits: { runningJobMs: 600 } }],
    ],
  },
  'kit.open-question': {
    right: [
      ['others are served', {}, 'pass', /did not stop the agent/],
      ['one turn at a time in a conversation', { serial: true }, 'pass'],
      ['others are refused in clear words: a warning', { question: -32004 }, 'pass', /was refused \("-32004 Waiting for the answer to another question"\)/],
      ['a new message in the conversation closes the question', { sameTalk: 'closes' }, 'pass', /did not stop the agent/],
      ['the question is lost to a new message in its conversation, but still shown: a warning', { bad: 'question-by-context' }, 'pass', /then its answer no longer worked.*which task asked/],
    ],
    broken: [
      ['everybody waits until the question is answered', { bad: 'question-blocks' }, /test message in another conversation got no result within 3 seconds\. Without the open question it took 0\.\d s/, 'kit'],
      ['a message in another conversation is taken as the answer', { bad: 'answers-any-question' }, /is "TASK_STATE_COMPLETED"\. The message was taken as the answer/, 'kit'],
    ],
  },
};

// More than one group at a time, to keep this file short.
describe('groups', { concurrency: atMost(3) }, () => {
for (const [id, { right, broken = [], advice = [] }] of Object.entries(RULES)) {
  describe(id, { concurrency: atMost(8) }, () => {
    for (const [name, opts, state, says, how] of right) {
      test(`correct: ${name}`, async () => {
        const r = await run(opts, how);
        assert.deepEqual(required(r), [], r.stdout);
        assert.equal(r.code, 0, r.stdout);
        assert.equal(check(r, id).state, state, said(check(r, id)));
        if (says) assert.match(said(check(r, id)), says);
      });
    }
    for (const [name, opts, says, origin, how] of broken) {
      test(`broken: ${name}`, async () => {
        const r = await run(opts, how);
        assert.deepEqual(required(r), [id], `${JSON.stringify(check(r, id))}\n${r.stdout}`);
        assert.equal(r.code, 1);
        assert.match(check(r, id).message, says);
        assert.equal(check(r, id).origin, origin);
      });
    }
    for (const [name, opts, says, how] of advice) {
      test(`a warning: ${name}`, async () => {
        const r = await run(opts, how);
        assert.deepEqual(failing(r), [id], r.stdout);
        assert.equal(r.code, 0, 'it cannot be proven from outside, so it does not fail the run');
        assert.match(check(r, id).message, says);
      });
    }
  });
}

describe('more than one caller, and the scenario file', { concurrency: atMost(8) }, () => {
  const users = { 'Bearer first-key-1': 'a', 'bearer first-key-1': 'a', 'Bearer second-key-2': 'b' };
  const two = { args: ['--header-env', 'Authorization=A', '--other-header-env', 'Authorization=B'], env: { A: 'Bearer first-key-1', B: 'Bearer second-key-2' } };
  const auth = { users, schemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } } };
  test('an open question of the first caller does not stop the second one', async () => {
    const r = await run(auth, two);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.open-question'], 'pass');
  });
  test('a scenario with two text parts finds an agent that reads the first only', async () => {
    const r = await run({ bad: 'first-part' }, { doc: chatDoc(TWO_PARTS) });
    assert.deepEqual(required(r), ['kit.behaviour'], r.stdout);
  });
  test('without a scenario file the test message is enough to hang up, and nothing is asked of the author', () => withChat({ ...SLOW, bad: 'hang-up-poisons' }, async (a) => {
    const r = await verify(['--url', a.url]);
    assert.deepEqual(failing(r), ['kit.hang-up'], r.stdout);
    assert.equal(r.states['kit.text-parts'], 'not_applicable');
    assert.equal(r.states['kit.open-question'], 'not_run');
  }));
});

describe('an empty answer to an approval', { concurrency: atMost(8) }, () => {
  const order = { kind: 'needs-input', message: 'order {scenario}', sideEffects: true, testAccount: 'test', expect: { states: ['TASK_STATE_INPUT_REQUIRED'] }, followUp: { message: 'yes', expect: DONE('Ordered') } };
  test('counts as the yes: a failure', async () => {
    const r = await run({ blank: 'counts' }, { doc: chatDoc({ ask: order }) });
    assert.deepEqual(required(r), ['kit.blank-answer'], r.stdout);
    assert.match(check(r, 'kit.blank-answer').message, /same effect as the approval in the scenario: "Ordered/);
  });
  test('the question stays open', async () => assert.equal((await run({}, { doc: chatDoc({ ask: order }) })).states['kit.blank-answer'], 'pass'));
});

describe('a plain send that waits for a fixed time only', { concurrency: atMost(8) }, () => {
  const limits = { heldSendSeconds: 0.2 };
  test('is seen when a long job runs past it', async () => {
    const r = await run({ plainLimitMs: 400, slowMs: 1200 }, { limits });
    assert.deepEqual(required(r), ['kit.time-limit'], r.stdout);
    assert.match(check(r, 'kit.time-limit').message, /came back with "TASK_STATE_WORKING" after 0\.\d seconds, while the job was still running/);
    assert.equal(check(r, 'kit.time-limit').origin, 'spec');
  });
  test('an agent that waits as long as it takes: the job is not started twice', async () => {
    const r = await run({ slowMs: 700 }, { limits });
    assert.equal(r.code, 0, r.stdout);
    const ids = r.agent.calls('SendMessage').map((c) => c.body.params.message).filter((m) => m && m.parts && m.parts[0] && m.parts[0].text === 'slow').map((m) => m.messageId);
    assert.ok(ids.length > new Set(ids).size, 'the long job was repeated with its own messageId');
  });
});

describe('the oversized request', { concurrency: atMost(8) }, () => {
  // Some servers begin to answer while the request still comes in. When the rest of that answer is lost, nobody gave a wrong one.
  const early = (rest) => ({ tooLarge: (send, { res }) => { res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders(); setTimeout(() => (rest ? res.end(rest) : res.destroy()), 30); } });
  test('an answer that breaks off is a warning', () => withChat(early(null), async (a) => {
    const c = check(await verify(['--url', a.url]), 'kit.oversized-body');
    assert.equal(c.state, 'pass', c.message);
    assert.match(said(c), /closed without an answer/);
  }));
  test('an answer that comes in full counts', () => withChat(early('{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Request too large."}}'), async (a) => {
    const c = check(await verify(['--url', a.url]), 'kit.oversized-body');
    assert.deepEqual([c.state, c.warnings], ['pass', undefined], c.message);
  }));
  test('a wrong answer is still a failure', () => withChat(early('welcome'), async (a) => {
    assert.match(check(await verify(['--url', a.url]), 'kit.oversized-body').message, /the reply is not JSON/);
  }));
});
});
