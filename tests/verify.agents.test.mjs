// A correct agent passes everything. Each broken agent has exactly one defect and only the matching check fails.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startAgent, startDecoy, DEFECTS, TASK_TRANSPORT } from './helpers/fake-agent.mjs';
import { atMost, verifyPlatform as verify, scenarioDoc, tmpDir, writeJson, failing } from './helpers/harness.mjs';

const scenarioFile = () => writeJson(tmpDir(), 'scenarios.json', scenarioDoc());
const FULL = ['--allow-side-effects'];

describe('correct agent', { concurrency: atMost(8) }, () => {
  test('every check passes, exit 0, honest wording', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.equal(r.code, 0, r.stdout);
      assert.deepEqual(failing(r), []);
      // The greeting is final at once, the card declares no credential, no streaming and no examples, the agent makes a new
      // task for a repeated long job, and no scenario has turns or a second harmless fact, no answer takes long. The cancel scenario has no probe.
      const NA = ['call.task', 'auth.scheme-case', 'kit.streaming', 'kit.auth-required', 'kit.caller-isolation', 'kit.card-examples', 'kit.repeat-mode', 'kit.parallel-turns', 'kit.caller-memory', 'kit.text-parts', 'kit.hang-up'];
      for (const [id, st] of Object.entries(r.states)) assert.ok(id === 'kit.cancel' ? st === 'pass_limited' : st === 'pass' || (NA.includes(id) && st === 'not_applicable'), `${id}: ${st}`);
      assert.match(r.stdout, /Local checks passed\. Agentoverse compatibility is not confirmed\./);
      assert.doesNotMatch(r.stdout + r.reportText, /ready for agentoverse/i);
      assert.equal(r.report.platformCompatibility, 'not_confirmed');
      assert.equal(r.report.outcome, 'passed');
      assert.equal(r.report.profile.source, 'bundled');
      assert.equal(r.report.profile.bundledStatus, 'bundled-copy');
      assert.equal(r.report.limits.syncLimitSeconds, 0.6); // the injected test value is what the report shows
    } finally { await a.close(); }
  });

  test('a correct agent with slow work that claims the key at once passes the concurrent check, twice on the same process', async () => {
    const a = await startAgent({ claimSlow: true });
    try {
      for (let i = 0; i < 2; i++) {
        const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
        assert.equal(r.code, 0, r.stdout);
        assert.equal(r.states['kit.duplicate'], 'pass');
      }
    } finally { await a.close(); }
  });

  test('a duplicate-race agent passes the sequential steps and is caught only by the concurrent one', async () => {
    const a = await startAgent({ defect: 'duplicate-race' });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.equal(r.states['kit.duplicate'], 'fail');
      const msg = r.report.checks.find((c) => c.id === 'kit.duplicate').message;
      assert.match(msg, /at the same moment/);
      assert.doesNotMatch(msg, /first send|second send|third send|probe: /);
    } finally { await a.close(); }
  });

  test('the report has a UTC timestamp', async () => {
    const a = await startAgent();
    try {
      const before = Date.now();
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.match(r.report.generatedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      const t = Date.parse(r.report.generatedAt);
      assert.ok(t >= before - 1000 && t <= Date.now() + 1000);
    } finally { await a.close(); }
  });

  test('a cancel scenario without a probe says that only the task state was checked', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.equal(r.states['kit.cancel'], 'pass_limited');
      assert.match(r.stdout, /LIMIT: stop: only the task state was checked/);
      assert.match(r.report.checks.find((c) => c.id === 'kit.cancel').limitations[0], /did not check whether the work stopped/);
      assert.ok(r.report.limitations.some((l) => /^stop: only the task state was checked/.test(l)));
      assert.equal(r.report.limitations.filter((l) => /only the task state/.test(l)).length, 1);
    } finally { await a.close(); }
  });

  test('a cancel scenario with a probe passes, and the report says that other work was not counted', async () => {
    const a = await startAgent();
    try {
      const d = scenarioDoc();
      const c = d.scenarios.find((x) => x.id === 'stop');
      c.settleSeconds = 1;
      c.probe = { message: 'count notes matching slow-effect', expect: { states: ['TASK_STATE_COMPLETED'], contains: ['Notes matching: 0'] } };
      const r = await verify(['--url', a.url, '--scenarios', writeJson(tmpDir(), 'c.json', d), ...FULL]);
      assert.equal(r.states['kit.cancel'], 'pass');
      assert.match(r.stdout, /LIMIT: stop: the probe showed no later effect\. Whether other work, such as calls to a model, went on was not counted \(--work-count\)/);
      assert.ok(!r.report.limitations.some((l) => /only the task state/.test(l)));
    } finally { await a.close(); }
  });

  test('uses the 1.0 wire: SendMessage, GetTask, CancelTask, header, enums, no kind', async () => {
    const a = await startAgent();
    try {
      await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      const methods = new Set(a.log.filter((l) => l.body).map((l) => l.body.method));
      for (const m of ['SendMessage', 'CancelTask', 'GetTask']) assert.ok(methods.has(m), m);
      assert.ok(![...methods].some((m) => /\//.test(m)), 'no 0.3 method names such as message/send');
      const sends = a.rpcCalls('SendMessage');
      assert.ok(sends.length > 5);
      for (const c of a.log.filter((l) => l.body)) assert.equal(c.body.jsonrpc, '2.0');
      for (const c of sends) {
        const m = c.body.params.message;
        assert.equal(m.role, 'ROLE_USER');
        assert.ok(m.messageId);
        assert.ok(!('kind' in m));
        for (const p of m.parts) { assert.ok(!('kind' in p)); assert.equal(['text', 'raw', 'url', 'data'].filter((k) => k in p).length, 1); }
        if (c.body.params.configuration) assert.equal(c.body.params.configuration.returnImmediately, true);
      }
      const versions = sends.map((c) => c.headers['a2a-version']);
      assert.ok(versions.includes('1.0') && versions.includes('99.0'));
      assert.ok(a.log.find((l) => l.url === '/.well-known/agent-card.json'));
    } finally { await a.close(); }
  });

  test('side effects happen once per messageId; the duplicate scenario sends the same id twice', async () => {
    const a = await startAgent();
    try {
      await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      const adds = a.rpcCalls('SendMessage').filter((c) => /^add note remember the milk [0-9a-f]{8}$/.test(c.body.params.message.parts[0].text));
      assert.equal(adds.length, 3 + 8, 'two sequential, one with a new id, then eight at the same moment');
      assert.equal(adds[0].body.params.message.messageId, adds[1].body.params.message.messageId);
      assert.notEqual(adds[2].body.params.message.messageId, adds[0].body.params.message.messageId, 'the third send is the same text with a new messageId');
      const burst = adds.slice(3).map((c) => c.body.params.message.messageId);
      assert.equal(new Set(burst).size, 1, 'the burst uses one messageId');
      assert.ok(!burst.includes(adds[0].body.params.message.messageId) && !burst.includes(adds[2].body.params.message.messageId), 'the burst id is fresh');
      assert.equal(a.notes.filter((n) => n.startsWith('remember the milk')).length, 3);
    } finally { await a.close(); }
  });

  test('needs-input continues with the same taskId and contextId', async () => {
    const a = await startAgent();
    try {
      await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      const follow = a.rpcCalls('SendMessage').find((c) => c.body.params.message.parts[0].text === 'buy milk').body.params.message;
      assert.ok(follow.taskId && follow.contextId);
      assert.ok(a.tasks.has(follow.taskId));
    } finally { await a.close(); }
  });

  test('the test message and the non-interactive scenario say in the request that nobody can answer; nothing else does', async () => {
    const a = await startAgent();
    try {
      await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      const flagged = a.rpcCalls('SendMessage').filter((c) => c.body.params.metadata && c.body.params.metadata['agentoverse.non_interactive'] === true);
      assert.deepEqual(flagged.map((c) => c.body.params.message.parts[0].text.slice(0, 8)), ['Hello. T', 'add note']);
      for (const c of flagged) assert.deepEqual([c.body.params.message.metadata, c.body.params.configuration], [undefined, { returnImmediately: true }], 'as the platform sends it');
    } finally { await a.close(); }
  });

  test('card without the task transport: sync path passes, only the info check fails, exit 0', async () => {
    const a = await startAgent({ extension: false });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.equal(r.code, 0, r.stdout);
      assert.deepEqual(failing(r), ['card.task-transport']);
      const slow = a.rpcCalls('SendMessage').find((c) => c.body.params.message.parts[0].text === 'slow summary');
      assert.equal(slow.body.params.configuration.returnImmediately, true, 'like the platform, every send asks for returnImmediately');
    } finally { await a.close(); }
  });

  test('card with the task transport: long work uses returnImmediately and GetTask', async () => {
    const a = await startAgent();
    try {
      await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      const slow = a.rpcCalls('SendMessage').find((c) => c.body.params.message.parts[0].text === 'slow summary');
      assert.equal(slow.body.params.configuration.returnImmediately, true);
      assert.ok(a.rpcCalls('GetTask').length > 0);
      assert.ok(JSON.stringify(a.log[0]).length > 0 && TASK_TRANSPORT.startsWith('urn:agentoverse:extensions:'));
    } finally { await a.close(); }
  });

  test('an agent that answers with a Message passes; call.task is not applicable', async () => {
    const a = await startAgent({ greetingAsMessage: true });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.states['call.shape'], 'pass');
      assert.equal(r.states['call.task'], 'not_applicable');
    } finally { await a.close(); }
  });

  test('a card tenant is sent in every request', async () => {
    const a = await startAgent({ tenant: 'tenant-1' });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.equal(r.code, 0, r.stdout);
      for (const c of a.log.filter((l) => l.body)) assert.equal(c.body.params.tenant, 'tenant-1', c.body.method);
    } finally { await a.close(); }
  });

  test('a same-origin card redirect is followed (up to 3)', async () => {
    const a = await startAgent({ cardMode: 'redirect-same' });
    try {
      const r = await verify(['--url', a.url]);
      assert.equal(r.states['card.fetch'], 'pass');
      assert.ok(a.log.some((l) => l.url === '/card-moved'));
    } finally { await a.close(); }
  });
});

