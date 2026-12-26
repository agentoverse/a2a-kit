// Scenarios for agents as they are: approval before every action, effects that nobody can count, work that must have begun
// before it is cancelled, and tokens that keep scenarios apart.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chatDoc, withChat } from './helpers/chat-agent.mjs';
import { atMost, failing, tmpDir, verify, writeJson } from './helpers/harness.mjs';

const dir = tmpDir();
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const run = (opts, doc, { limits, args = [] } = {}) => withChat(opts, async (a) => {
  const r = await verify(['--url', a.url, '--scenarios', file(doc), '--allow-side-effects', ...args], { deps: { limits } });
  return Object.assign(r, { agent: a });
});
const S = (...x) => ({ states: x.map((s) => `TASK_STATE_${s}`) });
const EFFECT = { sideEffects: true, testAccount: 'test' };
const YES = { message: 'yes' };
const texts = (r) => r.agent.calls('SendMessage').map((c) => c.body.params.message).filter((m) => m && Array.isArray(m.parts) && m.parts.length).map((m) => ({ ...m, text: m.parts[0].text }));

// More than one group at a time, to keep this file short.
describe('groups', { concurrency: atMost(3) }, () => {
describe('kit.failure: was a failure of the work seen, or only a refusal?', { concurrency: atMost(8) }, () => {
  const PDF = { parts: [{ text: 'Read this.' }, { raw: 'aGk=', mediaType: 'application/pdf', filename: 'a.pdf' }] };
  const file = { kind: 'failure', message: PDF, sideEffects: false, expect: { states: ['JSONRPC_ERROR', ...S('REJECTED').states] } };
  test('a failed task: a full pass, also next to a refusal, and an error of the agent\'s own', async () => {
    assert.equal((await run({}, chatDoc())).states['kit.failure'], 'pass');
    assert.equal((await run({ file: -32005 }, chatDoc({ file }))).states['kit.failure'], 'pass');
    // An agent that has no tasks can say it only in an error: this one has the code -32050.
    const r = await run({ messageOnly: true }, chatDoc({ ask: null, stop: null, twice: null, long: null }, { noSideEffects: 'The agent only talks.', notApplicable: { cancel: 'Every answer comes at once.', 'needs-input': 'It never asks for more.', 'long-running': 'Every answer comes at once.' } }));
    assert.equal(r.states['kit.failure'], 'pass', r.stdout);
  });
  for (const [refusal, says] of [[-32005, /file: -32005/], ['rejected', /file: TASK_STATE_REJECTED/]]) {
    test(`only refused with ${refusal}: LIMITED, and the report says what is missing`, async () => {
      const r = await run({ file: refusal }, chatDoc({ fail: null, file }));
      assert.equal(r.code, 0, r.stdout);
      const c = check(r, 'kit.failure');
      assert.equal(c.state, 'pass_limited');
      assert.match(c.message, says);
      assert.ok(r.report.limitations.some((l) => /^No failure inside the agent was seen.*by hand/.test(l)));
    });
  }
  test('broken: success in place of the refusal', async () => {
    assert.equal((await run({}, chatDoc({ fail: null, file }))).states['kit.failure'], 'fail');
  });
});
describe('cancel comes when the work has begun', { concurrency: atMost(8) }, () => {
  test('after TASK_STATE_WORKING and cancelAfterSeconds; the report says how long the task had run', async () => {
    const r = await run({ queueMs: 150 }, chatDoc({ stop: { kind: 'cancel', message: 'forever', sideEffects: false, cancelAfterSeconds: 0.3, expect: S('CANCELED') } }));
    assert.equal(r.code, 0, r.stdout);
    const ran = Number(check(r, 'kit.cancel').message.match(/cancelled after it had run for (\d+\.\d) s/)[1]);
    assert.ok(ran >= 0.4, String(ran));
  });
  test('an agent that can stop work only while it is still in the queue fails', async () => {
    const r = await run({ queueMs: 40, bad: 'stops-only-in-queue' }, chatDoc());
    assert.deepEqual(failing(r), ['kit.cancel'], r.stdout);
    assert.match(check(r, 'kit.cancel').message, /after CancelTask the task is "working"/);
  });
  test('a job that ends before the cancel', async () => {
    const r = await run({}, chatDoc({ stop: { kind: 'cancel', message: 'slow', sideEffects: false, cancelAfterSeconds: 0.4, expect: S('CANCELED') } }));
    assert.deepEqual(failing(r), ['kit.cancel']);
    assert.match(check(r, 'kit.cancel').message, /already "completed" when the tester wanted to cancel it, 0\.\d s after the message was sent\. So nothing was cancelled.*smaller cancelAfterSeconds/);
  });
  test('a message that makes the agent ask is cancelled when it asks, not before', async () => {
    const r = await run({ workMs: 120 }, chatDoc({ stop: { kind: 'cancel', message: 'ask me', sideEffects: false, expect: S('CANCELED') } }));
    assert.equal(r.code, 0, r.stdout);
    assert.match(check(r, 'kit.cancel').message, /cancelled while it waited for the caller/);
    assert.ok(!r.report.limitations.some((l) => /^stop: .*--work-count/.test(l)), 'there was no work to count');
    assert.ok(!r.report.limitations.some((l) => /stopping running work was not shown/.test(l)));
    const never = await run({}, chatDoc({ stop: { kind: 'cancel', message: 'forever', sideEffects: false, cancelAt: 'TASK_STATE_INPUT_REQUIRED', expect: S('CANCELED') } }), { limits: { taskSeconds: 0.4 } });
    assert.match(check(never, 'kit.cancel').message, /did not ask for input within 0\.4 seconds/);
  });
  test('a task that never shows WORKING, and one that asks unexpectedly: a limitation', async () => {
    const r = await run({}, chatDoc({ stop: { kind: 'cancel', message: 'order forever', ...EFFECT, expect: S('CANCELED') } }));
    assert.equal(r.code, 0, r.stdout);
    assert.ok(r.report.limitations.some((l) => /stopping running work was not shown.*followUp/.test(l)));
    const q = await run({ queueMs: 5000 }, chatDoc(), { limits: { taskSeconds: 0.2, cancelStartSeconds: 0.1 } });
    assert.ok(q.report.limitations.some((l) => /never showed TASK_STATE_WORKING/.test(l)), q.stdout);
  });
});

describe('an agent that asks for approval before every action', { concurrency: atMost(8) }, () => {
  const order = { ...EFFECT, followUp: YES };
  const doc = (over = {}) => chatDoc({
    twice: { kind: 'duplicate', message: 'order {scenario}', ...order, expect: { ...S('COMPLETED'), contains: ['Ordered'] },
      probe: { message: 'read {scenario}', expect: { ...S('COMPLETED'), contains: ['Lines: 1'] }, expectAfterNewMessageId: { ...S('COMPLETED'), contains: ['Lines: 2'] }, expectAfterConcurrent: { ...S('COMPLETED'), contains: ['Lines: 3'] } } },
    fact: { kind: 'behaviour', message: 'order {scenario}', ...order, expect: { ...S('COMPLETED'), contains: ['Ordered {scenario}'] } },
    long: { kind: 'long-running', message: 'order {scenario}', ...order, expect: S('COMPLETED') },
    stop: { kind: 'cancel', message: 'order forever', ...order, expect: S('CANCELED') },
    ...over,
  });
  test('duplicate, behaviour, long-running and cancel pass, and the approval stays in the task', async () => {
    const r = await run({}, doc());
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.duplicate'], 'pass');
    assert.match(check(r, 'kit.cancel').message, /after it had run for/);
    const yes = texts(r).filter((m) => m.text === 'yes');
    assert.ok(yes.length > 5 && yes.every((m) => m.taskId && m.contextId));
    assert.equal(r.agent.effects.length, 3 + 2, 'three orders of the duplicate scenario, one each of behaviour and long-running');
  });
  test('the same without a probe', async () => {
    const d = doc();
    delete d.scenarios.find((s) => s.id === 'twice').probe;
    const r = await run({}, d);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.duplicate'], 'pass_limited');
  });
  test('an agent that repeats an approved order fails', async () => {
    const r = await run({ bad: 'repeats' }, doc());
    assert.deepEqual(failing(r), ['kit.duplicate'], r.stdout);
  });
  test('an expectation on a step, and an agent that refuses before the step', async () => {
    const r = await run({}, doc({ fact: { kind: 'behaviour', message: 'order x', ...EFFECT, followUp: { ...YES, expect: { ...S('COMPLETED'), contains: ['nowhere'] } }, expect: S('COMPLETED') } }));
    assert.match(check(r, 'kit.behaviour').message, /^fact: follow-up: the answer does not contain "nowhere"/);
    const f = await run({}, chatDoc({ fail: { kind: 'failure', message: 'impossible', sideEffects: false, followUp: YES, expect: S('FAILED') } }));
    assert.equal(f.code, 0, f.stdout);
    assert.ok(!texts(f).some((m) => m.text === 'yes'));
  });
  test('an agent that asks in plain text gets the answer in the same conversation', async () => {
    const r = await run({}, chatDoc({ fact: { kind: 'behaviour', message: 'my name is Zdenka', sideEffects: false, followUp: { message: 'what is my name?' }, expect: { ...S('COMPLETED'), contains: ['You are Zdenka'] } } }));
    assert.equal(r.code, 0, r.stdout);
    const m = texts(r).find((x) => x.text === 'what is my name?');
    assert.ok(m.contextId && !m.taskId);
  });
  test('several questions in a needs-input scenario', async () => {
    const r = await run({}, chatDoc({ ask: { kind: 'needs-input', message: 'ask me', sideEffects: false, expect: S('INPUT_REQUIRED'), followUp: [{ message: 'red' }, { message: 'blue', expect: S('COMPLETED') }] } }));
    assert.match(check(r, 'kit.needs-input').message, /follow-up 1 of 2: the task ended "TASK_STATE_COMPLETED", but more steps follow/);
  });
});

describe('duplicate without a probe', { concurrency: atMost(8) }, () => {
  const doc = () => { const d = chatDoc(); delete d.scenarios.find((s) => s.id === 'twice').probe; return d; };
  test('LIMITED: the same task one after the other and at the same moment', async () => {
    const r = await run({}, doc());
    assert.equal(r.code, 0, r.stdout);
    const c = check(r, 'kit.duplicate');
    assert.deepEqual([c.state, c.required], ['pass_limited', true]);
    assert.match(c.limitations[0], /effects were not counted, because the scenario has no probe/);
    assert.equal(texts(r).filter((m) => /^write /.test(m.text)).length, 10);
    assert.doesNotMatch(r.stdout, /add a probe/i);
  });
  test('an agent that does the work again fails', async () => {
    const r = await run({ bad: 'repeats' }, doc());
    assert.deepEqual(failing(r), ['kit.duplicate']);
    assert.match(check(r, 'kit.duplicate').message, /got a new task/);
  });
  test('an agent that is only safe one request at a time fails', async () => {
    const r = await run({ bad: 'races' }, doc());
    assert.deepEqual(failing(r), ['kit.duplicate'], r.stdout);
    assert.match(check(r, 'kit.duplicate').message, /send \d of 8 at the same moment with the same messageId got a new task/);
  });
});

test('{scenario} keeps the count of one scenario free of another', async () => {
  const other = { kind: 'behaviour', message: 'write {T}', ...EFFECT, expect: S('COMPLETED') };
  const doc = (t) => JSON.parse(JSON.stringify(chatDoc({ stop: null, fail: { kind: 'failure', message: 'impossible', sideEffects: false, expect: S('FAILED') }, before: { ...other, kind: 'long-running' }, twice2: { ...chatDoc().scenarios.find((s) => s.id === 'twice') } }, { notApplicable: { cancel: 'Nothing can be stopped.' } })).replaceAll('{run}', t).replaceAll('{T}', t));
  const shared = await run({}, doc('{run}'));
  assert.deepEqual(failing(shared), ['kit.duplicate'], 'two duplicate scenarios count each other');
  const own = await run({}, doc('{scenario}'));
  assert.equal(own.code, 0, own.stdout);
  const tokens = check(own, 'kit.duplicate').scenarios.map((s) => s.token);
  assert.equal(new Set(tokens).size, 2);
  assert.ok(tokens.every((t) => own.agent.effects.includes(t)), 'the report names the tokens, so the test data can be found and removed');
});

test('a long-running job that ends FAILED passes, with a limitation', async () => {
  const r = await run({}, chatDoc({ long: { kind: 'long-running', message: 'impossible', sideEffects: false, expect: S('COMPLETED', 'FAILED') } }));
  assert.equal(r.states['kit.time-limit'], 'pass');
  assert.ok(r.report.limitations.some((l) => /^long: the job ended "TASK_STATE_FAILED".*did not show that the agent's longest job can succeed/.test(l)));
});

describe('parser text and traces inside a JSON-RPC error', { concurrency: atMost(8) }, () => {
  // The reply of a2a-sdk 1.4.1 to a message whose parts are a text: InvalidParamsError(data={'parseError': str(e)}),
  // which build_error_details turns into the metadata of a google.rpc.ErrorInfo.
  const sdk = (parseError) => [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'INVALID_PARAMS', domain: 'a2a-protocol.org', metadata: { parseError } }];
  test('the parseError of the Python SDK is a warning', async () => {
    const r = await run({ paramsData: sdk('Failed to parse message field: Failed to parse parts field: repeated field parts must be in [] which is hello at SendMessageRequest.message..') }, chatDoc());
    assert.equal(r.code, 0, r.stdout);
    assert.match(check(r, 'kit.wrong-params').warnings[0], /raw text of a parser.*parseError in error\.data\)$/);
  });
  test('a traceback or a path in error.data or error.message is a failure', async () => {
    for (const [opts, says] of [
      [{ paramsData: sdk('Traceback (most recent call last):\n  File "/opt/agent/x.py", line 3, in f') }, /Python stack trace/],
      [{ paramsData: { detail: 'x\n  File "/opt/agent/x.py", line 3, in f' } }, /Python stack trace/],
      [{ paramsMessage: 'TypeError: x\n    at run (/srv/agent/a.js:1:2)' }, /stack trace/],
      [{ paramsMessage: "cannot open '/srv/agent/config.yaml'" }, /file path/],
    ]) {
      const r = await run(opts, chatDoc());
      assert.deepEqual(failing(r), ['kit.wrong-params'], r.stdout);
      assert.match(check(r, 'kit.wrong-params').message, says);
    }
  });
});
});
