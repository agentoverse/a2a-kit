// Exit codes 0 to 3, every not_run path, kit_outdated, the 205 s rule.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startAgent, startRoutes } from './helpers/fake-agent.mjs';
import { atMost, verifyPlatform as verify, scenarioDoc, tmpDir, writeJson, failing, PROFILE_PATH } from './helpers/harness.mjs';
import { DEFAULT_LIMITS } from '../skills/add-a2a/scripts/verify.mjs';

const dir = tmpDir();
const scen = (over) => writeJson(dir, `s${Math.random()}.json`, scenarioDoc(over));
const FULL = ['--allow-side-effects'];
const bundled = JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'));

describe('exit codes', { concurrency: atMost(8) }, () => {
  test('0: every required check passed', async () => {
    const a = await startAgent();
    try { assert.equal((await verify(['--url', a.url, '--scenarios', scen(), ...FULL])).code, 0); } finally { await a.close(); }
  });
  test('1: a required check failed', async () => {
    const a = await startAgent({ defect: 'no-skills' });
    try { assert.equal((await verify(['--url', a.url, '--scenarios', scen(), ...FULL])).code, 1); } finally { await a.close(); }
  });
  test('2: a required check did not run', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url]); // no scenario file
      assert.equal(r.code, 2);
      assert.equal(r.report.outcome, 'incomplete');
      assert.match(r.stdout, /Incomplete/);
      assert.doesNotMatch(r.stdout, /Local checks passed/);
    } finally { await a.close(); }
  });
  test('3: bad usage prints to stderr, writes no report', async () => {
    const cases = [
      [], ['--url'], ['--url', 'not a url'], ['--url', 'ftp://example.com'], ['--url', 'http://example.com'], ['--url', 'https://u:p@example.com'],
      ['--url', 'https://example.com/?token=1'], ['--url', 'https://example.com', '--bogus'], ['--url', 'https://example.com', '--timeout-seconds', '0'],
      ['--url', 'https://example.com', '--timeout-seconds', '601'], ['--url', 'https://example.com', '--timeout-seconds', 'x'],
      ['--url', 'https://example.com', '--header-env', 'nonsense'], ['--url', 'https://example.com', '--header-env', 'Host=X'],
      ['--url', 'https://example.com', '--header-env', 'A-B=NOT_SET_ANYWHERE'], ['--url', 'https://example.com', '--allow-origin', 'https://x.example/path'],
      ['--url', 'https://example.com', '--allow-origin', 'http://evil.example'], ['--url', 'https://example.com', '--scenarios', '/no/such/file.json'],
      ['--url', 'https://example.com', '--profile-url', 'http://remote.example/p.json'], ['--url', 'https://example.com', '--sync-limit-seconds', '1'],
    ];
    for (const args of cases) {
      const r = await verify(args);
      assert.equal(r.code, 3, JSON.stringify(args));
      assert.match(r.stderr, /^error: /, JSON.stringify(args));
      assert.equal(r.report, null);
    }
  });
  test('3: report folder missing, report equal to the scenario file', async () => {
    const f = scen();
    assert.equal((await verify(['--url', 'https://example.com', '--scenarios', f, '--report', '/no/such/dir/r.json'], { report: false })).code, 3);
    assert.equal((await verify(['--url', 'https://example.com', '--scenarios', f, '--report', f], { report: false })).code, 3);
    assert.ok(JSON.parse(fs.readFileSync(f, 'utf8')).scenarios, 'the scenario file was not overwritten');
  });
  test('help exits 0 and unreachable agent is a failure, not a usage error', async () => {
    assert.equal((await verify(['--help'], { report: false })).code, 0);
    const r = await verify(['--url', 'http://127.0.0.1:1']);
    assert.equal(r.code, 1);
    assert.equal(r.states['card.fetch'], 'fail');
    assert.equal(r.states['card.parse'], 'not_run');
  });
  test('1 wins over 2 when both apply', async () => {
    const a = await startAgent({ defect: 'greeting-fails' });
    try {
      const r = await verify(['--url', a.url]); // kit checks not run (2) and call.outcome fails (1)
      assert.equal(r.code, 1);
      assert.ok(Object.values(r.states).includes('not_run'));
    } finally { await a.close(); }
  });
});

