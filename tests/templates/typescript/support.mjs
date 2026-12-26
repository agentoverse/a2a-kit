// Shared by the template tests: finds the packages, compiles the template, starts agents, sends requests.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TEMPLATE = path.resolve(HERE, '../../../skills/add-a2a/templates/typescript');
export const DEPS = path.resolve(process.env.A2A_TEMPLATE_DEPS || HERE);
const MODULES = path.join(DEPS, 'node_modules');

/** false, or the reason why the tests cannot run. */
const skip = ['@a2a-js/sdk', 'typescript', 'express', 'express4', 'fastify', 'hono', 'types-node20', 'typescript4'].every((p) => fs.existsSync(path.join(MODULES, p, 'package.json')))
  ? false : 'the packages are not installed. Run: npm ci --ignore-scripts --prefix tests/templates/typescript';
/** For every test. Nothing takes that long, also on a busy computer: a test that hangs fails, and does not hold up the run. */
export const options = { skip, timeout: 180_000 };
after(() => setTimeout(() => process.exit(), 5_000).unref()); // Something that a failed test left open does not keep the file running.

/** Polls. Tests wait for what must happen, never for a time in which it should have happened. */
export async function until(condition, ms = 60_000) {
  for (const end = performance.now() + ms; ; await sleep(5)) {
    const value = await condition();
    if (value) return value;
    if (performance.now() > end) throw new Error(`this did not come true: ${condition}`);
  }
}
/** Work that goes on until the test opens the gate, or until the signal comes. */
export function gate() {
  let open;
  const opened = new Promise((r) => { open = r; });
  return { open, hold: (signal) => Promise.race([opened, new Promise((_, no) => { if (signal?.aborted) no(signal.reason); signal?.addEventListener('abort', () => no(signal.reason), { once: true }); })]) };
}

const cleanups = [];
process.on('exit', () => { for (const dir of cleanups) fs.rmSync(dir, { recursive: true, force: true }); });
export function tmpDir() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.A2A_KIT_TEST_TMP || os.tmpdir(), 'a2a-ts-')));
  cleanups.push(dir);
  return dir;
}

const STRICT = {
  strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, noImplicitOverride: true, noPropertyAccessFromIndexSignature: true,
  noUnusedLocals: true, noUnusedParameters: true, noImplicitReturns: true, isolatedModules: true, skipLibCheck: true, target: 'es2022',
};

/** Compiles the template as a user's project would. `types` replaces @types/node. Returns the exit code, the output and the folder. */
export function compile({ type = 'module', compiler = 'typescript', files = {}, options = {}, types } = {}) {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'src'));
  for (const f of ['a2aRuntime.ts', 'a2aAgent.ts']) fs.copyFileSync(path.join(TEMPLATE, f), path.join(dir, 'src', f));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'src', name), text);
  if (types) {
    const links = { '@types/node': types, '@a2a-js/sdk': '@a2a-js/sdk', 'undici-types': 'undici-types' };
    for (const [name, target] of Object.entries(links)) {
      fs.mkdirSync(path.dirname(path.join(dir, 'node_modules', name)), { recursive: true });
      fs.symlinkSync(path.join(MODULES, target), path.join(dir, 'node_modules', name), 'junction');
    }
    options = { ...options, preserveSymlinks: true }; // Else the SDK would find the other @types/node.
  } else fs.symlinkSync(MODULES, path.join(dir, 'node_modules'), 'junction');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', private: true, type }));
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { ...STRICT, module: 'nodenext', types: ['node'], rootDir: 'src', outDir: 'dist', ...options }, include: ['src'],
  }));
  const r = spawnSync(process.execPath, [path.join(MODULES, compiler, 'bin/tsc'), '-p', dir], { encoding: 'utf8', cwd: dir });
  return { code: r.status, output: r.stdout + r.stderr, dir };
}

let built;
/** The compiled runtime as an ES module, and its folder. */
export function runtime() {
  built ??= (async () => {
    const r = compile();
    if (r.code !== 0) throw new Error(`the template does not compile:\n${r.output}`);
    return { dir: r.dir, module: await import(pathToFileURL(path.join(r.dir, 'dist/a2aRuntime.js'))) };
  })();
  return built;
}
/** Loads a package from where the test packages are. */
export const load = (name) => createRequire(path.join(DEPS, 'x.js'))(name);

