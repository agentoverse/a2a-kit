// The bundled profile: a marked copy of the published one, wire names, ids, dependencies, and nothing internal in the repo's own files.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startAgent } from './helpers/fake-agent.mjs';
import { verifyPlatform as verify, scenarioDoc, tmpDir, writeJson, PROFILE_PATH } from './helpers/harness.mjs';

const profile = JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'));
const root = fileURLToPath(new URL('..', import.meta.url));

describe('bundled profile', () => {
  test('is marked as a bundled copy, with one profile agentoverse-1', () => {
    assert.equal(profile.status, 'bundled-copy');
    assert.match(profile.note, /not read from the platform/);
    assert.equal(profile.schemaVersion, 1);
    assert.equal(profile.profiles.length, 1);
    assert.equal(profile.profiles[0].id, 'agentoverse-1');
    assert.equal(profile.profiles[0].status, 'active');
    assert.deepEqual(profile.a2a.supportedVersions, ['1.0']);
    assert.deepEqual(Object.keys(profile.a2a), ['supportedVersions', 'bindings', 'cardPath', 'cardLocation'], 'the published document does not carry the version header name');
    assert.deepEqual(profile.a2a.bindings, ['JSONRPC']);
    assert.equal(profile.a2a.cardPath, '/.well-known/agent-card.json');
    assert.equal(profile.a2a.cardLocation, 'host-root');
  });

  test('16 checks, well-formed ids, one severity each, dependencies only on earlier checks', () => {
    const ids = profile.checks.map((c) => c.id);
    assert.equal(ids.length, 16);
    assert.equal(new Set(ids).size, 16);
    const seen = new Set();
    for (const c of profile.checks) {
      assert.match(c.id, /^(card|call)\.[a-z-]+$/);
      assert.ok(!c.id.startsWith('kit.'), 'kit checks are not in the shared profile');
      assert.ok(c.title && c.requirement && c.hint);
      for (const d of c.dependsOn) assert.ok(seen.has(d), `${c.id} depends on later or unknown ${d}`);
      seen.add(c.id);
    }
    const reqs = profile.profiles[0].requirements;
    assert.deepEqual(reqs.map((r) => r.check), ids);
    for (const r of reqs) assert.ok(['error', 'warning', 'info'].includes(r.severity));
  });

  test('card.auth-scheme comes right after card.security, as a warning, with the platform\'s texts', () => {
    const ids = profile.checks.map((c) => c.id);
    assert.equal(ids.indexOf('card.auth-scheme'), ids.indexOf('card.security') + 1);
    const c = profile.checks.find((x) => x.id === 'card.auth-scheme');
    assert.equal(c.group, 'card');
    assert.equal(c.title, "Card security schemes can carry a user's key");
    assert.deepEqual(c.dependsOn, ['card.parse']);
    assert.match(c.requirement, /^Every scheme in securitySchemes is one for which a user can store a key or token/);
    assert.match(c.hint, /"bearer": \{"httpAuthSecurityScheme": \{"scheme": "Bearer"\}\}/);
  });

  test('severities follow the published profile', () => {
    const sev = Object.fromEntries(profile.profiles[0].requirements.map((r) => [r.check, r.severity]));
    assert.deepEqual(sev, {
      'card.fetch': 'error', 'card.parse': 'error', 'card.identity': 'error', 'card.interface': 'error', 'card.interface-origin': 'warning',
      'card.skills': 'error', 'card.modes': 'warning', 'card.security': 'warning', 'card.auth-scheme': 'warning', 'card.task-transport': 'info',
      'call.version': 'error', 'call.send': 'error', 'call.shape': 'error', 'call.task': 'error', 'call.outcome': 'error', 'call.reply': 'warning',
    });
  });

  test('uses the A2A 1.0 names, never the 0.3 ones', () => {
    const text = JSON.stringify(profile);
    assert.ok(!/message\/send|tasks\/get|tasks\/cancel/.test(text));
    assert.match(text, /SendMessage/);
    assert.match(text, /GetTask/);
    assert.match(text, /TASK_STATE_COMPLETED/);
    assert.match(text, /urn:agentoverse:extensions:task-transport:v1/);
  });

  test('the tester implements every check of the profile, in the profile order, then the kit checks', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url]);
      const ids = r.report.checks.map((c) => c.id);
      assert.deepEqual(ids.slice(0, 16), profile.checks.map((c) => c.id));
      assert.deepEqual(ids.slice(16), ['kit.blocking-send', 'kit.version-rejected', 'kit.unknown-method', 'kit.unknown-task', 'kit.request-id', 'kit.broken-json', 'kit.wrong-params', 'kit.empty-text', 'kit.unsupported-part', 'kit.oversized-body', 'kit.refused-retry', 'kit.streaming', 'kit.auth-required', 'auth.scheme-case', 'kit.card-examples',
        'kit.cancel', 'kit.caller-isolation', 'kit.cancel-queued', 'kit.failure', 'kit.needs-input', 'kit.blank-answer', 'kit.open-question', 'kit.non-interactive', 'kit.duplicate', 'kit.repeat-mode', 'kit.behaviour', 'kit.parallel-turns', 'kit.parallel-contexts', 'kit.next-turn', 'kit.caller-memory', 'kit.running-task', 'kit.text-parts', 'kit.time-limit', 'kit.hang-up']);
      const sev = Object.fromEntries(profile.profiles[0].requirements.map((q) => [q.check, q.severity]));
      for (const c of r.report.checks.slice(0, 16)) { assert.equal(c.severity, sev[c.id]); assert.equal(c.required, sev[c.id] === 'error'); }
      // What nobody can prove from outside, or what only asks for more scenarios, is advice.
      for (const c of r.report.checks.slice(16)) assert.equal(c.required, !['kit.unsupported-part', 'kit.card-examples', 'kit.text-parts'].includes(c.id), c.id);
    } finally { await a.close(); }
  });
});

