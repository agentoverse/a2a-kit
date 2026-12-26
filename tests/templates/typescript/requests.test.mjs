// Guarantees 1 to 4: the card, the keys, the version, clean errors and the body limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CARD, client, message, options, sleep, start, stateOf, textOf } from './support.mjs';

const KEYS = { A2A_API_KEYS: 'ada:key-of-ada-1234567, ben:key-of-ben-1234567' };
const LEAK = /node_modules|\bat .+:\d+|SyntaxError|Unexpected token|\/(Users|home|tmp|private)\//;
/** A list in a list in a list. */
const nested = (levels) => { let v = []; for (let i = 1; i < levels; i++) v = [v]; return v; };
const say = (turn, { done }) => done(`${turn.caller}: ${turn.text}`);

test('the card is public, in the 1.0 JSON form, and tells the truth', options, async (t) => {
  const open = await start(t, say, { env: { A2A_PUBLIC_URL: 'https://agent.example.com/base/', A2A_ALLOW_ANONYMOUS: '1' } });
  const card = await (await fetch(`${open.base}/.well-known/agent-card.json`)).json();
  assert.deepEqual(card.supportedInterfaces, [{ url: 'https://agent.example.com/base/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
  assert.equal(card.capabilities.streaming, true);
  assert.equal('securitySchemes' in card || 'securityRequirements' in card, false);
  assert.doesNotMatch(JSON.stringify(card), /\$case/);

  const closed = await start(t, say, { env: KEYS, card: { streaming: false } });
  const other = await (await fetch(`${closed.base}/.well-known/agent-card.json`)).json();
  assert.deepEqual(other.securitySchemes, { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } });
  assert.deepEqual(other.securityRequirements, [{ schemes: { bearer: { list: [] } } }]);
  assert.equal(other.capabilities.streaming, false);
  assert.equal((await closed.as('key-of-ada-1234567').rpc('SendStreamingMessage', { message: message('x') })).error.code, -32004);
});

test('whole numbers stay whole on the wire, in the card and in data', options, async (t) => {
  const data = { n: 900, deep: [{ x: [-3, 0, 2 ** 53, 1e18] }], real: [0.5, 1e-7, 1e300], text: '900.0', yes: true };
  const wire = JSON.stringify(data);
  assert.match(wire, /"n":900,"deep":\[\{"x":\[-3,0,9007199254740992,1000000000000000000\]/);
  const params = { stepBudgetSeconds: 900, ...data };
  const a = await start(t, (turn, { done }) => done('x', { data }), { card: { inputModes: ['application/json'], extensions: [{ uri: 'x', params }] } });
  assert.ok((await (await fetch(`${a.base}/.well-known/agent-card.json`)).text()).includes(`"params":${JSON.stringify(params)}`));
  const found = (r) => r.text.split(wire).length - 1;
  const post = (method, p) => a.post({ jsonrpc: '2.0', id: 7, method, params: p });
  const sent = await post('SendMessage', { message: message([{ data }]) });
  assert.equal(found(sent), 2, sent.text); // The message in the history, and the answer.
  assert.equal(found(await post('GetTask', { id: sent.json.result.task.id })), 2);
  assert.equal(found(await post('ListTasks', { includeArtifacts: true })), 2);
  assert.equal(found(await post('SendStreamingMessage', { message: message([{ data }]) })), 2);
});

test('keys: every method needs one, in both headers and any letter case', options, async (t) => {
  const a = await start(t, say, { env: KEYS });
  for (const method of ['SendMessage', 'SendStreamingMessage', 'GetTask', 'ListTasks', 'CancelTask', 'SubscribeToTask', 'NoSuchMethod']) {
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: 'Basic key-of-ada-1234567' }, { 'x-api-key': 'key-of-ada' }]) {
      const r = await a.post({ jsonrpc: '2.0', id: 1, method, params: { id: 'x' } }, headers);
      assert.equal(r.status, 401);
      assert.match(r.headers.get('www-authenticate'), /^Bearer/);
      assert.ok(r.json.error.message);
    }
  }
  for (const headers of [{ authorization: 'bearer key-of-ben-1234567' }, { authorization: 'BEARER key-of-ben-1234567' }, { 'x-api-key': 'key-of-ben-1234567' }]) {
    const r = await a.post({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: message('hi') } }, headers);
    assert.equal(textOf(r.json.result.task), 'ben: hi');
  }
  assert.doesNotMatch(a.log.join('\n'), /key-of/);
});