const base = Number(process.env.A2A_TEST_PORT_BASE || 0);
let offset = process.pid; // Test files that run at the same time begin their search at different ports.
/** Listens on a free port of this computer. */
export async function listen(server, first = base, count = 70) {
  for (let i = 0; ; i++) {
    const port = base ? first + (offset++ % count) : 0; // Not the same one twice: fetch() may still hold a connection to it.
    try {
      await new Promise((ok, no) => { server.once('error', no); server.listen(port, '127.0.0.1', () => { server.removeListener('error', no); ok(); }); });
      return server.address().port;
    } catch (e) { if (i > count) throw e; }
  }
}
/** For a server that is started later. Not a port that listen() gives to another test in the meantime. */
export async function freePort() {
  const s = http.createServer();
  const port = await listen(s, base + 70, 30);
  await new Promise((r) => s.close(r));
  return port;
}

export const CARD = { name: 'Test', description: 'A test agent.', version: '1.0.0', skills: [{ id: 's', name: 'S', description: 'Does s.', tags: ['t'] }] };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const textOf = (task) => (task.status.message?.parts ?? []).map((p) => p.text).join('');
export const stateOf = (task) => task.status.state.replace('TASK_STATE_', '');
export const message = (content, extra = {}) => ({ messageId: randomUUID(), role: 'ROLE_USER', parts: Array.isArray(content) ? content : [{ text: content }], ...extra });

/** Requests for a running agent. */
export function client(url, key) {
  const post = async (body, headers = {}) => {
    const r = await fetch(url, {
      method: 'POST', body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch { /* the test will see it */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  const rpc = async (method, params, headers) => (await post({ jsonrpc: '2.0', id: 7, method, params }, headers)).json;
  const send = async (content, { now = false, metadata, ...extra } = {}) => {
    const answer = await rpc('SendMessage', { message: message(content, extra), ...(now ? { configuration: { returnImmediately: true } } : {}), ...(metadata ? { metadata } : {}) });
    if (answer.error) throw Object.assign(new Error(answer.error.message), answer.error);
    return answer.result.task;
  };
  const get = async (id) => (await rpc('GetTask', { id })).result;
  const until_ = (id, wanted) => until(async () => { const task = await get(id); return wanted.test(stateOf(task)) && task; });
  /** All events of a stream. onEvent may return false to hang up. */
  const stream = async (method, params, onEvent) => {
    const hangUp = new AbortController();
    const r = await fetch(url, {
      method: 'POST', signal: hangUp.signal, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    });
    if (!/event-stream/.test(r.headers.get('content-type'))) return { json: await r.json() };
    const events = [];
    let rest = '';
    try {
      for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
        const blocks = (rest + chunk).split('\n\n');
        rest = blocks.pop();
        for (const b of blocks.filter((x) => x.startsWith('data: '))) {
          const event = JSON.parse(b.slice(6)).result;
          events.push(event);
          if (onEvent?.(event) === false) hangUp.abort();
        }
      }
    } catch (e) { if (!hangUp.signal.aborted) throw e; }
    return { events };
  };
  return { post, rpc, send, get, until: until_, stream };
}

/** Starts an agent with the given handle(). `as(key)` gives a client with another key. */
export async function start(t, handle, { env = {}, card = {} } = {}) {
  const { module } = await runtime();
  const log = [];
  let a2a;
  const server = http.createServer((req, res) => a2a.handler(req, res));
  const port = await listen(server);
  a2a = module.createA2A({ card: { ...CARD, ...card }, handle: (turn) => handle(turn, module) }, { host: '127.0.0.1', port, env, log: (l) => log.push(l) });
  await a2a.ready;
  t.after(async () => { await a2a.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  const base = `http://127.0.0.1:${port}`;
  return { ...client(`${base}/a2a`), as: (key) => client(`${base}/a2a`, key), base, a2a, server, log, module };
}