describe('not_run is never a pass', { concurrency: atMost(8) }, () => {
  test('no scenario file: every kit check that needs a scenario is not_run, the scenario-free ones run', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url]);
      for (const id of ['kit.cancel', 'kit.failure', 'kit.needs-input', 'kit.non-interactive', 'kit.duplicate', 'kit.time-limit', 'kit.behaviour', 'kit.cancel-queued', 'kit.blank-answer', 'kit.open-question', 'kit.parallel-turns', 'kit.parallel-contexts', 'kit.next-turn', 'kit.caller-memory']) assert.equal(r.states[id], 'not_run', id);
      for (const id of ['kit.version-rejected', 'kit.unknown-method', 'kit.unknown-task']) assert.equal(r.states[id], 'pass', id);
      assert.equal(r.code, 2);
      assert.equal(r.report.summary.not_run, 14);
    } finally { await a.close(); }
  });
  test('side-effect scenarios without --allow-side-effects are not run and never sent', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen()]);
      for (const id of ['kit.needs-input', 'kit.non-interactive', 'kit.duplicate']) {
        assert.equal(r.states[id], 'not_run', id);
        assert.match(r.report.checks.find((c) => c.id === id).message, /--allow-side-effects/);
      }
      assert.equal(r.states['kit.failure'], 'pass');
      assert.equal(r.code, 2);
      const texts = a.rpcCalls('SendMessage').map((c) => c.body.params.message.parts[0].text);
      assert.ok(!texts.some((t) => t.startsWith('add note')), 'nothing with side effects reached the agent');
      assert.equal(a.stats.effects, 0);
    } finally { await a.close(); }
  });
  test('side-effect scenario without a testAccount is not run even with the flag', async () => {
    const doc = scenarioDoc();
    delete doc.scenarios.find((s) => s.id === 'twice').testAccount;
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', writeJson(dir, 'no-account.json', doc), ...FULL]);
      assert.equal(r.states['kit.duplicate'], 'not_run');
      assert.match(r.report.checks.find((c) => c.id === 'kit.duplicate').message, /testAccount/);
      assert.equal(r.states['kit.needs-input'], 'pass');
      assert.equal(r.code, 2);
      assert.equal(a.notes.filter((n) => n === 'remember the milk').length, 0);
    } finally { await a.close(); }
  });
  test('a scenario file that lacks one kind leaves that check not_run', async () => {
    const doc = scenarioDoc();
    doc.scenarios = doc.scenarios.filter((s) => s.kind !== 'cancel');
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', writeJson(dir, 'no-cancel.json', doc), ...FULL]);
      assert.equal(r.states['kit.cancel'], 'not_run');
      assert.match(r.report.checks.find((c) => c.id === 'kit.cancel').message, /no "cancel" scenario/);
      assert.equal(r.code, 2);
    } finally { await a.close(); }
  });
  test('a failed dependency leaves dependents not_run, and a failing card.fetch makes exit 1', async () => {
    const a = await startAgent({ defect: 'card-404' });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(r.code, 1);
      const notRun = Object.entries(r.states).filter(([, s]) => s === 'not_run').length;
      assert.equal(notRun, r.report.checks.length - 1);
      assert.equal(a.rpcCalls('SendMessage').length, 0, 'no call is made when the card is unusable');
    } finally { await a.close(); }
  });
  test('a call that is not run because the interface is on another origin', async () => {
    const other = await startAgent();
    const a = await startAgent({ defect: 'interface-other-origin', otherOrigin: other.origin });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(r.code, 2);
      assert.match(r.report.checks.find((c) => c.id === 'call.version').message, /--allow-origin/);
      assert.equal(other.log.length, 0);
    } finally { await a.close(); await other.close(); }
  });
  test('with --allow-origin the other origin is tested', async () => {
    const other = await startAgent();
    const a = await startAgent({ defect: 'interface-other-origin', otherOrigin: other.origin });
    try {
      // the fake serves /a2a on `other`; point the card there
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, '--allow-origin', other.origin]);
      assert.deepEqual(failing(r), ['card.interface-origin'], 'the warning stays');
      assert.ok(other.rpcCalls('SendMessage').length > 5);
    } finally { await a.close(); await other.close(); }
  });
});

