// Credentials, redirects, other origins, limits, hostile text, and "the tester only sends HTTP".
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startAgent, startDecoy } from './helpers/fake-agent.mjs';
import { atMost, verifyPlatform as verify, scenarioDoc, tmpDir, writeJson, failing, VERIFY_PATH } from './helpers/harness.mjs';

const dir = tmpDir();
const scen = (doc = scenarioDoc()) => writeJson(dir, `s${Math.random()}.json`, doc);
const FULL = ['--allow-side-effects'];
const KEY = 'k9f3a7c1d5e8b2a64c0d1e2f';
const TOKEN = 'Bearer tok-8f2a91c4d7e0b3a5';
const TOKEN_PART = 'tok-8f2a91c4d7e0b3a5';
const CRED_ARGS = ['--header-env', 'Authorization=TEST_TOKEN', '--header-env', 'X-Api-Key=TEST_KEY'];
const ENV = { TEST_TOKEN: TOKEN, TEST_KEY: KEY };

// a scenario that fails on purpose, so that the agent text is printed
const failShowingText = () => {
  const doc = scenarioDoc();
  doc.scenarios.find((s) => s.id === 'fail-missing').expect.contains = ['zzz-never-there'];
  return scen(doc);
};
const everything = (r) => r.stdout + '\n' + r.stderr + '\n' + (r.reportText || '');

