// The default profile: what a caller sends at a bad moment or in a bad form. For every rule there are correct agents that
// behave in unusual ways and must pass, and a broken one that must fail on that check and on no other.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chatDoc, MEMORY, withChat } from './helpers/chat-agent.mjs';
import { atMost, failing, tmpDir, verify, writeJson } from './helpers/harness.mjs';

const dir = tmpDir();
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const required = (r) => failing(r).filter((id) => check(r, id).required);
const run = (opts, { doc = chatDoc({ memory: MEMORY }), limits, args = ['--allow-side-effects'] } = {}) => withChat(opts, async (a) => Object.assign(await verify(['--url', a.url, '--scenarios', file(doc), ...args], { deps: { limits } }), { agent: a }));
const DONE = (contains) => ({ states: ['TASK_STATE_COMPLETED'], contains: [contains] });

// check -> correct agents: [name, agent, state, what a message or a warning of the check says]; broken ones: the same.
const RULES = {
  'kit.empty-text': {
    right: [
      ['a help text', {}, 'pass'],
      ['a rejected task', { empty: 'rejected' }, 'pass'],
      ['the error -32602', { empty: -32602 }, 'pass'],
      ['a direct message', { messageOnly: true }, 'pass'],
    ],
    wrong: [['-32603 from an SDK helper', { bad: 'empty-internal' }, /empty text was answered with -32603 \(Message\.text cannot be empty\)/]],
  },
  'kit.unsupported-part': {
    right: [
      ['the error -32005', { file: -32005 }, 'pass', /refused .*application\/pdf.* with -32005/],
      ['a rejected task without a reason', { file: 'rejected' }, 'pass', /TASK_STATE_REJECTED/],
      ['an answer that says the file was left out', { file: 'says' }, 'pass', /speaks about it/],
      ['reading the file although the card does not say so', {}, 'pass', /speaks about it/],
      ['a card that accepts everything', { bad: 'ignores-parts', card: { defaultInputModes: ['*/*'] } }, 'not_applicable'],
      ['-32603 is a refusal, with a warning', { file: -32603 }, 'pass', /-32005 \(content type not supported\)/],
    ],
    advice: [['a file that is ignored', { bad: 'ignores-parts' }, /answered as if the part were not there \("Hello!"\)/]],
  },
  'kit.cancel-queued': {
    right: [
      ['one turn at a time, and a waiting turn is cancelled at once', { serial: true }, 'pass'],
      ['a cancel that is answered at once and done later', { serial: true, cancelMs: 60 }, 'pass'],
      ['a second message is refused while the first runs', { busy: -32004 }, 'pass', /refused .* with -32004/],
      ['a cancel that takes long, but is answered: a warning', { serial: true, cancelAnswerMs: 120 }, 'pass', /answered after 0\.\d seconds/, { slowCancelSeconds: 0.05 }],
    ],
    wrong: [
      ['the cancel waits for the turn in front', { serial: true, bad: 'cancel-waits-for-turn' }, /CancelTask: no complete answer within 0\.5 seconds.*the first was still running/, { requestTimeoutSeconds: 0.5 }],
      ['the same, when the turn in front ends before the time limit', { serial: true, bad: 'cancel-waits-for-turn', foreverMs: 500 }, /answered after 0\.\d seconds, when the first task was over/, { slowCancelSeconds: 0.05 }],
    ],
  },
  'kit.blank-answer': {
    right: [
      ['the same question again', {}, 'pass', /still open/],
      ['an error, and the question stays', { blank: -32602 }, 'pass', /still open/],
      ['the task ends and says why: a warning, because A2A allows it', { blank: 'refused' }, 'pass', /the question is lost/],
      ['an empty line has a meaning: a warning', { blank: 'counts' }, 'pass', /must never count as a yes/],
    ],
    wrong: [
      ['-32603', { bad: 'blank-internal' }, /empty answer to its question was answered with -32603/],
      ['the task ends without a word', { bad: 'blank-ends' }, /ended the task as "TASK_STATE_REJECTED", with no word/],
    ],
  },
  'kit.repeat-mode': {
    right: [
      ['the repeat waits', {}, 'pass', /waited/],
      ['an agent that forgets cancelled tasks', { purge: true }, 'pass'],
      ['a repeat with returnImmediately that is held: a warning', { bad: 'repeat-held' }, 'pass', /held for more than 0\.2 seconds/, { heldSendSeconds: 0.2 }],
    ],
    wrong: [['a plain repeat comes back unfinished', { bad: 'repeat-unfinished' }, /repeat came back at once with "TASK_STATE_WORKING"/, undefined, 'spec']],
  },
  'kit.parallel-turns': {
    right: [
      ['both turns at once', {}, 'pass'],
      ['one turn after the other', { serial: true }, 'pass'],
      ['one of the two is refused', { busy: -32004 }, 'pass', /refuses one of two messages/],
    ],
    wrong: [
      ['each turn writes back an old copy of the memory, and the greeting ends last', { bad: 'lost-turn' }, /did not know what one of them had said: "I do not know your name/],
      ['the same, and the greeting ends last only when it is sent first', { bad: 'lost-turn', firstMs: 60 }, /did not know what one of them had said/],
    ],
  },
  'kit.running-task': {
    right: [
      ['an error', {}, 'pass', /refused with -32004/],
      ['both messages are answered in the task', { running: 'join' }, 'pass', /was answered/],
      ['-32603 is a refusal, with a warning', { running: -32603 }, 'pass', /task is still running/],
      ['answers with messages only', { messageOnly: true }, 'not_applicable'],
    ],
    wrong: [['the result of the first message, as if it were the answer', { bad: 'answers-old' }, /was lost: .*result of the first message \(long\).*new one \(fact\)/]],
  },
  'kit.refused-retry': {
    right: [
      ['the same error again', { streaming: true }, 'pass', /also when it is streamed/],
      ['no streaming', {}, 'pass'],
    ],
    wrong: [
      ['the repeat of a refused streaming send hangs', { streaming: true, bad: 'stream-retry-hangs' }, /SendStreamingMessage .*sent again with the same messageId: no complete answer/, { requestTimeoutSeconds: 0.5 }],
      ['the repeat of a refused send hangs', { bad: 'retry-hangs' }, /SendMessage .*sent again with the same messageId: no complete answer/, { requestTimeoutSeconds: 0.5 }],
    ],
  },
};
const MESSAGES_ONLY = chatDoc({ ask: null, stop: null, twice: null, long: null, memory: MEMORY }, { noSideEffects: 'The agent only talks and stores nothing.', notApplicable: { cancel: 'Every answer comes at once.', 'needs-input': 'It never asks for more.', 'long-running': 'Every answer comes at once.' } });

// More than one group at a time, to keep this file short.
describe('groups', { concurrency: atMost(3) }, () => {
for (const [id, { right, wrong = [], advice = [] }] of Object.entries(RULES)) {
  describe(id, { concurrency: atMost(8) }, () => {
    for (const [name, opts, state, says, limits] of right) {
      test(`correct: ${name}`, async () => {
        const r = await run(opts, { limits, ...(opts.messageOnly ? { doc: MESSAGES_ONLY } : {}) });
        assert.deepEqual(required(r), [], r.stdout);
        assert.equal(r.code, 0, r.stdout);
        const c = check(r, id);
        assert.equal(c.state, state, c.message);
        if (says) assert.match([c.message, ...(c.warnings || [])].join('\n'), says);
      });
    }
    for (const [name, opts, says, limits, origin = 'kit'] of wrong) {
      test(`broken: ${name}`, async () => {
        const r = await run(opts, { limits });
        assert.deepEqual(required(r), [id], r.stdout);
        assert.equal(r.code, 1);
        assert.match(check(r, id).message, says);
        assert.equal(check(r, id).origin, origin);
      });
    }
    for (const [name, opts, says] of advice) {
      test(`a warning: ${name}`, async () => {
        const r = await run(opts);
        assert.deepEqual(failing(r), [id], r.stdout);
        assert.equal(r.code, 0, 'it cannot be proven from outside, so it does not fail the run');
        assert.match(r.stdout, new RegExp(`^WARN +${id.replace('.', '\\.')}`, 'm'));
        assert.match(check(r, id).message, says);
      });
    }
  });
}

describe('kit.card-examples', { concurrency: atMost(8) }, () => {
  const card = (examples) => ({ card: { skills: [{ id: 'talk', name: 'Chat', description: 'Talks', tags: ['chat'], examples }] } });
  const fact = (message, expect = DONE('Hello!'), more = {}) => ({ kind: 'behaviour', message, sideEffects: false, expect, ...more });
  test('an example is used when a scenario sends it: in other letter case or quotes, in a turn, as a follow-up', async () => {
    const r = await run(card(['Capital of France?', 'my name is Zdenka', 'ask me', 'red', '\u201cCapital of France\u201d']));
    assert.equal(r.states['kit.card-examples'], 'pass', r.stdout);
  });
  test('used too: with the token of the run, as data, in two parts, without letters, with angle brackets that work', async () => {
    const doc = chatDoc({ a: fact('Greet test-{scenario}'), b: fact('{run} Greet all'), c: fact({ parts: [{ data: { b: [1], a: 'x' } }] }), d: fact({ parts: [{ text: 'Sort this' }, { text: 'b a' }] }, { states: ['TASK_STATE_COMPLETED'] }), e: fact('???'), f: fact('say <name>') });
    const r = await run(card(['Greet test', 'Greet all', '{"a": "x", "b": [1]}', 'Sort this b a', '???', 'say <name>']), { doc });
    assert.equal(r.states['kit.card-examples'], 'pass', check(r, 'kit.card-examples').message);
  });
  test('not shown to work: each with its reason', async () => {
    const doc = chatDoc({ a: fact('Greet all the people'), b: fact('two plus two in C++') });
    const cases = { 'greet all': /a sends it only with more text around it/, 'two plus two in C#': /no scenario sends it/, impossible: /only fail sends it, and that scenario expects a failure or cancels it/, forever: /only stop sends it/, 'Pitch\nproduct: <product name>': /it has a placeholder, and callers send an example as it is/ };
    for (const [example, why] of Object.entries(cases)) {
      const r = await run(card([example]), { doc });
      assert.equal(r.code, 0, r.stdout);
      assert.match(check(r, 'kit.card-examples').message, why, example);
    }
  });
  test('an example that no scenario uses is a warning that names it, and it is never sent', async () => {
    const r = await run(card(['capital of France?', 'Delete all my notes']));
    assert.equal(r.code, 0, r.stdout);
    const c = check(r, 'kit.card-examples');
    assert.deepEqual([c.state, c.required], ['fail', false]);
    assert.match(c.message, /^1 of 2 examples in the card is not shown to work\. "Delete all my notes" \(skill talk\): no scenario sends it/);
    assert.ok(r.report.warnings.some((w) => /Delete all my notes/.test(w)));
    assert.ok(!r.agent.log.some((l) => JSON.stringify(l.body || '').includes('Delete all my notes')));
  });
  test('a word inside another word is not a use', async () => {
    assert.equal((await run(card(['ran']))).states['kit.card-examples'], 'fail', '"France" holds "ran"');
  });
  test('no examples, or no scenario file', async () => {
    assert.equal((await run({})).states['kit.card-examples'], 'not_applicable');
    await withChat(card(['hi']), async (a) => assert.equal((await verify(['--url', a.url])).states['kit.card-examples'], 'not_run'));
  });
});

describe('the scenarios decide what is sent', { concurrency: atMost(8) }, () => {
  const order = { message: 'order {scenario}', sideEffects: true, testAccount: 'test' };
  test('without --allow-side-effects no job with an effect is started', async () => {
    const doc = chatDoc({ twice: null, ask: { kind: 'needs-input', ...order, expect: { states: ['TASK_STATE_INPUT_REQUIRED'] }, followUp: { message: 'yes', expect: DONE('Ordered') } }, stop: { kind: 'cancel', ...order, message: 'order forever', expect: { states: ['TASK_STATE_CANCELED'] } } });
    const r = await run({}, { doc, args: [] });
    assert.equal(r.code, 2);
    assert.equal(r.states['kit.cancel-queued'], 'not_run');
    assert.equal(r.states['kit.blank-answer'], 'not_run');
    assert.ok(!r.agent.log.some((l) => /"order /.test(JSON.stringify(l.body || ''))));
  });
  test('an empty answer to an approval leaves no effect behind', async () => {
    const doc = chatDoc({ ask: { kind: 'needs-input', ...order, expect: { states: ['TASK_STATE_INPUT_REQUIRED'] }, followUp: { message: 'yes', expect: DONE('Ordered') } } });
    const r = await run({}, { doc });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.agent.effects.filter((e) => !/^[0-9a-f]{8}$/.test(e)).length, 0);
    assert.equal(new Set(r.agent.effects).size, 2, 'one order, and the writes of the duplicate scenario');
  });
  test('no conversation in the file: nothing is sent at the same moment', async () => {
    assert.equal((await run({}, { doc: chatDoc() })).states['kit.parallel-turns'], 'not_applicable');
  });
  test('a file with a long job but no cancel scenario: the repeat is watched until the job ends', async () => {
    const doc = () => chatDoc({ stop: null }, { notApplicable: { cancel: 'The work cannot be stopped once begun.' } });
    assert.equal((await run({}, { doc: doc() })).states['kit.repeat-mode'], 'pass');
    assert.deepEqual(required(await run({ bad: 'repeat-unfinished' }, { doc: doc() })), ['kit.repeat-mode']);
  });
  test('every job the tester started is over at the end', async () => {
    const r = await run({ serial: true });
    const open = [...r.agent.tasks.values()].filter((t) => ['TASK_STATE_WORKING', 'TASK_STATE_SUBMITTED'].includes(t.status.state));
    assert.deepEqual(open.map((t) => t.id), []);
  });
});
});