describe('not applicable needs a written reason', { concurrency: atMost(8) }, () => {
  test('long-running and cancel can be marked not applicable and the report shows the reason', async () => {
    const doc = scenarioDoc({ notApplicable: { cancel: 'The agent has no work that can be cancelled.', 'long-running': 'Every answer takes under a second.', 'needs-input': 'The agent never asks for more input.' } });
    doc.scenarios = doc.scenarios.filter((s) => !['cancel', 'long-running', 'needs-input'].includes(s.kind));
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', writeJson(dir, 'na.json', doc), ...FULL]);
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.states['kit.cancel'], 'not_applicable');
      assert.equal(r.states['kit.time-limit'], 'not_applicable');
      assert.match(r.report.checks.find((c) => c.id === 'kit.cancel').message, /no work that can be cancelled/);
      assert.equal(r.report.notApplicable.cancel, 'The agent has no work that can be cancelled.');
      assert.match(r.stdout, /N\/A\s+kit\.cancel/);
    } finally { await a.close(); }
  });
  test('cancel cannot be marked not applicable when a needs-input scenario shows a task that waits (exit 3)', async () => {
    const doc = scenarioDoc({ notApplicable: { cancel: 'The agent has no work that can be cancelled.' } });
    doc.scenarios = doc.scenarios.filter((s) => s.kind !== 'cancel');
    const r = await verify(['--url', 'http://127.0.0.1:9', '--scenarios', writeJson(dir, 'na-cancel.json', doc)]);
    assert.equal(r.code, 3);
    assert.match(r.stderr, /cancel is marked not applicable, but a needs-input scenario shows that a task can wait for input/);
  });
  test('failure, duplicate and behaviour can never be not applicable (exit 3)', async () => {
    for (const kind of ['failure', 'duplicate', 'behaviour']) {
      const doc = scenarioDoc({ notApplicable: { [kind]: 'I would rather not test this one.' } });
      const r = await verify(['--url', 'https://example.com', '--scenarios', writeJson(dir, `na-${kind}.json`, doc)], { report: false });
      assert.equal(r.code, 3, kind);
      assert.match(r.stderr, /can never be marked not applicable/);
    }
  });
  test('a missing or short reason, or a scenario of that kind, is exit 3', async () => {
    for (const na of [{ cancel: '' }, { cancel: 'no' }, { cancel: 5 }, { 'long-running': 'fine reason here', cancel: 'x' }]) {
      const r = await verify(['--url', 'https://example.com', '--scenarios', writeJson(dir, 'na-bad.json', scenarioDoc({ notApplicable: na }))], { report: false });
      assert.equal(r.code, 3, JSON.stringify(na));
    }
  });
});

const liveProfile = (mut) => {
  const d = JSON.parse(JSON.stringify(bundled));
  delete d.status; delete d.note;
  d.profiles[0].status = 'active';
  mut && mut(d);
  return d;
};

describe('published profile and kit_outdated', { concurrency: atMost(8) }, () => {
  async function withProfile(doc, extra = {}, { defect } = {}) {
    const routes = await startRoutes({ '/profile.json': { body: doc } });
    const a = await startAgent({ defect });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, '--profile-url', `${routes.origin}/profile.json`], extra);
      r.agent = a; r.routes = routes;
      return r;
    } finally { await a.close(); await routes.close(); }
  }

  test('a live active profile that matches: exit 0, profile_matched, still no "ready" claim', async () => {
    const r = await withProfile(liveProfile());
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.report.platformCompatibility, 'profile_matched');
    assert.deepEqual([r.report.profile.source, r.report.profile.publishedStatus], ['published', 'active'], 'the word that the lock file uses');
    assert.doesNotMatch(r.stdout, /ready for agentoverse/i);
    assert.match(r.stdout, /Local checks passed\. Agentoverse compatibility is not confirmed\./);
    assert.equal(r.routes.log[0].headers.authorization, undefined);
  });
  test('a live profile can raise a warning to error: the failure now decides the exit code', async () => {
    const r = await withProfile(liveProfile((d) => { d.profiles[0].requirements.find((x) => x.check === 'card.modes').severity = 'error'; }), {}, { defect: 'no-modes' });
    assert.equal(r.code, 1);
    assert.equal(r.report.checks.find((c) => c.id === 'card.modes').required, true);
  });
  const outdated = {
    'newer schemaVersion': (d) => { d.schemaVersion = 2; },
    'profile id absent': (d) => { d.profiles[0].id = 'agentoverse-2'; },
    'profile deprecated': (d) => { d.profiles[0].status = 'deprecated'; },
    'profile retired by date': (d) => { d.profiles[0].retired = '2020-01-01'; },
    'version 1.0 no longer listed': (d) => { d.a2a.supportedVersions = ['2.0']; },
    'unknown error check': (d) => { d.profiles[0].requirements.push({ check: 'call.streaming', severity: 'error' }); },
  };
  for (const [name, mut] of Object.entries(outdated)) {
    test(`kit_outdated: ${name} -> exit 2, never a pass`, async () => {
      const r = await withProfile(liveProfile(mut));
      assert.equal(r.code, 2, r.stdout);
      assert.equal(r.report.kitOutdated, true);
      assert.equal(r.report.outcome, 'kit_outdated');
      assert.ok(r.report.kitOutdatedReasons.length > 0);
      assert.match(r.stdout, /kit_outdated/);
      assert.equal(r.report.platformCompatibility, 'not_confirmed');
      assert.doesNotMatch(r.stdout, /Local checks passed/);
    });
  }
  test('kit_outdated plus a failing check exits 1', async () => {
    const r = await withProfile(liveProfile((d) => { d.schemaVersion = 2; }), {}, { defect: 'no-skills' });
    assert.equal(r.code, 1);
    assert.equal(r.report.kitOutdated, true);
  });
  test('an unknown warning check in the profile does not make the kit outdated', async () => {
    const r = await withProfile(liveProfile((d) => { d.profiles[0].requirements.push({ check: 'call.streaming', severity: 'warning' }); }));
    assert.equal(r.code, 0, r.stdout);
  });
  test('a profile that cannot be read: exit 2 with the problem named, bundled copy used', async () => {
    for (const body of ['not json', '[]', '{"schemaVersion":1}', { schemaVersion: 'x' }]) {
      const r = await withProfile(body);
      assert.equal(r.code, 2, JSON.stringify(body));
      assert.ok(r.report.profile.problem, JSON.stringify(body));
      assert.equal(r.report.platformCompatibility, 'not_confirmed');
    }
  });
  test('a profile URL that does not answer, or redirects away, is exit 2', async () => {
    const away = await startAgent();
    const routes = await startRoutes({ '/gone': { status: 404 }, '/move': { status: 302, headers: { location: `${away.origin}/profile.json` } } });
    try {
      for (const p of ['/gone', '/move', '/missing']) {
        const a = await startAgent();
        try {
          const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, '--profile-url', `${routes.origin}${p}`]);
          assert.equal(r.code, 2, p);
          assert.ok(r.report.profile.problem);
        } finally { await a.close(); }
      }
      assert.equal(away.log.length, 0);
    } finally { await away.close(); await routes.close(); }
  });
  test('no profile URL: nothing is fetched except the card and the calls', async () => {
    const a = await startAgent();
    try {
      await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.ok(a.log.every((l) => l.url === '/.well-known/agent-card.json' || l.url === '/a2a'));
    } finally { await a.close(); }
  });
});