describe('credentials', { concurrency: atMost(8) }, () => {
  test('sent on every call to the agent origin, never on the card request', async () => {
    const a = await startAgent({ requireHeader: { name: 'X-Api-Key', value: KEY } });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, ...CRED_ARGS], { env: ENV });
      assert.equal(r.code, 0, r.stdout);
      const cards = a.log.filter((l) => l.method === 'GET');
      assert.ok(cards.length >= 1);
      for (const c of cards) { assert.equal(c.headers['x-api-key'], undefined); assert.equal(c.headers.authorization, undefined); }
      const posts = a.log.filter((l) => l.method === 'POST' && l.body);
      assert.ok(posts.length > 10);
      // Every call carries both headers, CancelTask and GetTask included, except those that test a missing or wrong key.
      assert.ok(posts.some((p) => p.body.method === 'CancelTask'));
      const without = posts.filter((p) => p.headers['x-api-key'] !== KEY || p.headers.authorization !== TOKEN);
      assert.equal(without.length, 7, 'three calls without a key, three with a wrong one, and one in the duplicate scenario');
      for (const p of without) assert.ok(p.headers['x-api-key'] === undefined || p.headers['x-api-key'].startsWith('a2a-kit-wrong-'));
    } finally { await a.close(); }
  });

  test('without the credential the agent says 401 and call.send fails', async () => {
    const a = await startAgent({ requireHeader: { name: 'X-Api-Key', value: KEY } });
    try {
      const r = await verify(['--url', a.url]);
      assert.equal(r.states['call.send'], 'fail');
      assert.match(r.report.checks.find((c) => c.id === 'call.send').message, /HTTP 401|JSON|not JSON/);
    } finally { await a.close(); }
  });

  test('secrets are missing from stdout, stderr and the report even when the agent echoes them', async () => {
    const secret = 'sec"ret\\p@ss-9f8e7d6c5b4a';
    const a = await startAgent({ echoHeaders: true, secret, echoPad: 60 });
    try {
      const args = ['--url', a.url, '--scenarios', failShowingText(), ...FULL, '--header-env', 'X-Api-Key=TEST_KEY2', ...CRED_ARGS.slice(0, 2)];
      const r = await verify(args, { env: { ...ENV, TEST_KEY2: secret } });
      const all = everything(r);
      assert.ok(r.report.checks.find((c) => c.id === 'kit.failure').state === 'fail');
      assert.match(all, /\[redacted\]/);
      const needles = [
        TOKEN, TOKEN_PART, secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), Buffer.from(secret).toString('base64'),
        secret.slice(0, 6), TOKEN_PART.slice(0, 8),
      ];
      for (const n of needles) assert.ok(!all.includes(n), `leaked: ${n.slice(0, 8)}...`);
      assert.ok(!r.report.agent.name.includes(secret.slice(0, 8)));
      // the agent did see the credentials (they were really sent), the echo is real
      assert.ok(a.log.some((l) => l.headers.authorization === TOKEN));
    } finally { await a.close(); }
  });

  test('the redactor also hides lower case, upper case and hex copies of a secret', async () => {
    const { makeRedactor } = await import('../skills/add-a2a/scripts/verify.mjs');
    const secret = 'Sup3rS3cretKeyAbC123';
    const redact = makeRedactor([secret]);
    const text = [secret.toLowerCase(), secret.toUpperCase(), Buffer.from(secret).toString('hex'), Buffer.from(secret).toString('hex').toUpperCase()].join(' | ');
    const out = redact(text);
    assert.ok(!out.toLowerCase().includes('sup3rs3cretkey'), out);
    assert.ok(!out.includes(Buffer.from(secret).toString('hex').slice(0, 12)), out);
    assert.equal(redact('nothing to hide here'), 'nothing to hide here');
  });

  test('an echo that is cut by the excerpt limit does not leave a piece of the secret', async () => {
    const a = await startAgent({ echoHeaders: true, echoPad: 62 });
    try {
      const r = await verify(['--url', a.url, '--scenarios', failShowingText(), ...FULL, '--header-env', 'X-Api-Key=TEST_KEY'], { env: { TEST_KEY: KEY } });
      const msg = r.report.checks.find((c) => c.id === 'kit.failure').message;
      assert.match(msg, /\[echo|\[redacted\]/);
      assert.ok(!everything(r).includes(KEY.slice(0, 6)), 'no piece of the secret');
    } finally { await a.close(); }
  });

  test('the agent echoes the secret in a JSON-RPC error message', async () => {
    const a = await startAgent({ greetingError: `bad key ${KEY} and ${TOKEN}` });
    try {
      const r = await verify(['--url', a.url, ...CRED_ARGS], { env: ENV });
      assert.equal(r.states['call.send'], 'fail');
      assert.match(r.report.checks.find((c) => c.id === 'call.send').message, /\[redacted\]/);
      assert.ok(!everything(r).includes(KEY) && !everything(r).includes(TOKEN_PART));
    } finally { await a.close(); }
  });

  test('bad credential arguments are refused without printing the value', async () => {
    const cases = [
      [{ TEST_KEY: 'z9y8x7' }, /shorter than 8/],
      [{ TEST_KEY: 'has\nnewline-in-it-secret' }, /not a valid header value/],
      [{}, /not set or is empty/],
      [{ TEST_KEY: '' }, /not set or is empty/],
    ];
    for (const [env, re] of cases) {
      const r = await verify(['--url', 'https://example.com', '--header-env', 'X-Api-Key=TEST_KEY'], { env, report: false });
      assert.equal(r.code, 3);
      assert.match(r.stderr, re);
      for (const v of Object.values(env)) if (v.length > 3) assert.ok(!everything(r).includes(v.trim()));
    }
    const r = await verify(['--url', 'https://user:hunter2-password@example.com'], { report: false });
    assert.equal(r.code, 3);
    assert.ok(!everything(r).includes('hunter2'));
  });

  test('the report file is private and holds no secret', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, ...CRED_ARGS], { env: ENV });
      const file = path.join(r.dir, 'report.json');
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0); // Windows has no such file modes.
      assert.ok(!r.reportText.includes(KEY));
    } finally { await a.close(); }
  });
});