describe('the repository holds nothing that should not be public', () => {
  // Generic checks only. A list of private names does not belong in a public repository: keep it in a private
  // release gate and run it before publishing.
  const SKIP_DIRS = new Set(['node_modules', '.venv', '.git', '__pycache__', 'dist', '.ruff_cache', '.mypy_cache', '.pytest_cache']);
  const files = [];
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      if (e.name === '.git') continue; // a folder in a clone, a file with a local path in a worktree or a submodule
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(p, e.name)); continue; }
      const f = path.join(p, e.name);
      if (/\.(png|jpg|gif|ico|pyc)$/i.test(f) || e.name === '.DS_Store') continue;
      files.push(f);
    }
  };
  walk(root);
  const GENERIC = [
    [/\/Users\/|\/home\/[a-z]|\/private\/tmp|[A-Za-z]:\\Users\\/, 'a local path'],
    // The kit names the platform release it expects by what it does, never by an internal change-request id.
    [/\b(CR|DEV)-?\d{3,}\b/, 'a change-request or deviation id'],
    [/\bsk-[A-Za-z0-9_-]{16,}|\bghp_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bxox[bap]-[A-Za-z0-9-]{10,}/, 'something that looks like a secret'],
    [/\bBearer [A-Za-z0-9._~+/-]{24,}/, 'a bearer token'],
  ];
  test('the tester never uses the 0.3 method names', () => {
    const scripts = files.filter((f) => f.startsWith(path.join(root, 'skills', 'add-a2a', 'scripts')));
    assert.ok(scripts.length > 10);
    const src = scripts.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    assert.ok(!/message\/send|tasks\/get|tasks\/cancel|message\/stream/.test(src));
    assert.ok(!/ROLE_USER'.*kind|kind: 'text'/.test(src));
  });
  test('there are files to scan', () => assert.ok(files.length >= 30, String(files.length)));
  test('no temporary build contract is left in the repository', () => assert.ok(!files.some((f) => /CONTRACT\.md$/.test(f))));
  for (const f of files) {
    test(`clean: ${path.relative(root, f)}`, () => {
      if (f.endsWith('profile.test.mjs')) return; // this file holds the patterns
      const text = fs.readFileSync(f, 'utf8');
      for (const [re, what] of GENERIC) assert.ok(!re.test(text), `${what} found in ${f}`);
    });
  }
  test('no hidden or bidirectional control characters in the source files', () => {
    for (const f of files.filter((x) => /\.(mjs|js|ts|py|md|json|toml)$/.test(x) && !/lock\.json$/.test(x))) {
      const text = fs.readFileSync(f, 'utf8');
      for (const ch of text) {
        const c = ch.codePointAt(0);
        assert.ok(!((c < 32 && c !== 10 && c !== 9 && c !== 13) || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x2028 && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff), `${f}: U+${c.toString(16)}`);
      }
    }
  });
  test('the public names that are allowed are the only agentoverse strings', () => {
    // api.agentoverse.com is the platform's public API host, where the published profile is served.
    const allowed = /^(urn:agentoverse:extensions(:task-transport(:v1)?)?|agentoverse\.non_interactive|agentoverse-\d+(\.json)?|agentoverse(\.md)?|agentoverse_seconds|api\.agentoverse\.com)$/i;
    for (const f of files) {
      if (/lock\.json$|uv\.lock$|profile\.test\.mjs$/.test(f)) continue;
      const text = fs.readFileSync(f, 'utf8');
      for (const m of text.matchAll(/[\w:.-]*agentoverse[\w:.-]*/gi)) assert.ok(allowed.test(m[0].replace(/[.:]+$/, '')), `${f}: ${m[0]}`);
    }
  });
});
