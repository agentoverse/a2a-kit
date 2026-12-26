// The default profile: broken agents must fail on the check that is there to catch them, and on no other.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chatDoc, MEMORY, withChat } from './helpers/chat-agent.mjs';
import { startAgent } from './helpers/fake-agent.mjs';
import { atMost, failing, tmpDir, verify, writeJson } from './helpers/harness.mjs';

const dir = tmpDir();
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const run = (opts, { doc = chatDoc(), args = [], limits } = {}) => withChat(opts, (a) => verify(['--url', a.url, '--scenarios', file(doc), '--allow-side-effects', ...args], { deps: { limits } }));

const status = (s) => (t) => ({ ...t, status: { ...t.status, ...s } });
// name -> agent, checks that fail, what the first of them says, and the origin of the broken rule
const TABLE = {
  'a plain send that returns a working task': [{ bad: 'plain-send-working' }, ['kit.behaviour', 'kit.blocking-send'], /came back with "TASK_STATE_WORKING"/, 'spec'],
  'returnImmediately tasks that GetTask does not know': [{ bad: 'lost-tasks' }, ['call.task', 'kit.cancel', 'kit.duplicate', 'kit.failure', 'kit.needs-input', 'kit.time-limit'], /-32001 .* for a task the agent just returned/, 'spec'],
  'a failure reported as success': [{ bad: 'fakes-success' }, ['kit.failure'], /state is "TASK_STATE_COMPLETED"/, 'kit'],
  'a repeated message that does the work again': [{ bad: 'repeats' }, ['kit.duplicate'], /Lines: 2/, 'kit'],
  'a time with an offset': [{ mangle: status({ timestamp: '2026-01-31T10:00:00+00:00' }) }, null, /must be a UTC time that ends in Z/, 'spec'],
  'an impossible date': [{ mangle: status({ timestamp: '2026-02-30T10:00:00Z' }) }, null, /must be a UTC time/, 'spec'],
  'a card with an empty tags list': [{ card: { skills: [{ id: 'a', name: 'b', description: 'c', tags: [] }] } }, ['card.skills'], /at least one keyword/, 'spec'],
  'a card with a scheme in the 0.3 form': [{ card: { securitySchemes: { b: { type: 'http', scheme: 'bearer' } } } }, ['card.security'], /not in the A2A 1\.0 JSON form/, 'spec'],
  'a stack trace for invalid JSON': [{ bad: 'json-trace' }, ['kit.broken-json'], /shows a Python stack trace/, 'kit'],
  'HTTP 200 "ok" for invalid JSON': [{ bad: 'json-ignored' }, ['kit.broken-json'], /HTTP 200, the reply is not JSON/, 'kit'],
  'a debug page for wrong parameters': [{ bad: 'params-500' }, ['kit.wrong-params'], /HTTP 500\) shows a stack trace/, 'kit'],
  'a message-less request that starts work': [{ bad: 'params-ok' }, ['kit.wrong-params'], /as if the request were fine/, 'spec'],
  'a stack trace for a large body': [{ tooLarge: (send) => send(413, '<pre>PayloadTooLargeError: request entity too large<br> &nbsp; &nbsp;at readStream (/srv/app/node_modules/raw-body/index.js:163:17)</pre>') }, ['kit.oversized-body'], /shows a stack trace/, 'kit'],
  'HTTP 500 for a large body': [{ tooLarge: (send) => send(500, { error: 'oops' }) }, ['kit.oversized-body'], /HTTP 500/, 'kit'],
  'no answer to a large body': [{ tooLarge: () => {} }, ['kit.oversized-body'], /no complete answer.*--timeout-seconds/, 'kit'],
  'streaming declared but not there': [{ card: { capabilities: { streaming: true } } }, ['kit.streaming'], /declares streaming, but .*-32004/, 'spec'],
  'a stream that is one JSON answer': [{ streaming: true, bad: 'stream-is-json' }, ['kit.streaming'], /not an event stream/, 'spec'],
  'a stream that does not begin with the task': [{ streaming: true, bad: 'stream-no-task' }, ['kit.streaming'], /begins with statusUpdate/, 'spec'],
  'a stream with another request id': [{ streaming: true, bad: 'stream-wrong-id' }, ['kit.streaming'], /id does not match/, 'spec'],
  'a stream that ends before the task': [{ streaming: true, bad: 'stream-cut' }, ['kit.streaming'], /ended while the task was/, 'spec'],
  'a stream that mixes in another task': [{ streaming: true, bad: 'stream-other-task' }, ['kit.streaming'], /another task/, 'spec'],
  'a stream that goes on after the end': [{ streaming: true, bad: 'stream-after-final' }, ['kit.streaming'], /came after the final state/, 'spec'],
  'a stream that is never closed': [{ streaming: true, bad: 'stream-stays-open' }, ['kit.streaming'], /stayed open for 0\.3 seconds/, 'spec'],
  'work that the agent cannot cancel, although the file says so': [{ notCancelable: true }, ['kit.cancel'], /-32002 .*A2A allows this answer/, 'kit'],
};

