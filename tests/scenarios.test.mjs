// Malformed scenario files are refused with exit 3 and a clear message. Nothing is sent to the agent.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startAgent } from './helpers/fake-agent.mjs';
import { verify, scenarioDoc, tmpDir, writeJson } from './helpers/harness.mjs';
import { parseScenarioFile } from '../skills/add-a2a/scripts/verify.mjs';

const dir = tmpDir();
const clone = () => JSON.parse(JSON.stringify(scenarioDoc()));
const sc = (d, id) => d.scenarios.find((s) => s.id === id);

const BAD = {
  'not JSON': () => '{ nope',
  'top level is a list': () => '[]',
  'schemaVersion missing': (d) => { delete d.schemaVersion; return d; },
  'schemaVersion 2': (d) => { d.schemaVersion = 2; return d; },
  'schemaVersion as text': (d) => { d.schemaVersion = '1'; return d; },
  'unknown top-level key': (d) => { d.extra = 1; return d; },
  'scenarios missing': (d) => { delete d.scenarios; return d; },
  'scenarios empty': (d) => { d.scenarios = []; return d; },
  'more than 50 scenarios': (d) => { d.scenarios = Array.from({ length: 51 }, (_, i) => ({ ...d.scenarios[0], id: `s${i}` })); return d; },
  'unknown kind': (d) => { sc(d, 'find').kind = 'happy-path'; return d; },
  'duplicate id': (d) => { sc(d, 'find').id = 'slow'; return d; },
  'id with an escape sequence': (d) => { sc(d, 'find').id = 'bad id\u001b[2J'; return d; },
  'message missing': (d) => { delete sc(d, 'find').message; return d; },
  'message is not text': (d) => { sc(d, 'find').message = 5; return d; },
  'a repeated text over 1 MiB': (d) => { sc(d, 'find').message = { parts: [{ text: 'xy', repeat: 600000 }] }; return d; },
  'repeat is not a whole number': (d) => { sc(d, 'find').message = { parts: [{ text: 'x', repeat: 1.5 }] }; return d; },
  'repeat without a text': (d) => { sc(d, 'find').message = { parts: [{ url: 'https://example.com/a', repeat: 2 }] }; return d; },
  'before in a behaviour scenario': (d) => { sc(d, 'find').before = [{ message: 'hi' }]; return d; },
  'before without a message': (d) => { sc(d, 'ask-text').before = [{ expect: { states: ['TASK_STATE_COMPLETED'] } }]; return d; },
  'message blank': (d) => { sc(d, 'find').message = '   '; return d; },
  'sideEffects missing': (d) => { delete sc(d, 'find').sideEffects; return d; },
  'sideEffects as text': (d) => { sc(d, 'find').sideEffects = 'no'; return d; },
  'testAccount empty': (d) => { sc(d, 'twice').testAccount = ''; return d; },
  'metadata is a list': (d) => { sc(d, 'find').metadata = []; return d; },
  'expect missing': (d) => { delete sc(d, 'find').expect; return d; },
  'expect.states empty': (d) => { sc(d, 'find').expect.states = []; return d; },
  'expect.states unknown state': (d) => { sc(d, 'find').expect.states = ['done']; return d; },
  'expect.states in short names': (d) => { sc(d, 'find').expect.states = ['completed']; return d; },
  'expect.states with an unspecified state': (d) => { sc(d, 'find').expect.states = ['TASK_STATE_UNSPECIFIED']; return d; },
  'greeting is blank': (d) => { d.greeting = '  '; return d; },
  'duplicate probe without expectAfterNewMessageId': (d) => { delete sc(d, 'twice').probe.expectAfterNewMessageId; return d; },
  'duplicate expectAfterNewMessageId without contains': (d) => { delete sc(d, 'twice').probe.expectAfterNewMessageId.contains; return d; },
  'duplicate probe without expectAfterConcurrent': (d) => { delete sc(d, 'twice').probe.expectAfterConcurrent; return d; },
  'duplicate expectAfterConcurrent without contains': (d) => { delete sc(d, 'twice').probe.expectAfterConcurrent.contains; return d; },
  'cancel probe without contains': (d) => { sc(d, 'stop').probe = { message: 'count notes', expect: { states: ['TASK_STATE_COMPLETED'] } }; return d; },
  'settleSeconds on another kind': (d) => { sc(d, 'find').settleSeconds = 5; return d; },
  'settleSeconds too large': (d) => { sc(d, 'stop').settleSeconds = 500; return d; },
  'expect.contains not a list': (d) => { sc(d, 'find').expect.contains = 'x'; return d; },
  'expect.contains empty text': (d) => { sc(d, 'find').expect.contains = ['']; return d; },
  'expect unknown key': (d) => { sc(d, 'find').expect.regex = '.*'; return d; },
  'scenario unknown key (typo)': (d) => { sc(d, 'find').sideEffect = false; return d; },
  'needs-input without followUp': (d) => { delete sc(d, 'ask-text').followUp; return d; },
  'followUp on a non-interactive scenario': (d) => { sc(d, 'no-ask').followUp = { message: 'x' }; return d; },
  'probe without contains': (d) => { delete sc(d, 'twice').probe.expect.contains; return d; },
  'probe on another kind': (d) => { sc(d, 'find').probe = { message: 'x', expect: { states: ['TASK_STATE_COMPLETED'], contains: ['x'] } }; return d; },
  'cancel that never expects canceled': (d) => { sc(d, 'stop').expect.states = ['completed']; return d; },
  'fewer than 3 kinds': (d) => { d.scenarios = d.scenarios.filter((s) => ['failure', 'duplicate'].includes(s.kind)); return d; },
  'notApplicable names an unknown kind': (d) => { d.notApplicable = { fun: 'a long enough reason' }; return d; },
  'notApplicable is a list': (d) => { d.notApplicable = []; return d; },
  'a kind is both not applicable and present': (d) => { d.notApplicable = { cancel: 'a long enough reason' }; return d; },
};

