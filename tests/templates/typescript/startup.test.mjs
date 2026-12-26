// Guarantees 9 and 10: start-up checks and shutdown. And the agent file as it ships.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CARD, client, freePort, message, runtime, options, sleep, stateOf, textOf, tmpDir, until } from './support.mjs';

const KEY = 'test-key-0123456789';
/** Runs the compiled agent file as a user would. */
async function run(t, args, env = {}, file = 'dist/a2aAgent.js') {
  const { dir } = await runtime();
  const child = spawn(process.execPath, [path.join(dir, file), ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const p = { child, output: '', exit: new Promise((r) => child.once('exit', (code, signal) => r(code ?? signal))) };
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { p.output += d; });
  return p;
}
/** The same, until it listens. `how(port)` gives the arguments and the environment. */
async function running(t, how, file) {
  for (;;) {
    const port = await freePort();
    const p = await run(t, ...how(port), file);
    await until(() => /listening|not starting/.test(p.output));
    if (!/EADDRINUSE/.test(p.output)) return { ...p, get output() { return p.output; }, port }; // Else another test was faster.
  }
}

test('refuses an unsafe start with one line, without showing a value', options, async (t) => {
  const port = String(await freePort());
  const local = ['--host', '127.0.0.1', '--port', port];
  const open = ['--host', '0.0.0.0', '--port', port]; // Refused, so nothing ever listens there.
  const url = 'https://agent.example.com';
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'empty'), '# no key\n');
  const cases = [
    [open, { A2A_API_KEY: KEY }, /A2A_PUBLIC_URL/],
    [open, { A2A_API_KEY: KEY, A2A_PUBLIC_URL: 'http://agent.example.com' }, /https/],
    [open, { A2A_PUBLIC_URL: url }, /A2A_API_KEY/],
    [open, { A2A_PUBLIC_URL: url, A2A_ALLOW_ANONYMOUS: 'yes' }, /A2A_API_KEY/],
    [local, { NODE_ENV: 'production', A2A_API_KEY: KEY }, /A2A_PUBLIC_URL/],
    [local, { A2A_PRODUCTION: '1', A2A_PUBLIC_URL: url }, /A2A_API_KEY/],
    [local, { A2A_PRODUCTION: 'true', A2A_API_KEY: KEY }, /A2A_PUBLIC_URL/],
    [local, { A2A_PUBLIC_URL: 'nonsense' }, /A2A_PUBLIC_URL/],
    [local, { A2A_PUBLIC_URL: url }, /A2A_API_KEY/], // a tunnel or proxy in front
    [local, { A2A_PUBLIC_URL: `${url}/a2a`, A2A_API_KEY: KEY }, /must not end with/],
    [local, { A2A_API_KEYS: 'only-a-secret' }, /A2A_API_KEYS/],
    [local, { A2A_API_KEYS: 'a:same-secret,b:same-secret' }, /same key/],
    [local, { A2A_API_KEY: ' ' }, /no key/],
    [local, { A2A_API_KEYS_FILE: path.join(dir, 'empty') }, /no key/],
    [local, { A2A_API_KEYS_FILE: path.join(dir, 'missing') }, /cannot be read/],
    [local, { A2A_TASK_SECONDS: 'soon' }, /A2A_TASK_SECONDS/],
    [['--port', '99999'], {}, /port/],
  ];
  await Promise.all(cases.map(async ([args, env, reason]) => {
    const p = await run(t, args, env);
    assert.equal(await p.exit, 1, p.output);
    assert.match(p.output, reason);
    assert.equal(p.output.trim().split('\n').length, 1, p.output);
    assert.doesNotMatch(p.output, /secret|test-key/);
  }));
});

