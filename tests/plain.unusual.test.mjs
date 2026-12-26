// The default profile, plain A2A 1.0: agents that are correct but unusual must pass, and nothing is said about a platform.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chatDoc, MEMORY, withChat } from './helpers/chat-agent.mjs';
import { startAgent } from './helpers/fake-agent.mjs';
import { atMost, failing, scenarioDoc, tmpDir, verify, writeJson } from './helpers/harness.mjs';

const dir = tmpDir();
const file = (doc) => writeJson(dir, `s${Math.random()}.json`, doc);
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const BEARER = { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } };

// Runs a full scenario file and expects exit 0.
const passes = (opts, { doc = chatDoc(), args = [], env, limits, see = () => {} } = {}) => withChat(opts, async (a) => {
  const r = await verify(['--url', a.url + (opts.urlPath || ''), '--scenarios', file(doc), '--allow-side-effects', ...args], { env, deps: { limits } });
  assert.deepEqual(failing(r).filter((id) => check(r, id).required), [], r.stdout);
  assert.equal(r.code, 0, r.stdout);
  await see(r, a);
  return r;
});

describe('correct but unusual agents pass', { concurrency: atMost(8) }, () => {
  test('a chat agent with background tasks; no word about a platform anywhere', () => passes({}, { see: (r) => {
    assert.doesNotMatch(r.stdout + r.reportText, /agentoverse|preflight|registration|\b205\b/i);
    assert.match(r.stdout, /^Profile: a2a-1\.0 \(plain A2A 1\.0, no platform\)$/m);
    assert.match(r.stdout, /All required checks passed/);
    assert.equal(r.report.profile.id, 'a2a-1.0');
    assert.equal(r.report.platformCompatibility, null);
    assert.deepEqual(r.report.warnings, []);
    assert.equal(r.states['call.task'], 'pass', 'the test message was read with GetTask');
    for (const c of r.report.checks) assert.ok(['spec', 'kit'].includes(c.origin), c.id);
  } }));

  test('no platform metadata is sent or needed, and non-interactive is optional', () => passes({}, { see: (r, a) => {
    assert.equal(r.states['kit.non-interactive'], 'not_applicable');
    assert.ok(a.calls('SendMessage').every((c) => c.body.params.metadata === undefined || !Object.keys(c.body.params.metadata).some((k) => k !== 'padding')));
  } }));

  test('an agent that answers with messages only', () => passes({ messageOnly: true, streaming: true }, {
    doc: chatDoc({ ask: null, stop: null, twice: null, long: null, memory: MEMORY }, { noSideEffects: 'The agent only talks and stores nothing.', notApplicable: { cancel: 'Every answer comes at once.', 'needs-input': 'It never asks for more.', 'long-running': 'Every answer comes at once.' } }),
    see: (r) => { assert.equal(r.states['kit.duplicate'], 'not_applicable'); assert.equal(r.states['kit.streaming'], 'pass', r.stdout); },
  }));

  test('a slow agent passes with the default idea of time, on every kind of send', () => passes({ workMs: 700, slowMs: 1200 }, { doc: chatDoc({ twice: null }, { noSideEffects: 'It only talks and stores nothing.' }), limits: { taskSeconds: 15, requestTimeoutSeconds: 0.6, followUpGraceSeconds: 5 } }));

  test('conversation memory: turns in one context, and a fresh context that knows nothing', () => passes({}, { doc: chatDoc({ memory: MEMORY }), see: (r, a) => {
    const said = a.calls('SendMessage').map((c) => c.body.params.message).filter((m) => m && m.parts && m.parts[0] && m.parts[0].text === 'what is my name?');
    assert.deepEqual(said.map((m) => !!m.contextId), [true, false, true, true, true, true], 'in the conversation, in a new one, twice after two turns at the same moment, after a cancel and after a failure');
    assert.ok(!r.report.limitations.some((l) => /remembers earlier messages/.test(l)));
  } }));

  test('files in, files and data out', () => passes({}, { doc: chatDoc({
    file: { kind: 'behaviour', sideEffects: false, message: { parts: [{ text: 'describe' }, { raw: 'aGVsbG8=', mediaType: 'text/plain', filename: 'a.txt' }] }, expect: { states: ['TASK_STATE_COMPLETED'], contains: ['a.txt with 5 bytes'] } },
    draw: { kind: 'behaviour', sideEffects: false, message: 'draw', expect: { states: ['TASK_STATE_COMPLETED'], parts: [{ type: 'file', mediaType: 'image/*' }, { type: 'raw', filename: 'cat.png' }, { type: 'data', contains: ['"width":64'] }] } },
  }) }));

  test('wording that changes from run to run is matched by a pattern or by one of several texts', () => passes({}, { doc: chatDoc({
    any: { kind: 'behaviour', sideEffects: false, message: 'capital of France?', expect: { states: ['TASK_STATE_COMPLETED'], containsAny: ['Paris', 'paris'], notMatches: ['(?i)\\b(london|berlin)\\b'] } },
  }) }));

  test('streaming with keep-alive comments, CRLF and an event in two pieces', () => passes({ streaming: true }, { see: (r) => {
    assert.equal(r.states['kit.streaming'], 'pass');
    assert.match(check(r, 'kit.streaming').message, /3 events, the task ended "TASK_STATE_COMPLETED"/);
    assert.ok(r.report.limitations.some((l) => /^Joining a running task with SubscribeToTask/.test(l)));
  } }));

  test('a cancel that takes a moment, of running and of waiting work', () => passes({ cancelMs: 60 }, { doc: chatDoc({ parked: { kind: 'cancel', message: 'ask me', sideEffects: false, expect: { states: ['TASK_STATE_CANCELED'] } } }) }));

  test('an agent that forgets a task once it is cancelled passes, with a limitation', () => passes({ purge: true }, { see: (r) => {
    assert.ok(r.report.limitations.some((l) => /removed the task after the cancel, which A2A allows/.test(l)));
  } }));

  test('an agent that checks the form of task ids (-32602), its own form included', async () => {
    await passes({ uuidOnly: true });
    await passes({ uuidOnly: true, prefix: 'task_' });
  });

  test('the error for a wrong version may have a null id: a warning', () => passes({ nullIds: true }, {
    doc: chatDoc(), see: (r) => assert.ok(r.report.warnings.some((w) => /^kit\.version-rejected: .*"id": null/.test(w)), r.stdout),
  }));

  test('null in optional fields and an extra "kind" are warnings', () => passes({
    mangle: (t) => ({ ...t, kind: 'task', history: null, metadata: null, status: { ...t.status, message: t.status.message ?? null } }), card: { iconUrl: null, provider: null },
  }, { see: (r) => {
    assert.ok(r.report.warnings.some((w) => /^card\.fetch: the card has null in iconUrl, provider/.test(w)), JSON.stringify(r.report.warnings));
    assert.ok(r.report.warnings.some((w) => /"kind" field/.test(w)));
    assert.ok(r.report.warnings.some((w) => /history is null/.test(w)));
  } }));

  test('a reply over 256 KB', () => passes({ mangle: (t) => (t.artifacts ? { ...t, artifacts: [...t.artifacts, { artifactId: 'big', parts: [{ raw: 'QUJD'.repeat(80000), mediaType: 'application/pdf' }] }] } : t) }));

  test('any security scheme is fine: OpenID Connect, mutual TLS, a query key, a name with "internal"', async () => {
    const schemes = {
      sso: { openIdConnectSecurityScheme: { openIdConnectUrl: 'https://auth.example.test/.well-known/openid-configuration' } },
      cert: { mtlsSecurityScheme: {} }, 'corp-internal': { apiKeySecurityScheme: { location: 'query', name: 'key' } }, jar: { apiKeySecurityScheme: { location: 'cookie', name: 'sid' } },
    };
    await passes({ schemes, requirements: [{ schemes: { sso: { list: [] } } }], users: { 'Bearer token-token-1': 'a' } }, { args: ['--header-env', 'Authorization=T'], env: { T: 'Bearer token-token-1' }, see: (r) => {
      assert.equal(r.states['card.security'], 'pass');
      assert.equal(r.states['kit.auth-required'], 'pass');
      assert.deepEqual(r.report.warnings, []);
    } });
    await passes({ schemes, requirements: [{ schemes: { 'corp-internal': { list: [] } } }], users: { 'query-key-12345': 'a' }, query: 'key' }, { args: ['--query-env', 'key=K'], env: { K: 'query-key-12345' }, see: (r, a) => {
      assert.equal(r.states['kit.auth-required'], 'pass', r.stdout);
      assert.ok(a.log.some((l) => l.url === '/rpc?key=query-key-12345'));
      assert.ok(!(r.stdout + r.reportText).includes('query-key-12345'));
    } });
    await passes({ schemes, requirements: [{ schemes: { jar: { list: [] } } }], users: { 'sid=cookie-12345678': 'a' }, header: 'cookie' }, { args: ['--header-env', 'Cookie=C'], env: { C: 'sid=cookie-12345678' } });
    await passes({ schemes, requirements: [{ schemes: { cert: { list: [] } } }] }, { see: (r) => assert.ok(r.report.limitations.some((l) => /client certificate was not tested/.test(l))) });
  });

  test('a card with two http schemes: the word that belongs to the token is tested, never the other one', () => passes({
    schemes: { basic: { httpAuthSecurityScheme: { scheme: 'Basic' } }, ...BEARER }, requirements: [{ schemes: { basic: { list: [] } } }, { schemes: { bearer: { list: [] } } }],
    users: { 'Bearer secret-token-9': 'a', 'bearer secret-token-9': 'a' },
  }, { args: ['--header-env', 'Authorization=T'], env: { T: 'Bearer secret-token-9' }, see: (r, a) => {
    assert.equal(r.states['auth.scheme-case'], 'pass');
    assert.ok(!a.log.some((l) => /^basic/i.test(l.headers.authorization || '')));
  } }));

  test('a card that offers an API key or an http scheme, used with the key', () => passes({
    schemes: { key: { apiKeySecurityScheme: { location: 'header', name: 'X-Api-Key' } }, ...BEARER }, requirements: [{ schemes: { key: { list: [] } } }, { schemes: { bearer: { list: [] } } }],
    users: { 'api-key-123456': 'a' }, header: 'x-api-key',
  }, { args: ['--header-env', 'X-Api-Key=K'], env: { K: 'api-key-123456' }, see: (r) => {
    assert.equal(r.states['auth.scheme-case'], 'not_applicable');
    assert.ok(r.report.limitations.some((l) => /http \(Authorization\) scheme of the card was not tested/.test(l)));
  } }));

  test('a refusal as a JSON-RPC error counts as a refusal', () => passes({
    schemes: BEARER, users: { 'Bearer secret-token-9': 'a', 'bearer secret-token-9': 'a' }, refuse: (send, body) => send(200, { jsonrpc: '2.0', id: body ? body.id : null, error: { code: -32040, message: 'Unauthorized' } }),
  }, { args: ['--header-env', 'Authorization=T'], env: { T: 'Bearer secret-token-9' }, see: (r) => assert.equal(r.states['kit.auth-required'], 'pass', r.stdout) }));

  test('a body limit that closes the connection, or answers with an HTML 413, is a warning', async () => {
    await passes({ tooLarge: (send, { req }) => req.destroy() }, { see: (r) => assert.match(check(r, 'kit.oversized-body').warnings[0], /closed without an answer|413/) });
    await passes({ tooLarge: (send) => send(413, '<html><head><title>413 Request Entity Too Large</title></head></html>', { 'content-type': 'text/html' }) }, { see: (r) => assert.match(check(r, 'kit.oversized-body').warnings[0], /HTML page/) });
  });

  test('an agent without a body limit refuses the oversized request for its missing message', () => passes({ bodyLimit: 1e9 }));

  test('a card that lists gRPC 0.3 too: 0.3 is still tried on JSON-RPC', () => passes({
    card: (origin) => ({ supportedInterfaces: [{ url: 'https://grpc.example.test', protocolBinding: 'GRPC', protocolVersion: '0.3' }, { url: `${origin}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }),
  }, { see: (r, a) => assert.ok(a.log.some((l) => l.headers['a2a-version'] === '0.3')) }));

  test('an agent that serves 0.3 and 1.0 on one address, and says so', () => passes({
    versions: ['0.3', '1.0'], card: (origin) => ({ supportedInterfaces: ['1.0', '0.3'].map((v) => ({ url: `${origin}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: v })) }),
  }));

  test('a call without the version header that is served as 1.0 is a warning', () => passes({ noHeaderOk: true }, { see: (r) => assert.match(check(r, 'kit.version-rejected').warnings[0], /without the A2A-Version header/) }));

  test('a card under a path: found from --url, and with --card-url', async () => {
    const cardPath = '/agents/chat/.well-known/agent-card.json';
    await passes({ cardPath, urlPath: '/agents/chat' }, { see: (r) => assert.ok(r.report.limitations.some((l) => /not at \/\.well-known\/agent-card\.json on the host root/.test(l))) });
    await withChat({ cardPath: '/cards/7' }, async (a) => {
      const r = await verify(['--card-url', `${a.url}/cards/7`, '--scenarios', file(chatDoc()), '--allow-side-effects']);
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.report.target.cardUrl, `${a.url}/cards/7`);
      const lost = await verify(['--url', a.url]);
      assert.equal(lost.states['card.fetch'], 'fail');
      assert.match(check(lost, 'card.fetch').message, /--card-url/);
      const platform = await verify(['--url', a.url, '--card-url', `${a.url}/cards/7`, '--profile', 'agentoverse-1'], { report: false });
      assert.equal(platform.code, 3);
      assert.match(platform.stderr, /host root/);
    });
    await withChat({ cardPath }, async (a) => {
      const r = await verify(['--url', `${a.url}/agents/chat`, '--profile', 'agentoverse-1']);
      assert.equal(r.states['card.fetch'], 'fail', 'the platform reads the host root only');
    });
  });

  test('localhost and 127.0.0.1 with the same port are the same place', () => passes({ card: (origin) => ({ supportedInterfaces: [{ url: `${origin.replace('127.0.0.1', 'localhost')}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }) }));

  test('a required extension: refused and explained, and passed with --extension', async () => {
    const extension = 'https://example.test/ext/v1';
    const opts = { extension, card: { capabilities: { extensions: [{ uri: extension, required: true }] } } };
    await passes(opts, { args: ['--extension', extension] });
    await withChat(opts, async (a) => {
      const r = await verify(['--url', a.url, '--scenarios', file(chatDoc()), '--allow-side-effects']);
      assert.deepEqual(failing(r), ['call.send']);
      assert.match(check(r, 'call.send').message, /-32008.*"required": false.*--extension/);
      assert.match(check(r, 'card.parse').warnings[0], /marks the extension/);
      assert.equal(r.states['kit.cancel'], 'not_run');
    });
  });

  test('the notes agent passes too, and one scenario file works for both profiles', async () => {
    const a = await startAgent();
    try {
      const f = file(scenarioDoc());
      for (const args of [[], ['--profile', 'agentoverse-1']]) assert.equal((await verify(['--url', a.url, '--scenarios', f, '--allow-side-effects', ...args])).code, 0);
    } finally { await a.close(); }
  });
});

test('an agent without JSON-RPC is valid A2A but cannot be tested: exit 2, not a failure', () => withChat({
  card: (origin) => ({ supportedInterfaces: [{ url: `${origin}/v1`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }] }),
}, async (a) => {
  const r = await verify(['--url', a.url]);
  assert.equal(r.code, 2, r.stdout);
  assert.match(check(r, 'card.interface').message, /HTTP\+JSON.*valid A2A.*only JSON-RPC/);
}));

test('cancel can be marked not applicable next to a needs-input scenario, but not for the platform', () => withChat({}, async (a) => {
  const f = file(chatDoc({ stop: null }, { notApplicable: { cancel: 'The work cannot be stopped once begun.' } }));
  assert.equal((await verify(['--url', a.url, '--scenarios', f, '--allow-side-effects'])).code, 0);
  assert.equal((await verify(['--url', a.url, '--scenarios', f, '--allow-side-effects', '--profile', 'agentoverse-1'], { report: false })).code, 3);
}));