describe('broken agents fail on the right check', { concurrency: atMost(8) }, () => {
  for (const [name, [opts, expected, says, origin]] of Object.entries(TABLE)) {
    test(name, async () => {
      const r = await run(opts);
      if (expected) assert.deepEqual(failing(r).filter((id) => check(r, id).required), expected, r.stdout);
      const first = r.report.checks.find((c) => c.state === 'fail');
      const c = expected ? check(r, expected.length === 2 ? 'kit.blocking-send' : expected[0]) : first;
      assert.equal(r.code, 1, r.stdout);
      assert.match(c.message, says);
      assert.equal(c.origin, origin);
      assert.ok(c.hint);
      if (origin === 'kit') assert.match(r.stdout, /Rule of: this kit\. A2A itself does not require it/);
      else assert.match(r.stdout, /Rule of: the A2A 1\.0 specification/);
    });
  }

  for (const [bad, says] of [['forgets', /turn 2 of 2: the answer does not contain "Zdenka"/], ['global-memory', /in a new conversation: the answer contains "Zdenka"/], ['no-context-id', /turn 1 of 2: the answer has no contextId/], ['new-context-id', /the answer has another one/]]) {
    test(`a conversation with ${bad}`, async () => {
      const r = await run({ bad }, { doc: chatDoc({ memory: MEMORY }) });
      assert.deepEqual(failing(r), ['kit.behaviour'], r.stdout);
      assert.match(check(r, 'kit.behaviour').message, says);
      assert.equal(check(r, 'kit.behaviour').origin, /context-id/.test(bad) ? 'spec' : 'kit');
    });
  }

  test('a missing file part names what came instead', async () => {
    const r = await run({}, { doc: chatDoc({ draw: { kind: 'behaviour', sideEffects: false, message: 'draw', expect: { states: ['TASK_STATE_COMPLETED'], parts: [{ type: 'file', mediaType: 'application/pdf' }] } } }) });
    assert.deepEqual(failing(r), ['kit.behaviour']);
    assert.match(check(r, 'kit.behaviour').message, /no part of type file application\/pdf\. It has: raw image\/png, data/);
  });

  test('a large body that stops the agent', async () => {
    const r = await run({ tooLarge: (send, { req, server }) => { server.close(); server.closeAllConnections(); req.destroy(); } });
    assert.match(check(r, 'kit.oversized-body').message, /the agent stopped answering/);
    assert.equal(r.code, 1);
  });

  test('a stream that is there but not declared is a warning', async () => {
    const r = await run({ bad: 'hidden-stream' });
    assert.equal(r.code, 0, r.stdout);
    assert.match(check(r, 'kit.streaming').warnings[0], /card does not declare it/);
  });

  test('work slower than the limit: the message names the option', async () => {
    const r = await run({ workMs: 700 }, { limits: { taskSeconds: 0.3 } });
    assert.match(check(r, 'call.task').message, /still "TASK_STATE_WORKING" after 0\.3 seconds; .*--task-seconds/);
    assert.equal(check(r, 'call.task').origin, 'kit', 'A2A sets no time limit');
    const m = await run({ workMs: 700, messageOnly: true }, { limits: { taskSeconds: 0.3 } });
    assert.match(check(m, 'call.send').message, /no complete answer within 0\.3 seconds\. .*--task-seconds/);
    assert.equal(m.states['kit.failure'], 'not_run', 'no point in waiting for every scenario too');
  });

  test('returnImmediately that is not immediate is a warning', async () => {
    const r = await run({ bad: 'holds', slowMs: 200, workMs: 80 }, { doc: chatDoc({ stop: null, ask: null }, { notApplicable: { cancel: 'Nothing can be stopped.', 'needs-input': 'It never asks.' } }), limits: { heldSendSeconds: 0.05 } });
    assert.equal(r.code, 0, r.stdout);
    assert.match(check(r, 'call.task').warnings[0], /held a call with returnImmediately/);
    assert.match(check(r, 'kit.time-limit').warnings[0], /held a call/);
  });

  test('a Content-Type other than JSON is a warning', async () => {
    const r = await run({ headers: { 'content-type': 'text/html' } });
    assert.equal(r.code, 0, r.stdout);
    assert.match(check(r, 'call.send').warnings[0], /Content-Type "text\/html"/);
  });

  test('an agent that answers only with errors: a clear message, no tester error', async () => {
    const a = await startAgent({ greetingError: 'later' });
    try {
      const doc = chatDoc({ stop: { kind: 'cancel', message: 'Hello. This is a harmless connection test', sideEffects: false, expect: { states: ['TASK_STATE_CANCELED'] } }, long: { kind: 'long-running', message: 'Hello. This is a harmless connection test', sideEffects: false, expect: { states: ['TASK_STATE_COMPLETED'] } } });
      const r = await verify(['--url', a.url, '--scenarios', file(doc)]);
      assert.match(check(r, 'kit.cancel').message, /JSON-RPC error -32603 \(later\), so there was no task to cancel/);
      assert.match(check(r, 'kit.time-limit').message, /state is "JSONRPC_ERROR"/);
      assert.doesNotMatch(r.stdout, /could not run/);
    } finally { await a.close(); }
  });

  test('a reply over the limit names the option', async () => {
    const mangle = (t) => ({ ...t, artifacts: [{ artifactId: 'a', parts: [{ text: 'x'.repeat(5000) }] }] });
    const r = await run({ mangle }, { limits: { maxReplyBytes: 3000 } });
    assert.match(check(r, 'call.send').message, /larger than the limit of 3000 bytes\. .*--max-reply-mb/);
  });

  test('time spent in long-running scenarios does not count towards the run limit, and long-running is last', () => withChat({}, async (a) => {
    // The clock jumps 100 seconds for every slow message, so nothing here depends on how fast this computer is.
    const slow = () => a.calls('SendMessage').filter((c) => c.body.params.message && c.body.params.message.parts[0] && c.body.params.message.parts[0].text === 'slow').length;
    const doc = chatDoc({ long2: { kind: 'long-running', message: 'slow', sideEffects: false, expect: { states: ['TASK_STATE_COMPLETED'] } } });
    const r = await verify(['--url', a.url, '--scenarios', file(doc), '--allow-side-effects'], { deps: { now: () => Date.now() + slow() * 1e5, limits: { runDeadlineSeconds: 60, taskSeconds: 1000 } } });
    assert.equal(r.states['kit.time-limit'], 'pass', r.stdout);
    assert.deepEqual(r.report.checks.slice(-2).map((c) => c.id), ['kit.time-limit', 'kit.hang-up']);
  }));
});
