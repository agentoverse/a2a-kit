// The profile agentoverse-1: the test message goes out as a run in which nobody can answer, and the step budget of the card
// counts as it is written.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chatDoc, withChat } from './helpers/chat-agent.mjs';
import { startAgent } from './helpers/fake-agent.mjs';
import { atMost, failing, tmpDir, verify, verifyPlatform, writeJson } from './helpers/harness.mjs';
import { rawNumbers } from '../skills/add-a2a/scripts/lib/card.mjs';

const dir = tmpDir();
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const required = (r) => failing(r).filter((id) => check(r, id).required);
const S = (...x) => ({ states: x.map((s) => `TASK_STATE_${s}`) });
const QUIET = { quiet: { kind: 'non-interactive', message: 'ask me', sideEffects: false, expect: S('FAILED') } };
const run = (opts, { doc = chatDoc(QUIET), by = verifyPlatform, limits, args = [], env } = {}) => withChat(opts, async (a) => Object.assign(await by(['--url', a.url, '--scenarios', file(doc), '--allow-side-effects', ...args], { env, deps: { limits } }), { agent: a }));

describe('the test message of the platform', { concurrency: atMost(4) }, () => {
  test('an agent that asks first and then fails, because nobody can answer: not ready, and the reason is named', async () => {
    const r = await run({ hello: 'asks' });
    assert.deepEqual(required(r), ['call.outcome'], r.stdout);
    const c = check(r, 'call.outcome');
    assert.match(c.message, /final state is "TASK_STATE_FAILED" \("Nobody can answer: Run this\?"\)\. Agentoverse sends its test message as a run in which nobody can answer \(agentoverse\.non_interactive: true\), and so did the tester/);
    assert.match(c.hint, /complete without a question, for example with a short help text/);
    assert.equal((await run({ hello: 'asks' }, { by: verify })).code, 0, 'a question is a fine answer in plain A2A');
  });
  test('correct: a help text when nobody can answer, and a question for a person', async () => {
    const r = await run({ hello: 'help' });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.report.warnings.filter((w) => !/unsupported-part/.test(w)), []);
    assert.match(check(r, 'call.outcome').message, /"completed"/);
    // Later checks send the same text as a person does. The question that comes back is then the usual answer.
    assert.equal(r.states['kit.open-question'], 'pass');
    assert.equal(r.states['kit.next-turn'], 'pass');
  });
  test('an agent that asks although nobody can answer: a warning here, as the profile allows it, and a failure in its scenario', async () => {
    const r = await run({ hello: 'anyway' });
    assert.match(check(r, 'call.outcome').warnings[0], /asked a question, although the request says that nobody can answer/);
    const s = await run({ bad: 'ignores-quiet' });
    assert.deepEqual(required(s), ['kit.non-interactive'], s.stdout);
  });
  test('a slow test message is a warning before it reaches the limit', async () => {
    const r = await run({ workMs: 300 }, { limits: { slowTestMessageSeconds: 0.2 } });
    assert.ok(check(r, 'call.outcome').warnings.some((w) => /took \d seconds\. Agentoverse has a limit of 1 seconds for its whole check/.test(w)));
  });
});

describe('an agent that never asks needs no non-interactive scenario', { concurrency: atMost(4) }, () => {
  const never = (over = {}) => chatDoc({ ask: null, ...over }, { notApplicable: { 'needs-input': 'The original never asks a question.' } });
  test('the tester sends an ordinary request as a run in which nobody can answer', async () => {
    const r = await run({}, { doc: never() });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.non-interactive'], 'pass');
    assert.ok(r.agent.calls('SendMessage').some((c) => c.body.params.metadata && c.body.params.message.parts[0].text === 'capital of France?'));
  });
  test('broken: it asks in such a run', async () => {
    const r = await run({}, { doc: never({ fact: { kind: 'behaviour', message: 'ask me', sideEffects: false, expect: S('COMPLETED') } }) });
    assert.equal(r.states['kit.non-interactive'], 'fail');
  });
  test('without a request to use, or when the agent does ask, it stays not run', async () => {
    assert.equal((await run({}, { doc: chatDoc() })).states['kit.non-interactive'], 'not_run');
  });
});

describe('stepBudgetSeconds as it is written', { concurrency: atMost(4) }, () => {
  const card = async (written, by = verifyPlatform) => {
    const a = await startAgent({ stepBudget: 777, cardText: (json) => json.replace('"stepBudgetSeconds":777', `"stepBudgetSeconds":${written}`) });
    try { const r = await by(['--url', a.url]); return { r, c: check(r, 'card.task-transport') }; } finally { await a.close(); }
  };
  test('a whole number from 1 to 1500, and none at all', async () => {
    for (const x of ['1', '900', '1500', 'null']) {
      const { c } = await card(x);
      assert.deepEqual([c.state, c.warnings], ['pass', undefined], x);
    }
    assert.match((await card('900')).c.message, /step budget is/);
  });
  test('what the platform ignores is a required failure that shows the number', async () => {
    for (const x of ['900.0', '9e2', '900.5', '"900"', '0', '1501', '-5']) {
      const { r, c } = await card(x);
      assert.equal(r.code, 1, x);
      assert.deepEqual([c.state, c.required], ['fail', true], x);
      assert.ok(c.message.includes(`"stepBudgetSeconds": ${x}. Agentoverse reads only a whole number from 1 to 1500, written without a point`), c.message);
    }
    const { c } = await card('900.0');
    assert.match(c.message, /Write 900$/);
    assert.match(c.hint, /protobuf writes every number in params as 900\.0/);
    assert.match(c.escalated, /does not require a step budget/);
  });
  test('an ignored number that is the default anyway changes nothing: a warning', async () => {
    const a = await startAgent({ cardText: (json) => json.replace('"required":false', '"required":false,"params":{"stepBudgetSeconds":600.0}') });
    try {
      const c = check(await verifyPlatform(['--url', a.url], { deps: { limits: { taskBudgetDefaultSeconds: 600 } } }), 'card.task-transport');
      assert.equal(c.state, 'pass');
      assert.match(c.warnings[0], /600\.0.*its default happens to be the same\. Write 600$/);
    } finally { await a.close(); }
  });
  test('the plain profile does not know this rule', async () => assert.equal((await card('900.0', verify)).c, undefined));
  test('numbers in the raw text: strings, escapes and nesting stay as they are', () => {
    assert.deepEqual(rawNumbers('{"a": "x 1.0 \\" 2.0 \\\\", "b": [1.0, -2e3, {"c": 0}], "3.0": true}'), { a: 'x 1.0 " 2.0 \\', b: [{ written: '1.0' }, { written: '-2e3' }, { c: { written: '0' } }], '3.0': true });
    assert.equal(rawNumbers('not json'), null);
  });
});