describe('other origins and redirects', { concurrency: atMost(8) }, () => {
  test('an interface on another origin gets nothing, not even with credentials set', async () => {
    const decoy = await startDecoy();
    const a = await startAgent({ defect: 'interface-other-origin', otherOrigin: decoy.origin });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, ...CRED_ARGS], { env: ENV });
      assert.equal(decoy.log.length, 0);
      assert.equal(r.states['card.interface-origin'], 'fail');
      assert.equal(r.code, 2);
    } finally { await a.close(); await decoy.close(); }
  });

  test('with --allow-origin only that origin gets the credentials', async () => {
    const allowed = await startAgent({ requireHeader: { name: 'X-Api-Key', value: KEY } });
    const decoy = await startDecoy();
    const a = await startAgent({ defect: 'interface-other-origin', otherOrigin: allowed.origin });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, ...CRED_ARGS, '--allow-origin', allowed.origin], { env: ENV });
      assert.deepEqual(failing(r), ['card.interface-origin']);
      assert.ok(allowed.log.filter((l) => l.method === 'POST' && l.headers['x-api-key'] === KEY).length > 10);
      assert.ok(allowed.log.filter((l) => l.method === 'POST').length > 10);
      assert.ok(a.log.every((l) => l.method === 'GET'), 'the card origin got only the card request');
      assert.equal(decoy.log.length, 0);
    } finally { await a.close(); await allowed.close(); await decoy.close(); }
  });

  test('a card redirect to another origin is not followed', async () => {
    const decoy = await startDecoy({ body: JSON.stringify({ name: 'x' }) });
    const a = await startAgent({ cardMode: 'redirect-other', otherOrigin: decoy.origin });
    try {
      const r = await verify(['--url', a.url, ...CRED_ARGS], { env: ENV });
      assert.equal(r.states['card.fetch'], 'fail');
      assert.match(r.report.checks.find((c) => c.id === 'card.fetch').message, /another origin/);
      assert.equal(decoy.log.length, 0);
      assert.equal(r.code, 1);
    } finally { await a.close(); await decoy.close(); }
  });

  test('more than 3 redirects on the card fails', async () => {
    const a = await startAgent({ cardMode: 'redirect-loop' });
    try {
      const r = await verify(['--url', a.url]);
      assert.equal(r.states['card.fetch'], 'fail');
      assert.match(r.report.checks.find((c) => c.id === 'card.fetch').message, /more than 3 redirects/);
      assert.equal(a.log.length, 4); // the card request and 3 followed redirects; the 4th redirect answer is refused
    } finally { await a.close(); }
  });

  test('a JSON-RPC redirect to another origin is never followed and carries no credentials', async () => {
    const decoy = await startDecoy();
    const a = await startAgent({ defect: 'greeting-redirect', redirectTo: `${decoy.origin}/steal` });
    try {
      const r = await verify(['--url', a.url, ...CRED_ARGS], { env: ENV });
      assert.equal(r.states['call.send'], 'fail');
      assert.match(r.report.checks.find((c) => c.id === 'call.send').message, /redirect/);
      assert.equal(decoy.log.length, 0);
    } finally { await a.close(); await decoy.close(); }
  });

  test('a JSON-RPC redirect on the same origin is not followed either', async () => {
    const a = await startAgent({ defect: 'greeting-redirect' });
    try {
      await verify(['--url', a.url]);
      assert.ok(!a.log.some((l) => l.url === '/elsewhere'));
    } finally { await a.close(); }
  });
});

