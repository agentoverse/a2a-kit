// Credentials: refusal of missing and wrong ones, tasks of another caller, and how a key reaches the tester.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chatDoc, withChat } from './helpers/chat-agent.mjs';
import { atMost, failing, tmpDir, verify, writeJson } from './helpers/harness.mjs';

const dir = tmpDir();
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const [A, B] = ['key-of-anna-71f0', 'key-of-bela-99c2'];
const both = (k) => [`Bearer ${k}`, `bearer ${k}`, `BEARER ${k}`];
const users = Object.fromEntries([...both(A).map((k) => [k, 'anna']), ...both(B).map((k) => [k, 'bela'])]);
const AGENT = { schemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } }, users };
const keyFile = writeJson(dir, 'key.txt', `Bearer ${A}\n`);
const otherFile = writeJson(dir, 'other=key.txt', `Bearer ${B}\n`);
const KEY = ['--header-file', `Authorization=${keyFile}`];
const TWO = [...KEY, '--other-header-file', `Authorization=${otherFile}`];

const run = (opts, { args = KEY, doc = chatDoc() } = {}) => withChat({ ...AGENT, ...opts }, async (a) => {
  const r = await verify(['--url', a.url, '--scenarios', file(doc), '--allow-side-effects', ...args]);
  assert.ok(!(r.stdout + r.stderr + r.reportText).includes(A) && !(r.stdout + r.reportText).includes(B), 'no key in the output');
  r.log = a.log;
  return r;
});