test('keys are checked before the body is read', options, async (t) => {
  const a = await start(t, say, { env: KEYS });
  // Sends the head and never the body. Only an agent that does not wait for the body can answer.
  const status = await new Promise((ok, no) => {
    const req = http.request(`${a.base}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': 1000 } }, (res) => { ok(res.statusCode); req.destroy(); });
    req.on('error', no);
    req.flushHeaders();
  });
  assert.equal(status, 401);
});

test('one caller cannot see, list, cancel or continue the task of another', options, async (t) => {
  const a = await start(t, async (turn, { ask, done }) => (turn.pending ? done('answered') : ask('what?')), { env: KEYS });
  const [ada, ben] = [a.as('key-of-ada-1234567'), a.as('key-of-ben-1234567')];
  const task = await ada.send('hi');
  assert.equal(stateOf(task), 'INPUT_REQUIRED');
  for (const [method, params] of [['GetTask', { id: task.id }], ['CancelTask', { id: task.id }], ['SubscribeToTask', { id: task.id }], ['SendMessage', { message: message('x', { taskId: task.id }) }]]) {
    assert.equal((await ben.rpc(method, params)).error.code, -32001, method);
  }
  assert.equal((await ben.rpc('ListTasks', {})).result.tasks.length, 0);
  assert.equal((await ada.rpc('ListTasks', {})).result.tasks.length, 1);
  assert.equal(stateOf(await ada.get(task.id)), 'INPUT_REQUIRED');
  assert.equal(textOf(await ada.send('y', { taskId: task.id })), 'answered');
});

test('only version 1.0, and the error has the id of the request', options, async (t) => {
  const a = await start(t, say);
  const body = { jsonrpc: '2.0', id: 'my-id', method: 'SendMessage', params: { message: message('hi') } };
  for (const v of ['0.3', '1.1', '99.0', '1', '1.0.0', '']) {
    const { json } = await a.post(body, { 'a2a-version': v });
    assert.equal(json.error.code, -32009, v);
    assert.equal(json.id, 'my-id');
  }
  const url = `${a.base}/a2a`;
  const bare = (u) => fetch(u, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }).then((r) => r.json());
  assert.equal((await bare(url)).error.code, -32009);
  assert.ok((await bare(`${url}?A2A-Version=1.0`)).result.task); // Section 3.6.1 allows the query too.
});

test('a card that takes files allows larger requests', options, async (t) => {
  const photo = { raw: Buffer.alloc(3_000_000).toString('base64'), mediaType: 'image/jpeg' };
  for (const [inputModes, env, code] of [[['text/plain', 'image/*'], {}, undefined], [['text/plain', 'image/*'], { A2A_MAX_BODY_BYTES: '2000' }, -32600], [['text/plain', 'application/json'], {}, -32600]]) {
    const a = await start(t, say, { card: { inputModes }, env });
    const { json } = await a.post({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { ...message('x'), parts: [{ text: 'x' }, photo] } } });
    assert.equal(json.error?.code, code, inputModes.join());
  }
});

test('the owner may accept callers without a version', options, async (t) => {
  const a = await start(t, say, { env: { A2A_ALLOW_NO_VERSION: '1' } });
  const code = async (method, version) => (await a.post({ jsonrpc: '2.0', id: 1, method, params: {} }, { 'a2a-version': version })).json.error?.code;
  assert.equal(await code('ListTasks', ''), undefined);
  assert.equal(await code('ListTasks', '0.3'), -32009);
  assert.equal(await code('message/send', ''), -32601);
});

test('broken and wrong requests get clean JSON-RPC errors', options, async (t) => {
  let calls = 0;
  const a = await start(t, (turn, { done }) => { calls++; return done('x'); }, { card: { inputModes: ['*/*'] } });
  const rpc = (params, method = 'SendMessage') => ({ jsonrpc: '2.0', id: 5, method, params });
  const m = (over) => rpc({ message: { ...message('x'), ...over } });
  const cases = [
    ['{broken', -32700, null], ['', -32700, null], ['[]', -32600, null], ['null', -32600, null], ['"text"', -32600, null],
    [{ id: 5, method: 'GetTask', params: {} }, -32600, 5], [{ jsonrpc: '2.0', id: {}, method: 'GetTask', params: { id: 'x' } }, -32600, null], [{ jsonrpc: '2.0', id: 5, method: 3 }, -32600, 5],
    [rpc({}, 'NoSuchMethod'), -32601, 5], [{ jsonrpc: '2.0', id: 5, method: 'toString' }, -32601, 5],
    [rpc(undefined), -32602, 5], [rpc([]), -32602, 5], [rpc({}), -32602, 5], [rpc({ message: 5 }), -32602, 5], [rpc({ message: null }), -32602, 5],
    [m({ messageId: undefined }), -32602, 5], [m({ messageId: 7 }), -32602, 5], [m({ messageId: 'x'.repeat(300) }), -32602, 5], [m({ role: 'ROLE_AGENT' }), -32602, 5],
    [m({ parts: undefined }), -32602, 5], [m({ parts: [] }), -32602, 5], [m({ parts: 'hello' }), -32602, 5], [m({ parts: [null] }), -32602, 5], [m({ parts: [{}] }), -32602, 5],
    [m({ parts: [{ text: '' }] }), -32602, 5], [m({ parts: [{ text: ' \n\t' }, { text: '' }] }), -32602, 5], [m({ parts: [{ text: 5 }] }), -32602, 5], [m({ parts: [{ raw: '***' }] }), -32602, 5], [m({ parts: [{ raw: 5 }] }), -32602, 5],
    [m({ parts: [{ text: 'a', url: 'b' }] }), -32602, 5], [m({ contextId: 5 }), -32602, 5],
    // The SDK would run out of stack after the handler was called, or copy 30000 parts at every event.
    [m({ parts: [{ data: nested(2200) }] }), -32602, 5], [m({ metadata: { a: nested(2200) } }), -32602, 5], [m({ parts: Array(30_000).fill({ text: 'a' }) }), -32602, 5],
    [rpc({ message: message('x'), tenant: 'other' }), -32602, 5],
    [m({ taskId: 'unknown' }), -32001, 5], [rpc({ id: 'unknown' }, 'GetTask'), -32001, 5], [rpc({}, 'GetTask'), -32602, 5], [rpc({ id: 'unknown' }, 'CancelTask'), -32001, 5],
    [rpc({ taskId: 'x', id: 'y' }, 'GetTaskPushNotificationConfig'), -32003, 5], [rpc({}, 'GetExtendedAgentCard'), -32004, 5],
  ];
  for (const [body, code, id] of cases) {
    const name = JSON.stringify(body)?.slice(0, 120);
    const lines = a.log.length;
    const r = await a.post(body);
    assert.equal(r.json?.error?.code, code, `${name}: ${r.text.slice(0, 200)}`);
    assert.equal(r.json.id, id, name);
    assert.doesNotMatch(r.text, LEAK, name);
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.equal(a.log.length, lines + 1, `${name}: one log line`);
    assert.doesNotMatch(a.log.at(-1), /\n/);
  }
  const type = await a.post('{}', { 'content-type': 'text/plain' });
  assert.equal(type.json.error.code, -32005);
  // What a web page can send to a local agent without asking: no type, and the version in the address.
  const page = await fetch(`${a.base}/a2a?A2A-Version=1.0`, { method: 'POST', body: new Blob([JSON.stringify(m({}))]) });
  assert.equal((await page.json()).error.code, -32005);
  assert.equal((await fetch(`${a.base}/a2a`)).status, 405);
  assert.equal((await fetch(`${a.base}/other`)).status, 404);
  assert.equal(calls, 0);
});

test('the body limit counts the bytes that arrive', options, async (t) => {
  const a = await start(t, say, { env: { A2A_MAX_BODY_BYTES: '2000' } });
  assert.equal(stateOf(await a.send('x'.repeat(1000))), 'COMPLETED');
  assert.equal((await a.post('x'.repeat(5000))).status, 413);
  // Chunked, so there is no Content-Length.
  const r = await fetch(`${a.base}/a2a`, {
    method: 'POST', duplex: 'half', headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
    body: new ReadableStream({ async start(c) { for (let i = 0; i < 30; i++) { c.enqueue(new Uint8Array(100_000).fill(120)); await sleep(1); } c.close(); } }),
  });
  assert.equal(r.status, 413);
  const answer = await r.json();
  assert.equal(answer.error.code, -32600);
  assert.equal(stateOf(await a.send('still alive')), 'COMPLETED');
});

test('files, data and links arrive decoded, and a link is never fetched', options, async (t) => {
  let hits = 0;
  const target = http.createServer((_q, r) => { hits++; r.end(); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  t.after(() => target.close());
  const link = `http://127.0.0.1:${target.address().port}/secret`;
  let seen;
  const a = await start(t, (turn, { done }) => {
    seen = turn;
    return done(undefined, { files: [{ name: 'out.txt', mediaType: 'text/plain', bytes: 'content' }], data: { at: new Date(0), n: 42 } });
  }, { card: { inputModes: ['*/*'] } });
  const task = await a.send([{ text: 'one' }, { raw: 'aGVsbG8=', filename: 'hello.txt', mediaType: 'text/plain' }, { data: { k: [1] } }, { url: link, filename: 'far.pdf' }, { text: 'two' }]);
  assert.equal(seen.text, `one\nfar.pdf: ${link}\ntwo`);
  assert.deepEqual(seen.parts.map((p) => p.type), ['file', 'data', 'url']);
  assert.equal(seen.parts[0].bytes.toString(), 'hello');
  assert.deepEqual(seen.parts[1].data, { k: [1] });
  assert.equal(seen.parts[2].url, link);
  assert.equal(hits, 0);
  assert.equal(stateOf(task), 'COMPLETED');
  assert.equal(textOf(task), 'Result: out.txt, data');
  assert.deepEqual(task.artifacts[0].parts, [{ raw: Buffer.from('content').toString('base64'), filename: 'out.txt', mediaType: 'text/plain' }]);
  assert.deepEqual(task.artifacts[1].parts[0].data, { at: '1970-01-01T00:00:00.000Z', n: 42 });
});

test('files and data that the card does not declare are refused before there is a task', options, async (t) => {
  let calls = 0;
  const count = (_turn, { done }) => { calls++; return done('x'); };
  const a = await start(t, count);
  const image = { raw: 'AAEC', mediaType: 'image/png', filename: 'a.png' };
  const link = { url: 'https://example.com/a.png', mediaType: 'image/png' };
  for (const part of [image, link, { data: { a: 1 } }, { raw: 'AAEC' }, { raw: 'YQ==', mediaType: 'text/plain' }]) {
    for (const parts of [[part], [{ text: 'describe it' }, part]]) {
      for (const method of ['SendMessage', 'SendStreamingMessage']) {
        const { error } = (await a.post({ jsonrpc: '2.0', id: 1, method, params: { message: message(parts) } })).json;
        assert.equal(error.code, -32005);
        assert.match(error.message, /takes text only/);
      }
    }
  }
  assert.equal((await a.rpc('ListTasks', {})).result.tasks.length, 0);
  // Images for the whole agent, and data in one skill.
  const b = await start(t, count, { card: { inputModes: ['text/plain', 'image/*'], skills: [{ ...CARD.skills[0], inputModes: ['Application/JSON; charset=utf-8'] }] } });
  for (const part of [image, { ...image, mediaType: 'IMAGE/PNG; x=1' }, link, { data: [1] }, { data: 1, mediaType: 'application/json' }]) {
    assert.equal(stateOf(await b.send([part])), 'COMPLETED');
  }
  for (const part of [{ raw: 'AAEC' }, { url: 'https://example.com/a.pdf', mediaType: 'application/pdf' }]) {
    await assert.rejects(b.send([{ text: 'read it' }, part]), { code: -32005, message: /application\/json, image\/\*/ });
  }
  assert.equal(calls, 5);
});

test('the host name of a web page does not reach a local agent that has no key', options, async (t) => {
  const status = (a, host, headers = {}) => new Promise((ok, no) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: message('x') } });
    const req = http.request(`${a.base}/a2a`, { method: 'POST', headers: { host, 'content-type': 'application/json', 'a2a-version': '1.0', ...headers } }, (res) => { res.resume(); ok(res.statusCode); });
    req.on('error', no);
    req.end(body);
  });
  const a = await start(t, say);
  assert.equal(await status(a, 'attacker.example:9000'), 403);
  for (const host of ['localhost:9000', 'LOCALHOST', '[::1]:9000', '127.0.0.1']) assert.equal(await status(a, host), 200, host);
  const b = await start(t, say, { env: { A2A_PUBLIC_URL: 'http://host.docker.internal:9000' } });
  assert.deepEqual([await status(b, 'host.docker.internal:9000'), await status(b, 'attacker.example')], [200, 403]);
  const c = await start(t, say, { env: KEYS }); // A page does not know the key.
  assert.equal(await status(c, 'agent.example.com', { 'x-api-key': 'key-of-ada-1234567' }), 200);
});