test('mounted in another server, whose address it cannot see, it wants a public URL', options, async () => {
  const { createA2A, SettingsError } = (await runtime()).module;
  const make = (env, options = {}) => createA2A({ card: CARD, handle: () => undefined }, { env, log: () => {}, ...options });
  assert.throws(() => make({}), SettingsError);
  assert.throws(() => make({ A2A_PUBLIC_URL: 'https://agent.example.com' }), /A2A_API_KEY/);
  assert.throws(() => make({ A2A_PUBLIC_URL: 'http://agent.example.com', A2A_API_KEY: KEY }), /https/);
  const pass = [make({ A2A_PUBLIC_URL: 'http://127.0.0.1:5000' }), make({ A2A_PUBLIC_URL: 'https://agent.example.com', A2A_API_KEY: KEY }), make({ A2A_PUBLIC_URL: 'https://agent.example.com', A2A_ALLOW_ANONYMOUS: '1' }, { host: '0.0.0.0', port: 80 })];
  assert.equal(pass[1].card.supportedInterfaces[0].url, 'https://agent.example.com/a2a');
  await Promise.all(pass.map((p) => p.close()));
  assert.throws(() => createA2A({ card: { ...CARD, skills: [] }, handle: () => undefined }, { env: {}, host: '127.0.0.1', port: 1 }), /skill/);
});

test('the agent file as it ships: address from the environment, keys from a file, greeting, question', options, async (t) => {
  const file = path.join(tmpDir(), 'keys');
  fs.writeFileSync(file, `# callers\nada:${KEY}\n\nben:other-${KEY}\n`);
  const p = await running(t, (port) => [[], { HOST: '127.0.0.1', PORT: String(port), A2A_API_KEYS_FILE: file }]);
  const { port } = p;
  assert.match(p.output, /ada, ben/);
  assert.match(p.output, /one process/);
  assert.doesNotMatch(p.output, /test-key/);
  const c = client(`http://127.0.0.1:${port}/a2a`, KEY);
  const asked = await c.send('greet');
  assert.equal(stateOf(asked), 'INPUT_REQUIRED');
  assert.equal(textOf(await c.send('Ada', { taskId: asked.id, contextId: asked.contextId })), 'Hello, Ada!');
  assert.equal(textOf(await c.send('who', { contextId: asked.contextId })), 'Greeted so far: Ada');
  assert.equal(textOf(await c.send('who')), 'Nobody yet.');
  assert.equal(stateOf(await c.send('Hello. Please reply.')), 'COMPLETED');

  const second = await run(t, ['--port', String(port)]);
  assert.equal(await second.exit, 1);
  assert.match(second.output, /cannot listen/);
  p.child.kill('SIGTERM');
  assert.equal(await p.exit, 0);
});

test('SIGTERM closes sessions, values and what belongs to the server, also when a close() hangs or fails', options, async (t) => {
  const { dir } = await runtime();
  fs.writeFileSync(path.join(dir, 'dist/sessions.js'), `
    import { appendFileSync } from 'node:fs';
    import { ask, done, startCommand, serveIfMain } from './a2aRuntime.js';
    const note = (what) => appendFileSync(process.env.NOTES, what + '\\n');
    async function open(name) {
      const program = await startCommand([process.execPath, '-e', 'setInterval(() => {}, 1000)']);
      note('pid ' + program.pid);
      return { async close() {
        note('closing ' + name);
        if (name === 'hangs') await new Promise(() => {});
        if (name === 'fails') throw new Error('no');
        await program.close();
        note('closed ' + name);
      } };
    }
    async function handle(turn) {
      turn.conversation.data.value = { close: () => note('closed value') };
      const session = await turn.session(() => open(turn.text));
      if (turn.text === 'works') await new Promise((_, no) => turn.signal.addEventListener('abort', () => no(turn.signal.reason)));
      return turn.text === 'asks' ? ask('?', session) : done('x');
    }
    serveIfMain({ card: ${JSON.stringify(CARD)}, handle }, 'sessions', { onClose: () => note('closed all') });`);
  await Promise.all([['rests', 'asks', 'works'], ['hangs', 'fails', 'rests']].map(async (names) => {
    const file = path.join(tmpDir(), 'notes');
    const p = await running(t, (port) => [[`--port=${port}`], { NOTES: file }], 'dist/sessions.js');
    const c = client(`http://127.0.0.1:${p.port}/a2a`);
    for (const name of names) await c.send(name, { now: name === 'works' });
    const notes = () => fs.readFileSync(file, 'utf8').trim().split('\n');
    await until(() => notes().filter((l) => l.startsWith('pid')).length === names.length);
    p.child.kill('SIGTERM');
    assert.equal(await p.exit, 0, p.output);
    const lines = notes();
    const count = (l) => lines.filter((x) => x === l).length;
    for (const name of names) assert.deepEqual([count(`closing ${name}`), count(`closed ${name}`)], [1, ['hangs', 'fails'].includes(name) ? 0 : 1], lines.join());
    assert.equal(count('closed value'), names.length);
    assert.equal(lines.at(-1), 'closed all');
    for (const line of lines) if (line.startsWith('pid ')) assert.throws(() => process.kill(Number(line.slice(4)), 0));
  }));
});

