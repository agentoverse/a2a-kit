// What the tester met on real agents: a limit on messages per minute, a question that comes only after earlier messages,
// texts that show the server, long inputs, work of the tester that runs into the next check, and clear last lines.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chatDoc, MEMORY, withChat, withCounter } from './helpers/chat-agent.mjs';
import { startRoutes } from './helpers/fake-agent.mjs';
import { atMost, failing, tmpDir, verify, verifyPlatform, writeJson } from './helpers/harness.mjs';
import { makePacer } from '../skills/add-a2a/scripts/lib/pace.mjs';
import { leakInAnswer } from '../skills/add-a2a/scripts/lib/text.mjs';

const dir = tmpDir();
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const required = (r) => failing(r).filter((id) => check(r, id).required);
const S = (...x) => ({ states: x.map((s) => `TASK_STATE_${s}`) });
const DONE = (...contains) => ({ ...S('COMPLETED'), contains });
const run = (opts, { doc = chatDoc(), by = verify, limits, minuteMs, args = [], env } = {}) => withChat(opts, async (a) => Object.assign(await by(['--url', a.url, '--scenarios', file(doc), '--allow-side-effects', ...args], { env, deps: { limits, minuteMs } }), { agent: a }));

describe('--messages-per-minute', () => {
  // A minute of 400 milliseconds, so that the test is short.
  const LIMIT = { n: 20, ms: 390 };
  test('an agent that takes 20 messages a minute: without the option it fails, and the report names the limit', async () => {
    const r = await run({ rate: { n: 20, ms: 60000 } });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /Fix the FAIL lines above\.\nThe agent refused at least one message because of a limit \("Too many chat requests\."\).*run again with --messages-per-minute$/m);
    assert.ok(r.report.limitations.some((l) => /because of a limit/.test(l)));
  });
  test('with it every check passes, also those that send eight at the same moment', async () => {
    const doc = chatDoc({ memory: MEMORY });
    const r = await run({ rate: LIMIT }, { doc, args: ['--messages-per-minute', '20'], minuteMs: 420 });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(required(r), []);
    assert.deepEqual(r.report.warnings.filter((w) => !/unsupported-part/.test(w)), []);
    assert.equal(r.report.limits.messagesPerMinute, 20);
    assert.ok(!r.report.limitations.some((l) => /because of a limit|at the same moment were tested only in part/.test(l)));
    const plain = await run({}, { doc });
    assert.deepEqual(r.states, plain.states, 'the same checks run as without a limit');
  });
  test('a limit below eight: requests at the same moment are spread, and the report says so', async () => {
    const r = await run({}, { args: ['--messages-per-minute', '6'], minuteMs: 60 });
    assert.equal(r.code, 0, r.stdout);
    assert.ok(r.report.limitations.some((l) => /With --messages-per-minute 6 the tester could not send 8 messages at the same moment/.test(l)));
  });
  test('never more than N in a window, and the clock of the tester stands still while it waits', async () => {
    let t = 0;
    const sent = [];
    const p = makePacer({ now: () => t, sleep: async (ms) => { t += ms; }, perMinute: 3, windowMs: 1000 });
    for (let i = 0; i < 10; i++) { await p.slot(); sent.push(t); t += 10; }
    for (let i = 3; i < sent.length; i++) assert.ok(sent[i] - sent[i - 3] >= 1000, sent.join(' '));
    assert.equal(p.now(), 100, 'ten messages of 10 ms');
    await p.room(50);
    assert.equal(p.now(), 100);
    const free = makePacer({ now: () => 5, sleep: () => assert.fail('never waits'), perMinute: null });
    await free.slot(); await free.room(9);
    assert.equal(free.now(), 5);
  });
});