test('results: failed, rejected, nothing, and an exception whose text stays in the log', options, async (t) => {
  const a = await start(t, (turn, { done, failed, rejected }) => {
    if (turn.text === 'fail') return failed('No item 7.');
    if (turn.text === 'reject') return rejected('Not for you.');
    if (turn.text === 'empty') return done('  ');
    if (turn.text === 'nothing') return undefined;
    if (turn.text === 'deep') return done('x', { data: nested(2200) });
    if (turn.text === 'odd name') return done('x', { files: [{ name: () => 1, bytes: 'x' }] });
    throw new Error('secret ' + ['', 'home', 'me', 'file'].join('/'));
  });
  const want = { fail: ['FAILED', 'No item 7.'], reject: ['REJECTED', 'Not for you.'], empty: ['COMPLETED', 'The agent finished without any text.'], nothing: ['FAILED', 'The agent could not finish this request because of an internal error.'], boom: ['FAILED', 'The agent could not finish this request because of an internal error.'] };
  for (const [text, [state, answer]] of Object.entries(want)) {
    const task = await a.send(text);
    assert.deepEqual([stateOf(task), textOf(task)], [state, answer]);
    assert.doesNotMatch(JSON.stringify(task), /secret/);
  }
  // What the SDK cannot store must not leave the task open.
  assert.equal(stateOf(await a.send('deep')), 'FAILED');
  assert.equal(stateOf(await a.send('odd name')), 'COMPLETED');
  assert.match(a.log.join('\n'), /secret \/home\/me\/file/);
});
