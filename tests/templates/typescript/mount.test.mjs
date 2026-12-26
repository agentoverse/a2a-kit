import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { CARD, client, compile, freePort, listen, load, runtime, options, stateOf, textOf } from './support.mjs';

const KEY = 'test-key-0123456789';
const handle = (turn) => ({ kind: 'done', text: `echo ${turn.text}`, files: [], data: undefined });

/** The A2A side works, and the routes of the host application still do. */
async function check(base) {
  const card = await (await fetch(`${base}/.well-known/agent-card.json`)).json();
  assert.equal(card.supportedInterfaces[0].url, `${base}/a2a`);
  const c = client(card.supportedInterfaces[0].url, KEY);
  const task = await c.send('hi');
  assert.equal(stateOf(task), 'COMPLETED');
  assert.equal(textOf(task), 'echo hi');
  assert.equal((await client(`${base}/a2a`).post({})).status, 401);
  const broken = await c.post('{broken');
  assert.equal(broken.json.error.code, -32700);
  const big = await c.post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { x: 'x'.repeat(3e6) } }));
  assert.equal(big.status, 413);
  const { events } = await c.stream('SendStreamingMessage', { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }] } });
  assert.ok(events[0].task);
  assert.equal(events.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(await (await fetch(`${base}/own`)).text(), 'own route');
  assert.equal((await fetch(`${base}/nothing`)).status, 404);
}

async function make(port, module) {
  // No host: a mounted agent cannot see the server's address, so the public URL is needed.
  const { createA2A } = module ?? (await runtime()).module;
  return createA2A({ card: CARD, handle }, { env: { A2A_API_KEY: KEY, A2A_PUBLIC_URL: `http://127.0.0.1:${port}` }, log: () => {} });
}

for (const name of ['express4', 'express']) {
  test(`mounts in ${name}`, options, async (t) => {
    const app = load(name)();
    const server = http.createServer(app);
    const port = await listen(server);
    t.after(() => { server.closeAllConnections(); server.close(); });
    const a2a = await make(port);
    app.use(a2a.handler);
    app.use(load(name).json());
    app.get('/own', (_req, res) => res.send('own route'));
    await check(`http://127.0.0.1:${port}`);
    await a2a.close();
  });

  test(`${name}: also works behind a body parser`, options, async (t) => {
    const app = load(name)();
    const server = http.createServer(app);
    const port = await listen(server);
    t.after(() => { server.closeAllConnections(); server.close(); });
    const a2a = await make(port);
    app.use(load(name).json(), a2a.handler);
    assert.equal(textOf(await client(`http://127.0.0.1:${port}/a2a`, KEY).send('hi')), 'echo hi');
    await a2a.close();
  });
}

test('mounts in Fastify', options, async (t) => {
  const port = await freePort();
  const a2a = await make(port);
  const app = load('fastify')();
  app.get('/own', async () => 'own route');
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, _body, next) => next(null));
    const serve = (req, reply) => { reply.hijack(); a2a.handler(req.raw, reply.raw); };
    scope.get('/.well-known/agent-card.json', serve);
    scope.all('/a2a', serve);
  });
  await app.listen({ port, host: '127.0.0.1' });
  t.after(() => app.close());
  await check(`http://127.0.0.1:${port}`);
  await a2a.close();
});

test('mounts in Hono', options, async (t) => {
  const port = await freePort();
  const a2a = await make(port);
  const { Hono } = load('hono');
  const { serve } = load('@hono/node-server');
  const { RESPONSE_ALREADY_SENT } = load('@hono/node-server/utils/response');
  const app = new Hono();
  const pass = (c) => { a2a.handler(c.env.incoming, c.env.outgoing); return RESPONSE_ALREADY_SENT; };
  app.get('/own', (c) => c.text('own route'));
  app.get('/.well-known/agent-card.json', pass);
  app.all('/a2a', pass);
  const server = await new Promise((r) => { const s = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await check(`http://127.0.0.1:${port}`);
  await a2a.close();
});

test('runs as CommonJS, loaded with require()', options, async (t) => {
  for (const module of ['node16', 'commonjs']) {
    const r = compile({ type: 'commonjs', options: module === 'node16' ? { module } : { module, moduleResolution: 'node10', ignoreDeprecations: '6.0' } });
    assert.equal(r.code, 0, r.output);
    const server = http.createServer((req, res) => (req.url === '/own' ? res.end('own route') : a2a.handler(req, res)));
    const port = await listen(server);
    t.after(() => { server.closeAllConnections(); server.close(); });
    const a2a = await make(port, createRequire(path.join(r.dir, 'x.js'))('./dist/a2aRuntime.js'));
    await check(`http://127.0.0.1:${port}`);
    await a2a.close();
  }
});