// defect -> checks that must fail (the check meant to catch it, plus checks that fail as a direct consequence), exit code
const TABLE = [
  ['card-404', ['card.fetch'], 1],
  ['card-not-json', ['card.fetch'], 1],
  ['card-skills-string', ['card.parse'], 1],
  ['card-old-shape', ['card.parse'], 1],
  ['no-description', ['card.identity'], 1],
  ['interface-binding', ['card.interface'], 1],
  ['interface-insecure', ['card.interface'], 1],
  ['no-skills', ['card.skills'], 1],
  ['no-modes', ['card.modes'], 0],
  ['security-undeclared', ['card.security', 'kit.auth-required'], 1],
  ['no-task-transport', ['card.task-transport'], 0],
  ['greeting-500', ['call.send'], 1],
  ['greeting-redirect', ['call.send'], 1],
  ['greeting-shape', ['call.shape'], 1],
  ['greeting-task-vanishes', ['call.task', 'kit.blocking-send'], 1],
  ['greeting-fails', ['call.outcome'], 1],
  ['greeting-empty-text', ['call.reply'], 0],
  ['version-rejected-always', ['call.version'], 1],
  ['accepts-any-version', ['kit.version-rejected'], 1],
  ['unknown-method-ok', ['kit.unknown-method'], 1],
  ['unknown-task-ok', ['kit.unknown-task'], 1],
  ['cancel-ignored', ['kit.cancel'], 1],
  ['failure-fakes-success', ['kit.failure'], 1],
  ['needs-input-guesses', ['kit.needs-input'], 1],
  ['non-interactive-asks', ['kit.non-interactive'], 1],
  ['duplicate-twice', ['kit.duplicate'], 1],
  ['duplicate-race', ['kit.duplicate'], 1],
  ['dedup-by-text', ['kit.duplicate'], 1],
  ['followup-new-task', ['kit.needs-input'], 1],
  ['lax-version', ['kit.version-rejected'], 1],
  ['shape-no-message-id', ['call.shape'], 1],
  ['shape-no-artifact-id', ['call.shape'], 1],
  ['shape-kind-on-task', ['call.shape'], 1],
  ['shape-bad-history', ['call.shape'], 1],
  ['shape-bad-timestamp', ['call.shape'], 1],
  ['card-no-capabilities', ['card.parse'], 1],
  ['card-no-tags', ['card.skills'], 1],
  ['ext-stuck', ['kit.time-limit'], 1],
  ['behaviour-wrong-fact', ['kit.behaviour'], 1],
];