test('onStart runs before the first message; when it fails, the server does not start', options, async (t) => {
  const { dir } = await runtime();
  fs.writeFileSync(path.join(dir, 'dist/hooks.js'), `
    import { done, serveIfMain } from './a2aRuntime.js';
    let db;
    async function onStart() {
      await new Promise((r) => setTimeout(r, 200));
      if (process.env.BROKEN) throw new Error('no database');
      db = 'open';
    }
    serveIfMain({ card: ${JSON.stringify(CARD)}, handle: () => done(db) }, 'hooks', { onStart, onClose: () => console.error('closed', db) });`);
  const p = await running(t, (port) => [[`--port=${port}`], {}], 'dist/hooks.js');
  assert.equal(textOf(await client(`http://127.0.0.1:${p.port}/a2a`).send('x')), 'open');
  p.child.kill('SIGTERM');
  assert.equal(await p.exit, 0);
  assert.match(p.output, /closed open/);
  const broken = await run(t, ['--port', String(await freePort())], { BROKEN: '1' }, 'dist/hooks.js');
  assert.equal(await broken.exit, 1);
  assert.match(broken.output, /not starting: onStart failed: Error: no database/);
  assert.doesNotMatch(broken.output, /listening/);
});

test('the keys leave the environment, and nothing starts without them by mistake', options, async (t) => {
  const { createA2A } = (await runtime()).module;
  const agent = { card: CARD, handle: (turn) => turn };
  const make = (env) => { const a = createA2A(agent, { host: '127.0.0.1', port: 9, log: () => {}, ...(env ? { env } : {}) }); t.after(() => a.close()); return a; };
  t.after(() => { delete process.env.A2A_KEYS_READ; });
  Object.assign(process.env, { A2A_API_KEYS: `ada:${KEY}`, A2A_API_KEY: 'other' });
  make({ A2A_API_KEY: 'mine' });
  assert.equal(process.env.A2A_API_KEY, 'other'); // Not read, so it stays.
  assert.match(make().summary, /ada, default/);
  assert.equal(Object.keys(process.env).filter((k) => k.startsWith('A2A_API_KEY')).length, 0);
  assert.doesNotMatch(JSON.stringify(process.env), new RegExp(KEY));
  assert.match(make().summary, /ada, default/); // A second agent in the same process.
  const child = await run(t, ['--port', '9'], { A2A_KEYS_READ: '1' });
  assert.equal(await child.exit, 1);
  assert.match(child.output, /has read the A2A keys and removed them/);
});

// SIGHUP comes when the terminal is closed.
for (const signal of ['SIGTERM', 'SIGHUP']) test(`${signal}: waiting callers get an answer, commands end, the process ends; a stray rejection does not end it`, options, async (t) => {
  const { dir } = await runtime();
  const pidFile = path.join(tmpDir(), 'pid');
  fs.writeFileSync(path.join(dir, 'dist/slow.js'), `
    import { done, runCommand, serveIfMain } from './a2aRuntime.js';
    async function handle(turn) {
      if (turn.text === 'stray') { Promise.reject(new Error('stray')); return done('ok'); }
      await runCommand([process.execPath, '-e', "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", ${JSON.stringify(pidFile)}]);
      return done('x');
    }
    serveIfMain({ card: ${JSON.stringify(CARD)}, handle }, 'slow');`);
  const p = await running(t, (port) => [[`--port=${port}`], {}], 'dist/slow.js');
  const c = client(`http://127.0.0.1:${p.port}/a2a`);
  await c.send('stray');
  await sleep(30);
  const waiting = c.rpc('SendMessage', { message: message('slow') });
  const pid = Number(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')));
  p.child.kill(signal);
  const { task } = (await waiting).result;
  assert.deepEqual([stateOf(task), textOf(task)], ['CANCELED', 'The agent is shutting down.']);
  assert.equal(await p.exit, 0);
  assert.throws(() => process.kill(pid, 0));
  assert.match(p.output, /stray/);
});