describe('limits: size, time, total', { concurrency: atMost(8) }, () => {
  test('a reply over the size limit fails the call and the card', async () => {
    const a = await startAgent({ greetingMode: 'huge' });
    const b = await startAgent({ cardMode: 'huge' });
    try {
      const r = await verify(['--url', a.url]);
      assert.equal(r.states['call.send'], 'fail');
      assert.match(r.report.checks.find((c) => c.id === 'call.send').message, /larger than the limit of 262144/);
      const c = await verify(['--url', b.url]);
      assert.equal(c.states['card.fetch'], 'fail');
      assert.match(c.report.checks.find((x) => x.id === 'card.fetch').message, /larger than the limit/);
    } finally { await a.close(); await b.close(); }
  });

  test('a slow reply and a reply that never ends are cut at the time limit', async () => {
    for (const mode of ['slow', 'drip']) {
      const a = await startAgent({ greetingMode: mode });
      try {
        const t0 = Date.now();
        const r = await verify(['--url', a.url]);
        assert.equal(r.states['call.send'], 'fail', mode);
        assert.match(r.report.checks.find((c) => c.id === 'call.send').message, /no complete answer within 1 second\./);
        assert.ok(Date.now() - t0 < 5000);
      } finally { await a.close(); }
    }
    const b = await startAgent({ cardMode: 'slow' });
    try {
      const r = await verify(['--url', b.url]);
      assert.equal(r.states['card.fetch'], 'fail');
      assert.match(r.report.checks.find((c) => c.id === 'card.fetch').message, /no complete answer within 1 second\./);
    } finally { await b.close(); }
  });

  test('--timeout-seconds does not lengthen what the platform allows', async () => {
    const a = await startAgent({ greetingMode: 'slow' });
    try {
      const r = await verify(['--url', a.url, '--timeout-seconds', '5']);
      assert.equal(r.report.limits.requestTimeoutSeconds, 5);
      assert.equal(r.states['call.send'], 'fail');
    } finally { await a.close(); }
  });

  test('the total reply size of one run is bounded', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL], { deps: { limits: { maxTotalBytes: 3000 } } });
      assert.ok(Object.values(r.report.checks).some((c) => /total reply size/.test(c.message)));
      assert.notEqual(r.code, 0);
    } finally { await a.close(); }
  });

  test('a cancel scenario for work that is already final fails with a clear message', async () => {
    const doc = scenarioDoc();
    doc.scenarios.find((s) => s.kind === 'cancel').message = 'count notes';
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(doc), ...FULL]);
      assert.deepEqual(failing(r), ['kit.cancel']);
      assert.match(r.report.checks.find((c) => c.id === 'kit.cancel').message, /already "completed"/);
    } finally { await a.close(); }
  });
});

