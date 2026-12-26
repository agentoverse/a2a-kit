// Agents with no side effects, the limitations list, the task transport budget, version matching like the
// platform, and the notes where the tester is stricter than the platform.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startAgent, startRoutes } from './helpers/fake-agent.mjs';
import { atMost, verifyPlatform as verify, scenarioDoc, tmpDir, writeJson, failing, PROFILE_PATH } from './helpers/harness.mjs';
import fs from 'node:fs';

const dir = tmpDir();
const FULL = ['--allow-side-effects'];
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);

// A file for an agent that changes nothing outside itself.
const noEffectDoc = (over = {}) => ({
  schemaVersion: 1,
  noSideEffects: 'facts.md: the agent only reads its input and answers; it writes no file, row or message.',
  notApplicable: { 'needs-input': 'The original never asks a question.', 'non-interactive': 'The original never asks a question, so there is nothing to skip.' },
  scenarios: [
    { id: 'fail-missing', kind: 'failure', message: 'get note 999', sideEffects: false, expect: { states: ['TASK_STATE_FAILED'], contains: ['999'] } },
    { id: 'repeat', kind: 'duplicate', message: 'count notes matching plants', sideEffects: false, expect: { states: ['TASK_STATE_COMPLETED'], contains: ['Notes matching: 1'] } },
    { id: 'slow', kind: 'long-running', message: 'slow summary', sideEffects: false, expect: { states: ['TASK_STATE_COMPLETED'], contains: ['Summary'] } },
    { id: 'stop', kind: 'cancel', message: 'slow summary long', sideEffects: false, expect: { states: ['TASK_STATE_CANCELED'] } },
    { id: 'find', kind: 'behaviour', message: 'find note plants', sideEffects: false, expect: { states: ['TASK_STATE_COMPLETED'], contains: ['water the plants'] } },
  ],
  ...over,
});

// More than one group at a time, to keep this file short.
describe('groups', { concurrency: atMost(3) }, () => {
describe('an agent with no side effects', { concurrency: atMost(8) }, () => {
  test('the same task for a repeated messageId: LIMITED, exit 0, and the limitation is listed', async () => {
    const a = await startAgent({ dedupAll: true });
    try {
      const r = await verify(['--url', a.url, '--scenarios', file(noEffectDoc())]);
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.states['kit.duplicate'], 'pass_limited');
      assert.match(r.stdout, /^LIMITED\s+kit\.duplicate/m);
      assert.match(r.stdout, /2 passed with limits/, 'and the cancel scenario, which has no probe');
      assert.match(r.stdout, /Local checks passed\. Agentoverse compatibility is not confirmed\./);
      assert.equal(r.report.summary.pass_limited, 2);
      assert.match(r.report.noSideEffects, /writes no file/);
      assert.ok(r.report.limitations.some((l) => /^repeat: effects were not counted/.test(l)), JSON.stringify(r.report.limitations));
      const sends = a.rpcCalls('SendMessage').filter((c) => c.body.params.message.parts[0].text === 'count notes matching plants');
      assert.equal(sends.length, 2);
      assert.equal(sends[0].body.params.message.messageId, sends[1].body.params.message.messageId);
    } finally { await a.close(); }
  });

  test('a new task for a repeated messageId is a warning: A2A leaves repeats to the agent, and nothing was done twice', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', file(noEffectDoc())]);
      assert.deepEqual(failing(r), ['kit.duplicate']);
      assert.equal(r.code, 0);
      assert.match(r.stdout, /^WARN\s+kit\.duplicate/m);
      const c = r.report.checks.find((x) => x.id === 'kit.duplicate');
      assert.match(c.message, /got a new task/);
      assert.deepEqual([c.required, c.severity, c.origin], [false, 'warning', 'kit']);
    } finally { await a.close(); }
  });

  test('a message answer: the same text for a repeated messageId is LIMITED', async () => {
    const doc = noEffectDoc();
    doc.scenarios[1] = { id: 'repeat', kind: 'duplicate', message: 'echo same words', sideEffects: false, expect: { states: ['TASK_STATE_COMPLETED'], contains: ['same words'] } };
    const a = await startAgent({ dedupAll: true });
    try {
      const r = await verify(['--url', a.url, '--scenarios', file(doc)]);
      assert.equal(r.states['kit.duplicate'], 'pass_limited', r.stdout);
      assert.match(r.report.checks.find((c) => c.id === 'kit.duplicate').message, /same answer/);
    } finally { await a.close(); }
  });

  test('the file is refused when it contradicts itself or gives no evidence', async () => {
    const bad = [
      (d) => { d.scenarios[1].probe = { message: 'count notes', expect: { states: ['TASK_STATE_COMPLETED'], contains: ['Notes'] } }; },
      (d) => { d.scenarios[0].sideEffects = true; d.scenarios[0].testAccount = 'x-account'; },
      (d) => { d.noSideEffects = 'none'; },
      (d) => { d.noSideEffects = 5; },
      (d) => { d.notApplicable.duplicate = 'There is nothing to repeat here.'; },
    ];
    for (const mut of bad) {
      const d = noEffectDoc();
      mut(d);
      const r = await verify(['--url', 'https://example.com', '--scenarios', file(d)], { report: false });
      assert.equal(r.code, 3, r.stderr);
      assert.match(r.stderr, /^error: scenario file: /);
    }
  });

  test('without noSideEffects, a duplicate scenario without a probe is still required, and LIMITED at best', async () => {
    const d = noEffectDoc();
    delete d.noSideEffects;
    const [bad, good] = [await startAgent(), await startAgent({ dedupAll: true })];
    try {
      const r = await verify(['--url', bad.url, '--scenarios', file(d)]);
      assert.deepEqual(failing(r), ['kit.duplicate']);
      assert.equal(r.code, 1);
      const g = await verify(['--url', good.url, '--scenarios', file(d)]);
      assert.equal(g.code, 0, g.stdout);
      assert.equal(g.states['kit.duplicate'], 'pass_limited');
    } finally { await bad.close(); await good.close(); }
  });
});