describe('the 205 s rule', { concurrency: atMost(8) }, () => {
  test('the default is 205 and it is frozen', () => {
    assert.equal(DEFAULT_LIMITS.syncLimitSeconds, 205);
    assert.ok(Object.isFrozen(DEFAULT_LIMITS));
  });
  test('no flag lowers or raises it, and --timeout-seconds does not touch it', async () => {
    for (const flag of ['--sync-limit-seconds', '--sync-limit', '--long-timeout-seconds', '--max-wait-seconds']) {
      assert.equal((await verify(['--url', 'https://example.com', flag, '999'], { report: false })).code, 3, flag);
    }
    const dir = new URL('../skills/add-a2a/scripts/', import.meta.url);
    const src = ['verify.mjs', ...fs.readdirSync(new URL('lib/', dir)).map((f) => `lib/${f}`)].map((f) => fs.readFileSync(new URL(f, dir), 'utf8')).join('\n');
    const envReads = src.match(/\benv(\[|\.\w)/g) || [];
    assert.deepEqual(envReads, ['env['], 'the only environment read is the lookup of a --header-env variable');
    assert.ok(/env\[envName\]/.test(src));
  });
  test('environment variables do not change it either', async () => {
    const a = await startAgent({ extension: false, defect: 'sync-too-slow' });
    try {
      const env = { SYNC_LIMIT_SECONDS: '999', A2A_SYNC_LIMIT_SECONDS: '999', A2A_KIT_SYNC_LIMIT: '999' };
      // the injected test limit is 0.6 s; the env must not override it
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL], { env });
      assert.equal(r.states['kit.time-limit'], 'fail');
    } finally { await a.close(); }
  });
  test('the sync path waits exactly the limit, so an answer at 0.3 s passes and one at 1.5 s fails', async () => {
    const good = await startAgent({ extension: false, slowMs: 300 });
    const bad = await startAgent({ extension: false, defect: 'sync-too-slow' });
    try {
      assert.equal((await verify(['--url', good.url, '--scenarios', scen(), ...FULL])).states['kit.time-limit'], 'pass');
      assert.equal((await verify(['--url', bad.url, '--scenarios', scen(), ...FULL])).states['kit.time-limit'], 'fail');
    } finally { await good.close(); await bad.close(); }
  });
});
