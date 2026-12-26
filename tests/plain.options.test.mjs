// Options, the profile files, origins, and the report file.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startChat, withChat } from './helpers/chat-agent.mjs';
import { PLAIN_PROFILE_PATH, tmpDir, verify, writeJson } from './helpers/harness.mjs';
import { KIT_VERSION, parseArgs } from '../skills/add-a2a/scripts/verify.mjs';
import { isPrivateHost, sameOrigin } from '../skills/add-a2a/scripts/lib/options.mjs';
import { leakIn } from '../skills/add-a2a/scripts/lib/text.mjs';

const dir = tmpDir();
const usage = async (args, says) => {
  const r = await verify(args, { report: false });
  assert.equal(r.code, 3, `${args.join(' ')}: ${r.stdout}`);
  if (says) assert.match(r.stderr, says);
};
const U = ['--url', 'https://example.com'];

test('--version prints the version and nothing else', async () => {
  const r = await verify(['--version'], { report: false });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, `${KIT_VERSION}\n`);
});

test('every option of the parser is in --help and in tester.md', async () => {
  const help = (await verify(['--help'], { report: false })).stdout;
  const md = fs.readFileSync(new URL('../skills/add-a2a/references/tester.md', import.meta.url), 'utf8');
  const src = fs.readFileSync(new URL('../skills/add-a2a/scripts/lib/options.mjs', import.meta.url), 'utf8');
  const names = new Set([...src.slice(src.indexOf('const TEXT'), src.indexOf('export function parseArgs')).matchAll(/'(--[a-z-]+)'/g)].map((m) => m[1]));
  assert.ok(names.size > 20);
  for (const n of names) { assert.ok(help.includes(n), `${n} in --help`); assert.ok(md.includes(`\`${n}`), `${n} in tester.md`); }
});

test('profiles: plain by default, the platform only when asked', async () => {
  assert.equal(parseArgs(U).profile, null);
  await usage([...U, '--profile', 'nope'], /--profile must be one of a2a-1\.0, agentoverse-1/);
  await usage([...U, '--profile', 'a2a-1.0', '--profile-url', 'https://example.com/p'], /--profile-url belongs to/);
  await usage([...U, '--profile', 'agentoverse-1', '--task-seconds', '900'], /the platform sets these limits/);
});

test('numbers have a range', async () => {
  for (const [o, max] of [['--timeout-seconds', 600], ['--task-seconds', 7200], ['--run-seconds', 86400], ['--max-reply-mb', 100], ['--big-body-mb', 50]]) {
    await usage([...U, o, '0'], new RegExp(`${o} must be a whole number from 1 to ${max}`));
    await usage([...U, o, String(max + 1)]);
    assert.doesNotThrow(() => parseArgs([...U, o, String(max)]));
  }
});

test('the options reach the run and the report', () => withChat({}, async (a) => {
  const r = await verify(['--url', a.url, '--timeout-seconds', '7', '--task-seconds', '400', '--run-seconds', '99', '--max-reply-mb', '3', '--big-body-mb', '1']);
  assert.deepEqual(r.report.limits, { taskSeconds: 400, requestTimeoutSeconds: 7, runSeconds: 99, maxReplyBytes: 3 * 1048576, bigBodyBytes: 1048576 });
}));

describe('plain http to a private address', () => {
  test('refused without the option, and the message names it', async () => {
    await usage(['--url', 'http://192.168.1.20:8080'], /--allow-insecure-http http:\/\/192\.168\.1\.20:8080/);
    await usage(['--url', 'http://host.docker.internal:8080'], /--allow-insecure-http/);
    await usage(['--url', 'http://192.168.1.20:8080', '--allow-insecure-http', 'http://192.168.1.21:8080'], /must use https/);
  });
  test('never for a public address', async () => {
    for (const x of ['http://example.com', 'http://8.8.8.8:80', 'http://172.32.0.1', 'http://169.254.169.254']) await usage([...U, '--allow-insecure-http', x], /only for private addresses/);
    for (const x of ['https://10.0.0.1', 'http://10.0.0.1/path', 'x']) await usage([...U, '--allow-insecure-http', x]);
    for (const h of ['10.1.2.3', '172.16.0.1', '192.168.0.9', '100.64.0.1', '[fd00::1]', 'agent', 'host.docker.internal', 'nas.local']) assert.ok(isPrivateHost(h), h);
    for (const h of ['11.0.0.1', 'example.com', '[2001:db8::1]', 'internal.example.com']) assert.ok(!isPrivateHost(h), h);
  });
  test('with it the agent is tested, with a printed warning and a limitation', async (t) => {
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal && isPrivateHost(i.address));
    if (!lan) { t.skip('this computer has no private address'); return; }
    // The agent listens on 127.0.0.1 only, so nothing answers at the private address. The request must get that far.
    const a = await startChat();
    try {
      const origin = `http://${lan.address}:${a.port}`;
      const r = await verify(['--url', origin, '--allow-insecure-http', origin]);
      assert.equal(r.code, 1);
      assert.match(r.stdout, /^WARNING: plain http is allowed for/m);
      assert.match(r.report.checks[0].message, /could not connect/);
      assert.ok(r.report.limitations.some((l) => /--allow-insecure-http/.test(l)));
      await usage([...U, '--connect-to', origin], /--allow-insecure-http/);
    } finally { await a.close(); }
  });
});