describe('limitations are never empty', { concurrency: atMost(8) }, () => {
  test('a run without a scenario file lists the checks that did not run, the bundled profile and the standing limits', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url]);
      const l = r.report.limitations;
      assert.ok(l.some((x) => /^kit\.duplicate did not run/.test(x)));
      assert.ok(l.some((x) => /copy bundled with the kit/.test(x)));
      assert.ok(l.some((x) => /Restarts and crashes were not tested/.test(x)));
      assert.ok(l.some((x) => /not called by the platform/.test(x)));
      assert.match(r.stdout, /^Not checked:$/m);
    } finally { await a.close(); }
  });

  test('a kind marked not applicable is listed with its reason', async () => {
    const a = await startAgent({ dedupAll: true });
    try {
      const r = await verify(['--url', a.url, '--scenarios', file(noEffectDoc())]);
      assert.ok(r.report.limitations.some((x) => x === 'kit.needs-input was not checked: marked not applicable (The original never asks a question.)'), JSON.stringify(r.report.limitations));
    } finally { await a.close(); }
  });

  test('a full pass against the published profile still lists the standing limits but not the bundled-copy line', async () => {
    const live = JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'));
    delete live.status; delete live.note;
    const routes = await startRoutes({ '/p.json': { body: live } });
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', file(scenarioDoc()), ...FULL, '--profile-url', `${routes.origin}/p.json`]);
      assert.equal(r.code, 0, r.stdout);
      assert.ok(!r.report.limitations.some((x) => /copy bundled/.test(x)));
      assert.ok(r.report.limitations.length >= 4);
    } finally { await a.close(); await routes.close(); }
  });
});

describe('the task transport budget, like the platform', { concurrency: atMost(8) }, () => {
  test('stepBudgetSeconds in the card sets how long the tester waits', async () => {
    const a = await startAgent({ slowMs: 1200, stepBudget: 1 });
    try {
      const r = await verify(['--url', a.url, '--scenarios', file(scenarioDoc()), ...FULL]);
      assert.equal(r.states['kit.time-limit'], 'pass', r.stdout);
      assert.match(r.report.checks.find((c) => c.id === 'card.task-transport').message, /step budget is 1 seconds/);
    } finally { await a.close(); }
  });

  test('without stepBudgetSeconds the default budget applies, and a slower task fails', async () => {
    const a = await startAgent({ slowMs: 1200 });
    try {
      const r = await verify(['--url', a.url, '--scenarios', file(scenarioDoc()), ...FULL]);
      assert.equal(r.states['kit.time-limit'], 'fail');
      assert.match(r.report.checks.find((c) => c.id === 'kit.time-limit').message, /step budget\) plus 0\.5 seconds of grace/);
    } finally { await a.close(); }
  });

  test('a stepBudgetSeconds the platform ignores (not a whole number from 1 to 1500) gives the default', async () => {
    for (const v of [5000, '1', 1.5, 0]) {
      const a = await startAgent({ slowMs: 1200, stepBudget: v });
      try {
        const r = await verify(['--url', a.url, '--scenarios', file(scenarioDoc()), ...FULL]);
        assert.equal(r.states['kit.time-limit'], 'fail', String(v));
      } finally { await a.close(); }
    }
  });
});

