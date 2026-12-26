// Scenario files that would let a broken agent pass are refused, and the newer fields are checked.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chatDoc, MEMORY } from './helpers/chat-agent.mjs';
import { scenarioDoc } from './helpers/harness.mjs';
import { applyRunToken, parseScenarioFile } from '../skills/add-a2a/scripts/verify.mjs';
import { applyTokens } from '../skills/add-a2a/scripts/lib/scenario-file.mjs';

const parse = (doc, o) => parseScenarioFile(JSON.stringify(doc), o);
const done = { states: ['TASK_STATE_COMPLETED'] };
const refused = (doc, says) => assert.throws(() => parse(doc), says);
const change = (id, fn) => { const d = JSON.parse(JSON.stringify(scenarioDoc())); fn(d.scenarios.find((s) => s.id === id), d); return d; };

describe('expectations that contradict the kind', () => {
  test('failure, non-interactive, needs-input', () => {
    refused(change('fail-missing', (s) => { s.expect.states.push('TASK_STATE_COMPLETED'); }), /failure scenario, so expect\.states must not include TASK_STATE_COMPLETED/);
    refused(change('no-ask', (s) => { s.expect.states.push('TASK_STATE_INPUT_REQUIRED'); }), /must not include TASK_STATE_INPUT_REQUIRED/);
    refused(change('ask-text', (s) => { s.expect.states.push('TASK_STATE_COMPLETED'); }), /must be \["TASK_STATE_INPUT_REQUIRED"\]/);
  });
  test('three duplicate probes with fewer than three texts', () => {
    refused(change('twice', (s) => { s.probe.expectAfterConcurrent = s.probe.expect; }), /different text after one, two and three effects/);
    parse(change('twice', (s) => { delete s.probe; }));
  });
});

describe('the newer fields', () => {
  const one = (s) => chatDoc({ x: { kind: 'behaviour', sideEffects: false, message: 'hi', expect: done, ...s } });
  test('good ones', () => {
    parse(one({ message: { parts: [{ data: null }, { url: 'https://example.test/a.png', mediaType: 'image/png' }, { raw: 'AA==' }] } }));
    parse(one({ expect: { ...done, matches: ['(?i)a|b'], notMatches: ['\\d{4}'], containsAny: ['a', 'b'], parts: [{ type: 'data' }] } }));
    parse(chatDoc({ memory: MEMORY }));
    parse(chatDoc({ twice: { ...chatDoc().scenarios.find((s) => s.id === 'twice'), probe: { message: 'read', expect: { ...done, matches: ['\\b1\\b'] }, expectAfterNewMessageId: { ...done, matches: ['\\b2\\b'] }, expectAfterConcurrent: { ...done, matches: ['\\b3\\b'] } } } }));
  });
  test('bad ones', () => {
    refused(one({ message: { parts: [] } }), /1 to 20 parts/);
    refused(one({ message: { parts: [{ text: 'a', url: 'https://x.test' }] } }), /exactly one of/);
    refused(one({ message: { parts: [{ raw: 'not base64!' }] } }), /base64/);
    refused(one({ message: { parts: [{ url: 'file:///etc/passwd' }] } }), /must start with https/);
    refused(one({ message: { parts: [{ file: 'a.txt' }] } }), /unknown property "file"/);
    refused(one({ expect: { ...done, matches: ['(a'] } }), /matches\[0\] cannot be used as a pattern: a \( has no \)/);
    refused(one({ expect: { ...done, matches: 'a' } }), /list of at most 20/);
    refused(one({ expect: { ...done, parts: [{ type: 'image' }] } }), /type must be one of/);
    refused(one({ expect: { ...done, parts: [{ type: 'file', contains: ['x'] }] } }), /only for text and data/);
  });
  test('turns', () => {
    const with_ = (over) => chatDoc({ memory: { ...MEMORY, ...over } });
    refused(with_({ freshContext: undefined }), /freshContext is required/);
    refused(with_({ freshContext: { expect: done } }), /must differ from the last turn/);
    refused(with_({ turns: MEMORY.turns.slice(0, 1) }), /2 to 10 turns/);
    refused(with_({ message: 'x' }), /belong inside each turn/);
    refused(with_({ kind: 'failure' }), /only for behaviour/);
    refused(one({ freshContext: { expect: done } }), /only used with turns/);
  });
  test('follow-up steps', () => {
    parse(one({ followUp: { message: 'yes' } }));
    parse(one({ followUp: [{ message: 'yes', expect: { states: ['TASK_STATE_INPUT_REQUIRED'] } }, { message: 'yes' }] }));
    refused(one({ followUp: [] }), /1 to 10 steps/);
    refused(one({ followUp: [{ expect: done }] }), /followUp\[0\]\.message/);
    refused(chatDoc({ memory: { ...MEMORY, followUp: { message: 'yes' } } }), /belong there, not in followUp/);
    refused(change('no-ask', (s) => { s.followUp = { message: 'yes' }; }), /nobody is there to answer/);
    refused(change('ask-text', (s) => { delete s.followUp.expect; }), /expect must be an object/);
  });
  test('when to cancel', () => {
    const at = (over) => parse(chatDoc({ stop: { kind: 'cancel', message: 'forever', sideEffects: false, expect: { states: ['TASK_STATE_CANCELED'] }, ...over } })).scenarios.find((s) => s.id === 'stop');
    assert.equal(at({}).cancelAt, 'working');
    assert.equal(at({ message: 'ask me' }).cancelAt, 'input-required', 'the needs-input scenario shows that this message makes the agent ask');
    assert.equal(at({ cancelAt: 'TASK_STATE_INPUT_REQUIRED' }).cancelAt, 'input-required');
    assert.equal(at({ cancelAfterSeconds: 0 }).cancelAfterSeconds, 0);
    assert.throws(() => at({ cancelAfterSeconds: -1 }), /0 to 600/);
    assert.throws(() => at({ cancelAt: 'TASK_STATE_COMPLETED' }), /cancelAt must be/);
    refused(one({ cancelAfterSeconds: 3 }), /only for cancel/);
  });
  test('{scenario} differs between scenarios, {run} does not', () => {
    const d = chatDoc({ x: { kind: 'behaviour', sideEffects: false, message: '{run} {scenario}', expect: done }, y: { kind: 'behaviour', sideEffects: false, message: '{run} {scenario}', expect: { ...done, contains: ['{scenario}'] } } });
    let n = 0;
    const p = applyTokens(parse(d), 'aaaa0000', () => `bbbb000${n++}`);
    const [x, y] = ['x', 'y'].map((id) => p.scenarios.find((s) => s.id === id));
    assert.equal(x.message[0].text, `aaaa0000 ${x.token}`);
    assert.notEqual(x.token, y.token);
    assert.deepEqual(y.expect.contains, [y.token]);
  });
  test('{run} works inside parts, turns and patterns', () => {
    const p = applyRunToken(parse(one({ message: { parts: [{ data: { id: '{run}' } }] }, expect: { ...done, matches: ['^{run}$'] } })), 'abcd1234');
    const s = p.scenarios.find((x) => x.id === 'x');
    assert.deepEqual(s.message, [{ data: { id: 'abcd1234' } }]);
    assert.deepEqual(s.expect.matches, ['^abcd1234$']);
  });
  test('without side effects two kinds are enough', () => {
    const small = chatDoc({ ask: null, stop: null, long: null, twice: null });
    refused(small, /at least 3 different kinds/);
    parse({ ...small, noSideEffects: 'The agent only computes an answer.' });
  });
});