test('origins: the loopback names are one place, everything else must be equal', () => {
  assert.ok(sameOrigin('http://localhost:8080', 'http://127.0.0.1:8080'));
  assert.ok(!sameOrigin('http://localhost:8080', 'http://127.0.0.1:8081'));
  assert.ok(!sameOrigin('http://localhost:8080', 'http://evil.example:8080'));
});

describe('the report file', () => {
  test('a folder, or a file that cannot be written, is refused before the run', async () => {
    await usage([...U, '--report', dir], /must be a file, not a folder/);
    if (process.getuid && process.getuid() === 0) return;
    const locked = writeJson(dir, 'locked.json', '{}');
    fs.chmodSync(locked, 0o400);
    await usage([...U, '--report', locked], /cannot be written/);
  });
  test('a report that fails at the end keeps the exit code of the run', () => {
    const sub = path.join(dir, 'gone');
    fs.mkdirSync(sub);
    return withChat({ card: () => { fs.rmSync(sub, { recursive: true, force: true }); return { skills: [] }; } }, async (a) => {
      const r = await verify(['--url', a.url, '--report', path.join(sub, 'r.json')], { report: false });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /report could not be written \(ENOENT\)/);
    });
  });
  test('a card name that is an object does not stop the report', () => withChat({ card: { name: { toString: 1 } } }, async (a) => {
    const r = await verify(['--url', a.url]);
    assert.equal(r.code, 1);
    assert.equal(r.states['card.identity'], 'fail');
    assert.equal(r.report.agent.name, '{"toString":1}');
  }));
});

describe('the plain profile file', () => {
  const p = JSON.parse(fs.readFileSync(PLAIN_PROFILE_PATH, 'utf8'));
  test('names no platform, and every check says where its rule comes from', () => {
    assert.doesNotMatch(JSON.stringify(p), /agentoverse|205/i);
    assert.equal(p.profiles[0].id, 'a2a-1.0');
    assert.deepEqual(p.profiles[0].requirements.map((r) => r.check), p.checks.map((c) => c.id));
    const seen = new Set();
    for (const c of p.checks) {
      assert.ok(['spec', 'kit'].includes(c.origin), c.id);
      assert.equal(c.origin === 'spec', typeof c.spec === 'string', `${c.id}: a section number for spec rules, and only for them`);
      if (c.origin === 'kit') assert.doesNotMatch(`${c.requirement} ${c.hint}`, /specification requires/);
      assert.ok(c.title && c.requirement && c.hint);
      for (const d of c.dependsOn) assert.ok(seen.has(d), `${c.id} depends on ${d}`);
      seen.add(c.id);
    }
  });
  test('tester.md describes every check', () => {
    const md = fs.readFileSync(new URL('../skills/add-a2a/references/tester.md', import.meta.url), 'utf8');
    for (const c of p.checks) assert.ok(md.includes(`\`${c.id}\``), c.id);
  });
});

test('leaks are recognised, ordinary error texts are not', () => {
  for (const t of ['Traceback (most recent call last):', '{"error":"x\\n    at Object.<anonymous> (/srv/a.js:1:2)"}', 'at com.acme.Main.run(Main.java:12)', '   at Acme.Api.Run(String x) in /src/Run.cs:line 7',
    'goroutine 7 [running]:', "thread 'main' panicked at src/main.rs:3", 'cannot open /opt/agent/config.yaml', 'D:\\\\agent\\\\src\\\\main.py', 'x/node_modules/express/lib']) assert.ok(leakIn(t), t);
  for (const t of ['Invalid JSON payload', 'POST /a2a is not allowed', 'message.parts: at least one part is required', 'meet at 10:30 (or at 11:45)', 'see https://example.com/app/docs.html', '<html><head><title>413 Request Entity Too Large</title></head></html>',
    'expected "," at line 1 column 58', 'Failed to parse parts field: repeated field parts must be in [] which is hi at SendMessageRequest.message..']) assert.equal(leakIn(t), null, t);
  const t0 = Date.now();
  for (const t of ['\n'.repeat(1e5), ' at '.repeat(3e4), '/home/'.repeat(2e4), 'File "'.repeat(2e4), '<title>'.repeat(2e4)]) leakIn(t);
  assert.ok(Date.now() - t0 < 1500);
});