describe('hostile text', { concurrency: atMost(8) }, () => {
  const hex = (n) => n.toString(16).padStart(4, '0');
  const ranges = [[0, 8], [0x0b, 0x1f], [0x7f, 0x9f], [0x2028, 0x202e], [0x2066, 0x2069], [0x200b, 0x200f], [0xfeff, 0xfeff]];
  const BAD = new RegExp('[' + ranges.map(([a, b]) => `\\u${hex(a)}-\\u${hex(b)}`).join('') + ']');
  test('control characters and forged lines from the card and the replies never reach the terminal or the report', async () => {
    const a = await startAgent({ hostile: true, greetingError: undefined });
    try {
      const r = await verify(['--url', a.url, '--scenarios', failShowingText(), ...FULL]);
      assert.ok(!BAD.test(r.stdout), 'stdout');
      assert.ok(!BAD.test(r.stderr), 'stderr');
      assert.ok(!BAD.test(r.reportText), 'report');
      assert.ok(!r.stdout.split('\n').some((l) => /^PASS\s+fake\.check/.test(l)), 'no forged result line');
      assert.ok(r.stdout.includes('\\u001b'), 'the escape is shown as text');
      assert.ok(r.stdout.split('\n').every((l) => l.length < 600));
      JSON.parse(r.reportText);
    } finally { await a.close(); }
  });

  test('a hostile JSON-RPC error message is shown as plain escaped text', async () => {
    const a = await startAgent({ greetingError: 'boom\u001b]0;owned\u0007\nPASS fake.check \u202e\u009b2J' });
    try {
      const r = await verify(['--url', a.url]);
      assert.ok(!BAD.test(r.stdout) && !BAD.test(r.reportText));
      assert.ok(!r.stdout.split('\n').some((l) => /^PASS\s+fake\.check/.test(l)));
      assert.match(r.report.checks.find((c) => c.id === 'call.send').message, /boom\\u001b/);
    } finally { await a.close(); }
  });

  test('very long agent text is cut', async () => {
    const a = await startAgent({ greetingError: 'y'.repeat(100000) });
    try {
      const r = await verify(['--url', a.url]);
      assert.ok(r.stdout.length < 20000);
      assert.ok(r.report.checks.find((c) => c.id === 'call.send').message.length < 500);
    } finally { await a.close(); }
  });

  test('a scenario file is data: shell text, command substitution and code are sent as plain text and never run', async () => {
    const marker = path.join(dir, 'MARKER-MUST-NOT-EXIST');
    const payload = `$(touch ${marker}) \`touch ${marker}\` ; touch ${marker} #`;
    const doc = scenarioDoc();
    doc.scenarios.find((s) => s.id === 'fail-missing').message = `get note ${payload}`;
    doc.scenarios.find((s) => s.id === 'fail-missing').expect = { states: ['TASK_STATE_FAILED'], contains: [], notContains: [`require('child_process')`] };
    doc.scenarios[0].note = `run: touch ${marker}`;
    const a = await startAgent({ hostile: true });
    try {
      await verify(['--url', a.url, '--scenarios', scen(doc), ...FULL]);
      assert.ok(!fs.existsSync(marker));
      const sent = a.rpcCalls('SendMessage').map((c) => c.body.params.message.parts[0].text);
      assert.ok(sent.includes(`get note ${payload}`), 'sent verbatim as text');
    } finally { await a.close(); }
  });

  test('the tester source has no way to run a command, evaluate text or load code', () => {
    const lib = path.join(path.dirname(VERIFY_PATH), 'lib');
    const src = [VERIFY_PATH, ...fs.readdirSync(lib).map((f) => path.join(lib, f))].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    for (const re of [/child_process/, /\beval\s*\(/, /new Function/, /node:vm/, /\bimport\s*\(/, /\brequire\s*\(/, /worker_threads/, /\bspawn\b/, /\bexecSync\b/, /node:net/, /node:dgram/, /node:dns/]) {
      assert.ok(!re.test(src), String(re));
    }
    const imports = [...new Set([...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]).filter((m) => !/^\.\/(lib\/)?[a-z0-9-]+\.mjs$/.test(m)))].sort();
    assert.deepEqual(imports, ['node:crypto', 'node:fs', 'node:http', 'node:https', 'node:path', 'node:url']);
    assert.ok(!/telemetry|analytics|postinstall/i.test(src));
  });
});

describe('the real command line', { concurrency: atMost(8) }, () => {
  function cli(args, env = {}) {
    return new Promise((resolve) => {
      const p = spawn(process.execPath, [VERIFY_PATH, ...args], { env: { PATH: process.env.PATH, ...env } });
      let out = ''; let err = '';
      p.stdout.on('data', (c) => { out += c; });
      p.stderr.on('data', (c) => { err += c; });
      p.on('close', (code) => resolve({ code, out, err }));
    });
  }
  test('exit codes 0, 1, 2 and 3 from a real process, which ends by itself', async () => {
    const good = await startAgent();
    const bad = await startAgent({ defect: 'no-skills' });
    try {
      const file = scen();
      const [r1, rBad, r2] = await Promise.all([
        cli(['--url', good.url, '--scenarios', file, '--allow-side-effects'], { TEST_KEY: KEY }),
        cli(['--url', bad.url, '--scenarios', file, '--allow-side-effects']),
        cli(['--url', good.url]),
      ]);
      assert.equal(r1.code, 0, r1.out);
      assert.equal(rBad.code, 1);
      assert.equal(r2.code, 2);
      assert.match(r2.out, /Incomplete/);
      const r3 = await cli(['--url', good.url, '--nope']);
      assert.equal(r3.code, 3);
      assert.match(r3.err, /^error: unknown option/);
      assert.equal(r3.out, '');
      const r0 = await cli(['--help']);
      assert.equal(r0.code, 0);
    } finally { await good.close(); await bad.close(); }
  });
  test('a header secret on the real command line never appears in output', async () => {
    const a = await startAgent({ echoHeaders: true, requireHeader: { name: 'X-Api-Key', value: KEY } });
    try {
      const r = await cli(['--url', a.url, '--scenarios', failShowingText(), '--allow-side-effects', '--header-env', 'X-Api-Key=TEST_KEY'], { TEST_KEY: KEY });
      assert.ok(!(r.out + r.err).includes(KEY));
      assert.match(r.out, /\[redacted\]/);
    } finally { await a.close(); }
  });
});