describe('before: a question that comes only after earlier messages', { concurrency: atMost(4) }, () => {
  const LEAD = [{ message: 'my name is Zdenka', expect: DONE('Zdenka') }];
  const ask = { kind: 'needs-input', message: 'which seats are free?', sideEffects: false, before: LEAD, expect: { ...S('INPUT_REQUIRED'), contains: ['Which row, Zdenka'] }, followUp: { message: '12', expect: DONE('I like 12') } };
  const quiet = { kind: 'non-interactive', message: 'which seats are free?', sideEffects: false, before: [{ message: 'my name is Zdenka' }], expect: { ...S('FAILED'), contains: ['Nobody can answer'] } };
  const doc = (over = {}) => chatDoc({ ask, quiet, ...over });
  test('the checks for questions all run, also for the platform', async () => {
    const r = await run({}, { doc: doc(), by: verifyPlatform });
    assert.equal(r.code, 0, r.stdout);
    for (const id of ['kit.needs-input', 'kit.blank-answer', 'kit.open-question', 'kit.non-interactive']) assert.equal(r.states[id], 'pass', check(r, id).message);
    const sent = r.agent.calls('SendMessage').map((c) => c.body.params).filter((p) => p.message && p.message.parts[0]?.text === 'which seats are free?');
    assert.ok(sent.length >= 4 && sent.every((p) => p.message.contextId));
    const names = r.agent.calls('SendMessage').map((c) => c.body.params).filter((p) => p.message && p.message.parts[0]?.text === 'my name is Zdenka');
    assert.ok(names.every((p) => !p.metadata), 'only the message itself says that nobody can answer');
  });
  test('a question in "before" is answered by the next message', async () => {
    const r = await run({}, { doc: doc({ ask: { ...ask, before: [{ message: 'my name is Zdenka' }, { message: 'which seats are free?', expect: S('INPUT_REQUIRED') }, { message: 'row 1' }] } }) });
    assert.equal(r.states['kit.needs-input'], 'pass', check(r, 'kit.needs-input').message);
  });
  test('broken: it asks when nobody can answer; it forgets; a message before does not work out', async () => {
    assert.deepEqual(required(await run({ bad: 'ignores-quiet' }, { doc: doc(), by: verifyPlatform })), ['kit.non-interactive']);
    assert.ok(required(await run({ bad: 'forgets' }, { doc: doc() })).includes('kit.needs-input'));
    const r = await run({}, { doc: doc({ ask: { ...ask, before: [{ message: 'impossible' }] } }) });
    assert.match(check(r, 'kit.needs-input').message, /^ask: message 1 of "before": it ended "TASK_STATE_FAILED" \("I cannot do that"\)$/);
  });
});

describe('a question or a failure that shows the server', { concurrency: atMost(4) }, () => {
  const home = ['', 'home', 'worker', 'project'].join('/');
  test('a path in the question or in the text of a failure is a warning', async () => {
    const r = await run({ asksWith: `Which colour? (run in ${home})`, failsWith: 'I cannot do that: /srv/agent/data/notes.json is missing' });
    assert.equal(r.code, 0, r.stdout);
    assert.match(check(r, 'kit.needs-input').warnings[0], /^ask: the question shows a file path of the server: .*worker\/project\. Callers should not see/);
    assert.match(check(r, 'kit.failure').warnings[0], /^fail: the text of the failure shows a file path of the server: \/srv\/agent\/data\/notes\.json/);
  });
  test('a path that the caller sent, an address and a route are fine', async () => {
    for (const [text, given] of [['Run "rm /tmp/old.txt"?', 'delete /tmp/old.txt'], ['May I open https://example.com/app/docs.html?', ''], ['Use /help or /model gpt', ''], ['Write notes/today.md?', ''], [`Read ${home}?`, `look into ${home}`]]) assert.equal(leakInAnswer(text, given), null, text);
    assert.deepEqual(leakInAnswer('Run "cat /etc/app.conf"?', 'show the settings'), { what: 'a file path of the server', shown: '/etc/app.conf' });
    const r = await run({}, { doc: chatDoc({ ask: { kind: 'needs-input', message: 'order /tmp/a.txt', sideEffects: true, testAccount: 'test', expect: S('INPUT_REQUIRED'), followUp: { message: 'yes', expect: DONE('Ordered') } } }) });
    assert.equal(check(r, 'kit.needs-input').warnings, undefined);
  });
});

test('a long input that breaks the agent is found', async () => {
  const long = { kind: 'behaviour', message: { parts: [{ text: 'hello ', repeat: 4000 }] }, sideEffects: false, expect: DONE('Hello!') };
  assert.equal((await run({}, { doc: chatDoc({ long2: long }) })).code, 0);
  const r = await run({ maxText: 20000 }, { doc: chatDoc({ long2: long }) });
  assert.deepEqual(required(r), ['kit.behaviour']);
  assert.match(check(r, 'kit.behaviour').message, /Internal error/);
});

