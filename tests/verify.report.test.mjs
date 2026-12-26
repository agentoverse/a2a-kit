// The report: warnings and notes are listed and counted the same way, a quick long-running scenario says that the
// time limit was not exercised, and a passing run names the next steps that confirm compatibility.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startAgent } from './helpers/fake-agent.mjs';
import { verifyPlatform as verify, scenarioDoc, tmpDir, writeJson } from './helpers/harness.mjs';
import { PUBLISHED_PROFILE_URL } from '../skills/add-a2a/scripts/verify.mjs';

const dir = tmpDir();
const scen = (doc = scenarioDoc()) => writeJson(dir, `s${Math.random()}.json`, doc);
const FULL = ['--allow-side-effects'];

describe('warnings and notes', () => {
  test('a NOTE (an info check that failed) is listed under notes and counted there, not under warnings', async () => {
    const a = await startAgent({ extension: false });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(r.code, 0, r.stdout);
      assert.match(r.stdout, /^NOTE\s+card\.task-transport/m);
      assert.deepEqual(r.report.warnings, []);
      assert.equal(r.report.summary.warnings, 0);
      assert.equal(r.report.notes.length, 1);
      assert.match(r.report.notes[0], /^card\.task-transport: the extension is not declared/);
      assert.equal(r.report.summary.notes, 1);
      assert.match(r.stdout, /0 failed, 0 warnings, 1 note, /);
    } finally { await a.close(); }
  });

  test('summary counts always equal the lengths of the lists, for a WARN, a NOTE and a warning inside a passing check', async () => {
    const a = await startAgent({ extension: false, defect: 'no-modes', bearer: { word: 'bearer', token: 'tok-1a2b3c4d5e6f7a8b', caseSensitive: true } });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, '--header-env', 'Authorization=T'], { env: { T: 'Bearer tok-1a2b3c4d5e6f7a8b' } });
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.report.summary.warnings, r.report.warnings.length);
      assert.equal(r.report.summary.notes, r.report.notes.length);
      assert.deepEqual(r.report.warnings.map((w) => w.split(':')[0]).sort(), ['auth.scheme-case', 'card.modes']);
      assert.deepEqual(r.report.notes.map((w) => w.split(':')[0]), ['card.task-transport']);
      assert.match(r.stdout, /2 warnings, 1 note, /);
    } finally { await a.close(); }
  });
});

describe('kit.time-limit with a quick agent', () => {
  test('passes, and the limitations say that the time limit was not exercised', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(r.states['kit.time-limit'], 'pass', r.stdout);
      const c = r.report.checks.find((x) => x.id === 'kit.time-limit');
      assert.match(c.limitations[0], /^slow: the agent answered in \d+\.\d s, so the time limit was not exercised/);
      assert.ok(r.report.limitations.some((l) => /^slow: the agent answered in .* not exercised/.test(l)));
      assert.match(r.stdout, /LIMIT: slow: the agent answered in/);
      assert.equal(r.code, 0);
    } finally { await a.close(); }
  });

  test('no such line when the job runs at least as long as the threshold', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL], { deps: { limits: { timeLimitExerciseSeconds: 0.01 } } });
      assert.equal(r.states['kit.time-limit'], 'pass', r.stdout);
      assert.ok(!r.report.limitations.some((l) => /not exercised/.test(l)));
    } finally { await a.close(); }
  });

  test('a direct message answer to a long-running scenario gets the same line', async () => {
    const a = await startAgent();
    try {
      const doc = scenarioDoc();
      doc.scenarios.find((s) => s.kind === 'long-running').message = 'echo Summary done';
      const r = await verify(['--url', a.url, '--scenarios', scen(doc), ...FULL]);
      assert.equal(r.states['kit.time-limit'], 'pass', r.stdout);
      assert.ok(r.report.limitations.some((l) => /^slow: the agent answered in .* not exercised/.test(l)));
    } finally { await a.close(); }
  });
});

describe('next steps', () => {
  test('a passing run names the published profile URL and the platform preflight', async () => {
    const a = await startAgent();
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.report.platformCompatibility, 'not_confirmed');
      assert.equal(r.report.nextSteps.length, 2);
      assert.ok(r.report.nextSteps[0].includes(`--profile-url ${PUBLISHED_PROFILE_URL}`));
      assert.match(r.report.nextSteps[1], /preflight\) when you register the agent/);
      assert.match(r.report.nextSteps[1], /quick, harmless test message/);
      assert.match(r.stdout, /Agentoverse compatibility is not confirmed\.\nNext steps to confirm it:\n  - Compare with the published profile/);
    } finally { await a.close(); }
  });

  test('a failing run has no next steps', async () => {
    const a = await startAgent({ defect: 'no-skills' });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(r.code, 1);
      assert.deepEqual(r.report.nextSteps, []);
      assert.doesNotMatch(r.stdout, /Next steps/);
    } finally { await a.close(); }
  });
});