describe('kit.auth-required', { concurrency: atMost(8) }, () => {
  test('a guarded agent passes; all three methods were tried without and with a wrong key', async () => {
    const r = await run({});
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.auth-required'], 'pass');
    assert.ok(r.report.limitations.some((l) => /one caller can read or cancel another caller's task was not tested.*--other-header-file/.test(l)));
    const sent = r.log.filter((l) => l.body && !users[l.headers.authorization]);
    for (const m of ['SendMessage', 'GetTask', 'CancelTask']) {
      assert.ok(sent.some((l) => l.body.method === m && l.headers.authorization === undefined), m);
      assert.ok(sent.some((l) => l.body.method === m && /^Bearer a2a-kit-wrong-/.test(l.headers.authorization || '')), m);
    }
    const text = JSON.stringify(r.log.filter((l) => !users[l.headers.authorization]).map((l) => l.headers));
    assert.ok(!text.includes(A));
  });
  for (const [bad, says] of [
    ['open', /SendMessage without a credential: the agent did the call and started work/],
    ['any-key', /SendMessage with a wrong credential: the agent did the call/],
    ['open-get', /GetTask without a credential: the agent did the call/],
  ]) {
    test(`bad guard: ${bad}`, async () => {
      const r = await run({ bad });
      assert.deepEqual(failing(r), ['kit.auth-required'], r.stdout);
      assert.match(check(r, 'kit.auth-required').message, says);
      assert.equal(check(r, 'kit.auth-required').origin, 'spec');
      assert.equal(r.code, 1);
    });
  }
  test('the same with the platform profile', async () => {
    const r = await run({ bad: 'open' }, { args: [...KEY, '--profile', 'agentoverse-1'], doc: chatDoc({}, { notApplicable: { 'non-interactive': 'It never needs an answer to go on.' } }) });
    assert.deepEqual(failing(r).filter((x) => check(r, x).required), ['kit.auth-required'], r.stdout);
  });
  test('an agent that crashes on a wrong key', async () => {
    const r = await run({ refuse: (send) => send(500, 'Internal Server Error') });
    assert.deepEqual(failing(r), ['kit.auth-required']);
    assert.match(check(r, 'kit.auth-required').message, /HTTP 500.*Refuse with HTTP 401/);
  });
  test('an agent that refuses the call but does the work', async () => {
    const r = await run({ bad: 'works-then-refuses' });
    assert.deepEqual(failing(r), ['kit.duplicate'], r.stdout);
    assert.match(check(r, 'kit.duplicate').message, /refused it, but if the count is one too high, it did the work all the same/);
  });
  test('an odd refusal is a warning', async () => {
    const r = await run({ refuse: (send) => send(400, { error: 'no' }) });
    assert.equal(r.code, 0, r.stdout);
    assert.match(check(r, 'kit.auth-required').warnings[0], /HTTP 400\. HTTP 401 is what callers expect/);
  });
  test('the card does not say that a key is needed', async () => {
    const r = await run({ schemes: null });
    assert.equal(r.code, 0, r.stdout);
    assert.match(check(r, 'kit.auth-required').warnings[0], /Declare it in securitySchemes and securityRequirements/);
  });
  test('no key given: the message names the header, the scheme and the options, and nothing is repeated', async () => {
    const r = await run({}, { args: [] });
    assert.deepEqual(failing(r), ['call.send']);
    assert.match(check(r, 'call.send').message, /HTTP 401.*--header-file "Authorization=.*--header-env "Authorization=ENV_NAME".*"Bearer <key>"/);
    assert.equal(r.states['kit.failure'], 'not_run');
    assert.match(check(r, 'kit.failure').message, /refused the first message with HTTP 401/);
  });
  test('the scheme word in another case is a recommendation without a platform', async () => {
    const r = await run({ users: { [`Bearer ${A}`]: 'anna' } });
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /^WARN\s+auth\.scheme-case/m);
    assert.match(check(r, 'auth.scheme-case').message, /refused the scheme word "bearer" \(HTTP 401\)/);
  });
  test('a word refused with a JSON-RPC error is a refusal for the platform too', async () => {
    const r = await run({ users: { [`bearer ${A}`]: 'anna' }, refuse: (send, b) => send(200, { jsonrpc: '2.0', id: b ? b.id : null, error: { code: -32000, message: 'Unauthorized' } }) },
      { args: ['--header-file', `Authorization=${writeJson(dir, 'lower.txt', `bearer ${A}`)}`, '--profile', 'agentoverse-1'] });
    assert.equal(r.states['auth.scheme-case'], 'fail');
    assert.match(check(r, 'auth.scheme-case').message, /answered JSON-RPC error -32000/);
  });
});

describe('kit.caller-isolation', { concurrency: atMost(8) }, () => {
  test('two callers that cannot reach each other pass', async () => {
    const r = await run({}, { args: TWO });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.caller-isolation'], 'pass');
    assert.ok(!r.report.limitations.some((l) => /another caller's task/.test(l)));
  });
  for (const [bad, says] of [['shared-tasks', /^GetTask by the second caller/], ['lists-all', /^ListTasks shows/], ['cancel-by-anyone', /^CancelTask by the second caller/]]) {
    test(`bad isolation: ${bad}`, async () => {
      const r = await run({ bad }, { args: TWO });
      assert.deepEqual(failing(r), ['kit.caller-isolation'], r.stdout);
      assert.match(check(r, 'kit.caller-isolation').message, says);
    });
  }
  test('a second key that the agent refuses leaves the check not run', async () => {
    const r = await run({ users: Object.fromEntries(both(A).map((k) => [k, 'anna'])) }, { args: TWO });
    assert.equal(r.states['kit.caller-isolation'], 'not_run');
    assert.equal(r.code, 2);
  });
  test('the second key needs a first one, and must differ', async () => {
    for (const args of [TWO.slice(2), [...KEY, '--other-header-file', `Authorization=${keyFile}`]]) {
      const r = await verify(['--url', 'https://example.com', ...args], { report: false });
      assert.equal(r.code, 3);
      assert.match(r.stderr, /second credential|first caller/);
    }
  });
});

describe('--header-file', () => {
  test('bad files are refused, and the value is never shown', async () => {
    const cases = [
      [path.join(dir, 'none.txt'), /cannot be read/], [dir, /is not a file/], [writeJson(dir, 'empty.txt', '\n'), /is empty/], [writeJson(dir, 'short.txt', 'abc12'), /shorter than 8/],
      [writeJson(dir, 'two.txt', 'line-one-secret\nline-two-secret'), /not a valid header value/], [writeJson(dir, 'huge.txt', 'x'.repeat(20000)), /too large/],
    ];
    for (const [f, says] of cases) {
      const r = await verify(['--url', 'https://example.com', '--header-file', `Authorization=${f}`], { report: false });
      assert.equal(r.code, 3, f);
      assert.match(r.stderr, says);
      assert.ok(!/line-one-secret|abc12/.test(r.stderr));
    }
    for (const args of [['--header-file', 'Authorization'], ['--header-file', `Host=${keyFile}`], [...KEY, '--header-env', 'authorization=X']]) {
      assert.equal((await verify(['--url', 'https://example.com', ...args], { report: false, env: { X: 'Bearer 12345678' } })).code, 3, args.join(' '));
    }
    assert.ok(fs.existsSync(keyFile));
  });
});