describe('kit.text-parts and an agent with one rule for each message', { concurrency: atMost(3) }, () => {
  const doc = chatDoc({ sum: { kind: 'behaviour', message: 'two plus two', sideEffects: false, expect: DONE('It is 4') } });
  test('correct: it answers one text with both lines in the same way, so nothing was dropped', async () => {
    const r = await run({ oneRule: true }, { doc });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.states['kit.text-parts'], 'not_applicable', check(r, 'kit.text-parts').message);
    assert.ok(!r.report.warnings.some((w) => /text-parts/.test(w)));
  });
  test('broken: it reads the first part only', async () => {
    const r = await run({ bad: 'first-part' }, { doc });
    assert.equal(r.states['kit.text-parts'], 'fail');
    assert.match(check(r, 'kit.text-parts').message, /holds only the one to the first part, in either order/);
  });
});

test('a greeting that is slow work does not run into the count of the cancel scenario', async () => {
  const doc = chatDoc({ stop: { kind: 'cancel', message: 'forever', sideEffects: false, cancelAfterSeconds: 0.1, settleSeconds: 1, expect: S('CANCELED') } });
  const users = { 'Bearer first-key-1': 'a', 'bearer first-key-1': 'a', 'BEARER first-key-1': 'a' };
  const schemes = { bearer: { httpAuthSecurityScheme: { scheme: 'BEARER' } } };
  const r = await withCounter((counter) => run({ users, schemes, counter, helloMs: 700, stepMs: 150 }, { doc, env: { A: 'Bearer first-key-1' }, args: ['--header-env', 'Authorization=A', '--work-count', counter.url], limits: { workCountPauseMs: 60, patienceSeconds: 3 } }));
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.states['auth.scheme-case'], 'pass');
  assert.equal(r.states['kit.cancel'], 'pass', check(r, 'kit.cancel').message);
});

describe('the last lines say what is wrong', { concurrency: atMost(4) }, () => {
  test('only the published profile could not be read', async () => {
    const routes = await startRoutes({});
    try {
      const quiet = { kind: 'non-interactive', message: 'ask me', sideEffects: false, expect: S('FAILED') };
      const r = await run({}, { doc: chatDoc({ quiet }), by: verifyPlatform, args: ['--profile-url', `${routes.origin}/none.json`] });
      assert.equal(r.code, 2);
      assert.equal(r.report.summary.not_run, 0);
      assert.match(r.stdout, /Incomplete\. The published profile could not be read \(profile: HTTP 404 instead of 200\)\. Check the address of --profile-url/);
      assert.doesNotMatch(r.stdout, /NOT RUN lines|Run with --profile-url to compare/);
      assert.ok(r.report.limitations.some((l) => /The address given with --profile-url could not be read \(profile: HTTP 404/.test(l)));
      assert.equal(r.report.profile.source, 'bundled');
    } finally { await routes.close(); }
  });
  test('checks that did not run', async () => {
    const r = await run({}, { doc: chatDoc({ long: null }) });
    assert.equal(r.code, 2);
    assert.match(r.stdout, /See the NOT RUN lines above/);
    assert.doesNotMatch(r.stdout, /published profile could not be read/);
  });
  test('a counter that never moved: the way out is named; a card that speaks of a cancel in other words is quoted', async () => {
    const doc = chatDoc({ stop: { kind: 'cancel', message: 'forever', sideEffects: false, cancelAfterSeconds: 0.1, expect: S('CANCELED') } });
    const count = (opts) => withCounter((counter) => run({ ...opts, ...(opts.lastStep ? { counter } : {}) }, { doc, args: ['--work-count', counter.url], limits: { workCountPauseMs: 60 } }));
    assert.ok(check(await count({}), 'kit.cancel').limitations.some((l) => /set cancelAfterSeconds in the scenario/.test(l)));
    const r = await count({ lastStep: true, card: { description: 'Talks. Cancel is best effort.' } });
    assert.match(check(r, 'kit.cancel').warnings[0], /The card speaks of a cancel, but the tester does not find this in it: "Cancel is best effort\."/);
  });
});