describe('one broken agent per check', { concurrency: atMost(8) }, () => {
  for (const [defect, expected, exit] of TABLE) {
    test(`${defect} -> ${expected.join(', ')}`, async () => {
      const a = await startAgent({ defect });
      try {
        const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
        assert.deepEqual(failing(r), [...expected].sort(), r.stdout);
        assert.equal(r.code, exit, r.stdout);
        for (const id of expected) assert.ok(r.report.checks.find((c) => c.id === id).hint, 'a failing check carries a fix hint');
        // a failed dependency makes later checks "not_run", never "pass"
        for (const c of r.report.checks) if (/^waiting for/.test(c.message)) assert.equal(c.state, 'not_run');
      } finally { await a.close(); }
    });
  }

  // A cancel that only looks done. The scenario watches the task and runs a probe after it.
  const cancelDoc = () => {
    const d = scenarioDoc();
    const c = d.scenarios.find((x) => x.id === 'stop');
    c.settleSeconds = 1;
    c.probe = { message: 'count notes matching slow-effect', expect: { states: ['TASK_STATE_COMPLETED'], contains: ['Notes matching: 0'] } };
    return writeJson(tmpDir(), 'cancel.json', d);
  };
  for (const defect of ['cancel-flipback', 'cancel-effect-later']) {
    test(`${defect} -> kit.cancel`, async () => {
      const a = await startAgent({ defect });
      try {
        const r = await verify(['--url', a.url, '--scenarios', cancelDoc(), ...FULL]);
        assert.deepEqual(failing(r), ['kit.cancel'], r.stdout);
        assert.equal(r.code, 1);
      } finally { await a.close(); }
    });
  }

  test('a correct cancel passes with a probe and with the default watch time', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', cancelDoc(), ...FULL]);
      assert.equal(r.code, 0, r.stdout);
      assert.match(r.report.checks.find((c) => c.id === 'kit.cancel').message, /no later effect/);
      const r2 = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.match(r2.report.checks.find((c) => c.id === 'kit.cancel').message, /No probe was given/);
    } finally { await a.close(); }
  });

  test('the same agent can be tested twice: {run} keeps the second run apart from the first', async () => {
    const a = await startAgent();
    try {
      const file = scenarioFile();
      const r1 = await verify(['--url', a.url, '--scenarios', file, ...FULL]);
      const r2 = await verify(['--url', a.url, '--scenarios', file, ...FULL]);
      assert.equal(r1.code, 0, r1.stdout);
      assert.equal(r2.code, 0, r2.stdout);
      assert.notEqual(r1.report.runToken, r2.report.runToken);
    } finally { await a.close(); }
  });

  test('version check: 0.3, 1.1 and 99.0 are all sent', async () => {
    const a = await startAgent();
    try {
      await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      const versions = new Set(a.log.map((l) => l.headers['a2a-version']));
      for (const v of ['1.0', '0.3', '1.1', '99.0']) assert.ok(versions.has(v), v);
    } finally { await a.close(); }
  });

  test('a command-only agent: "greeting" in the scenario file gives it a harmless request', async () => {
    const a = await startAgent();
    try {
      a.set('commandOnly', true);
      const noGreeting = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.equal(noGreeting.code, 1);
      assert.match(noGreeting.report.checks.find((c) => c.id === 'call.outcome').message, /set "greeting" in the scenario file/);
      const d = scenarioDoc();
      d.greeting = 'count notes';
      const r = await verify(['--url', a.url, '--scenarios', writeJson(tmpDir(), 'g.json', d), ...FULL]);
      assert.equal(r.code, 0, r.stdout);
      assert.ok(a.rpcCalls('SendMessage').some((c) => c.body.params.message.parts[0].text === 'count notes'));
    } finally { await a.close(); }
  });

  test('a warning is shown as WARN, is counted apart and does not fail the run', async () => {
    const a = await startAgent({ defect: 'no-modes' });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.equal(r.code, 0);
      assert.match(r.stdout, /^WARN\s+card\.modes/m);
      assert.doesNotMatch(r.stdout, /^FAIL/m);
      assert.match(r.stdout, /0 failed, 1 warning, 0 notes,/);
      assert.equal(r.report.summary.fail, 0);
      assert.equal(r.report.summary.warnings, 1);
      assert.equal(r.report.summary.notes, 0);
      assert.deepEqual(r.report.warnings.map((w) => w.split(':')[0]), ['card.modes']);
    } finally { await a.close(); }
  });

  test('the run has a total deadline: later checks are not started and the run is incomplete', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL], { deps: { limits: { runDeadlineSeconds: 0.2 } } });
      assert.equal(r.code, 2, r.stdout);
      assert.match(r.stdout, /took longer than 0\.2 seconds/);
      assert.ok(Object.values(r.states).includes('not_run'));
    } finally { await a.close(); }
  });

  test('sync-too-slow: no extension and an answer slower than the sync limit', async () => {
    const a = await startAgent({ defect: 'sync-too-slow', extension: false });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.deepEqual(failing(r), ['card.task-transport', 'kit.time-limit']);
      assert.equal(r.code, 1);
      assert.match(r.report.checks.find((c) => c.id === 'kit.time-limit').message, /after 0\.6 seconds; without the task transport extension a call has 0\.6 seconds/);
    } finally { await a.close(); }
  });

  test('interface-other-origin: warning fails, calls are not run, the other origin gets no request', async () => {
    const decoy = await startDecoy();
    const a = await startAgent({ defect: 'interface-other-origin', otherOrigin: decoy.origin });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scenarioFile(), ...FULL]);
      assert.deepEqual(failing(r), ['card.interface-origin']);
      assert.equal(r.states['call.version'], 'not_run');
      assert.equal(r.states['kit.cancel'], 'not_run');
      assert.equal(r.code, 2);
      assert.equal(decoy.log.length, 0);
    } finally { await a.close(); await decoy.close(); }
  });

  test('every defect name in the fake agent is covered by a test', () => {
    const covered = new Set([...TABLE.map((t) => t[0]), 'sync-too-slow', 'interface-other-origin', 'cancel-flipback', 'cancel-effect-later']);
    for (const d of DEFECTS) assert.ok(covered.has(d), `defect ${d} has no test`);
  });
});