describe('versions are matched like the platform: Major.Minor', { concurrency: atMost(8) }, () => {
  test('1.0.3 and " 1.0 " are version 1.0; the other versions are still rejected', async () => {
    for (const v of ['1.0.3', ' 1.0 ']) {
      const a = await startAgent({ protocolVersion: v });
      try {
        const r = await verify(['--url', a.url, '--scenarios', file(scenarioDoc()), ...FULL]);
        assert.equal(r.states['card.interface'], 'pass', v);
        assert.equal(r.code, 0, r.stdout);
        const sent = new Set(a.log.map((l) => l.headers['a2a-version']));
        for (const x of ['0.3', '1.1', '99.0']) assert.ok(sent.has(x), x);
      } finally { await a.close(); }
    }
  });

  test('"v1.0", "1" and "1.1" are not usable', async () => {
    for (const v of ['v1.0', '1', '1.1']) {
      const a = await startAgent({ protocolVersion: v });
      try {
        const r = await verify(['--url', a.url]);
        assert.equal(r.states['card.interface'], 'fail', v);
      } finally { await a.close(); }
    }
  });
});

describe('a rule of the specification is named as one, also with the platform profile', { concurrency: atMost(8) }, () => {
  test('a missing artifactId fails call.shape and names the spec', async () => {
    const a = await startAgent({ defect: 'shape-no-artifact-id' });
    try {
      const r = await verify(['--url', a.url]);
      const c = r.report.checks.find((x) => x.id === 'call.shape');
      assert.deepEqual([c.state, c.origin], ['fail', 'spec']);
      assert.match(c.message, /artifactId is missing/);
    } finally { await a.close(); }
  });
  test('a leftover "kind" field is the only shape rule of the platform', async () => {
    const a = await startAgent({ defect: 'shape-kind-on-task' });
    try {
      const c = (await verify(['--url', a.url])).report.checks.find((x) => x.id === 'call.shape');
      assert.deepEqual([c.state, c.origin], ['fail', 'platform']);
    } finally { await a.close(); }
  });
  test('missing skill tags fail card.skills and name the spec', async () => {
    const a = await startAgent({ defect: 'card-no-tags' });
    try {
      const r = await verify(['--url', a.url]);
      assert.match(r.report.checks.find((c) => c.id === 'card.skills').message, /specification requires this/);
    } finally { await a.close(); }
  });
});

test('the total deadline reached between two scenarios of one kind marks the second not run, not a tester error', async () => {
  const doc = scenarioDoc();
  // Only the clock jumps; everything before the first failure scenario takes no time.
  doc.scenarios = doc.scenarios.filter((x) => x.kind !== 'cancel');
  doc.scenarios.push({ id: 'fail-missing-2', kind: 'failure', message: 'get note 998', sideEffects: false, expect: { states: ['TASK_STATE_FAILED'] } });
  const a = await startAgent();
  try {
    const first = () => a.rpcCalls('SendMessage').some((c) => c.body.params.message.parts[0].text === 'get note 999');
    const r = await verify(['--url', a.url, '--scenarios', file(doc), ...FULL], { deps: { now: () => Date.now() + (first() ? 1e9 : 0), limits: { runDeadlineSeconds: 100 } } });
    const failure = r.report.checks.find((c) => c.id === 'kit.failure');
    assert.equal(failure.state, 'not_run', failure.message);
    assert.match(failure.scenarios[1].message, /took longer than 100 seconds/);
    assert.equal(r.code, 2);
  } finally { await a.close(); }
});
});