describe('malformed scenario files', () => {
  for (const [name, mutate] of Object.entries(BAD)) {
    test(`${name} -> exit 3, nothing sent`, async () => {
      const a = await startAgent();
      try {
        const out = mutate(clone());
        const file = writeJson(dir, 'bad.json', out);
        const r = await verify(['--url', a.url, '--scenarios', file, '--allow-side-effects'], { report: false });
        assert.equal(r.code, 3, `${name}: ${r.stderr}`);
        assert.match(r.stderr, /^error: scenario file: /);
        assert.equal(r.stdout, '');
        assert.equal(a.log.length, 0, 'the agent was never contacted');
        assert.ok(!r.stderr.includes('\u001b'));
      } finally { await a.close(); }
    });
  }

  test('a file over 1 MiB, a folder and a missing file', async () => {
    const big = writeJson(dir, 'big.json', ' '.repeat(1024 * 1024 + 10));
    for (const f of [big, dir, `${dir}/missing.json`]) {
      const r = await verify(['--url', 'https://example.com', '--scenarios', f], { report: false });
      assert.equal(r.code, 3, f);
      assert.match(r.stderr, /scenario file/);
    }
  });

  test('a valid file parses and the reasons for not applicable are kept', () => {
    const d = clone();
    d.notApplicable = { 'long-running': 'Answers always come in under a second.' };
    d.scenarios = d.scenarios.filter((s) => s.kind !== 'long-running');
    const p = parseScenarioFile(JSON.stringify(d));
    assert.equal(p.scenarios.length, 6);
    assert.equal(p.notApplicable['long-running'], 'Answers always come in under a second.');
    assert.deepEqual(p.scenarios.find((s) => s.id === 'find').expect.notContains, []);
  });

  test('the error message names the wire state names', async () => {
    const d = clone();
    sc(d, 'find').expect.states = ['completed'];
    const file = writeJson(dir, 'short.json', d);
    const r = await verify(['--url', 'https://example.com', '--scenarios', file], { report: false });
    assert.equal(r.code, 3);
    assert.match(r.stderr, /TASK_STATE_COMPLETED/);
  });

  test('optional fields are accepted: greeting, cancel probe and settleSeconds', () => {
    const d = clone();
    d.greeting = 'count notes';
    sc(d, 'stop').settleSeconds = 12;
    sc(d, 'stop').probe = { message: 'count notes', expect: { states: ['TASK_STATE_COMPLETED'], contains: ['Notes:'] } };
    const p = parseScenarioFile(JSON.stringify(d));
    assert.deepEqual(p.greeting, [{ text: 'count notes' }], 'a text becomes one text part');
    assert.equal(p.scenarios.find((x) => x.id === 'stop').settleSeconds, 12);
  });

  test('an unknown kind in notApplicable is answered with the kinds that can stand there', () => {
    const d = clone();
    d.notApplicable = { 'input-required': 'It never asks for more.' };
    assert.throws(() => parseScenarioFile(JSON.stringify(d)), /unknown kind "input-required"\. The kinds that can stand there are needs-input, non-interactive, long-running, cancel$/);
  });

  test('a long message: written out, or as a text that is repeated', () => {
    const d = clone();
    sc(d, 'find').message = 'x'.repeat(20001);
    sc(d, 'slow').message = { parts: [{ text: 'Sum up: ' }, { text: 'word ', repeat: 6000, mediaType: 'text/plain' }] };
    const p = parseScenarioFile(JSON.stringify(d));
    assert.equal(p.scenarios.find((x) => x.id === 'find').message[0].text.length, 20001);
    assert.deepEqual(p.scenarios.find((x) => x.id === 'slow').message[1], { text: 'word '.repeat(6000), mediaType: 'text/plain' }, 'the number is not sent');
  });

  test('optional fields are accepted: metadata and note', () => {
    const d = clone();
    sc(d, 'find').metadata = { locale: 'en' };
    sc(d, 'find').note = 'Facts recorded from the original program.';
    parseScenarioFile(JSON.stringify(d));
  });
});
