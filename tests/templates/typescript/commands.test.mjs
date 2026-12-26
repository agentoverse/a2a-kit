// Guarantees 11 and 12: commands and paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runtime, options, start, stateOf, textOf, tmpDir, until } from './support.mjs';

const NODE = process.execPath;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** A program that starts a child of its own. Both ignore SIGTERM. It writes both pids to a file. */
const TREE = `
  const { spawn } = require('node:child_process');
  process.on('SIGTERM', () => {});
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'inherit' });
  require('node:fs').writeFileSync(process.argv[1], process.pid + ' ' + child.pid);
  setInterval(() => {}, 1000);`;
const pidsIn = async (file) => {
  const read = () => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split(' ').map(Number);
  await until(() => read().length === 2);
  return read();
};

test('runCommand: result, input, no shell, folder', options, async () => {
  const { runCommand } = (await runtime()).module;
  const dir = tmpDir();
  const r = await runCommand([NODE, '-e', 'process.stdin.on("data", (d) => process.stdout.write(d + process.argv[1] + process.cwd())); process.stderr.write("err"); process.exitCode = 3', '--', '$(id);`id`'], { input: 'in|', cwd: dir });
  assert.deepEqual(r, { code: 3, stdout: `in|$(id);\`id\`${dir}`, stderr: 'err', truncated: false, stderrTruncated: false });
  await assert.rejects(runCommand(['no-such-program-here']), { code: 'ENOENT' });
  await assert.rejects(runCommand([]));
  assert.equal((await runCommand([NODE, '-e', ''], { input: 'x'.repeat(5e6) })).code, 0); // It never reads its input.
});

test('runCommand: only a few variables, and never the keys', options, async (t) => {
  const { runCommand } = (await runtime()).module;
  const mine = { A2A_API_KEY: 'k1-secret', A2A_API_KEYS: 'a:k2-secret', SOME_TOKEN: 'secret' };
  Object.assign(process.env, mine);
  t.after(() => { for (const k of Object.keys(mine)) delete process.env[k]; });
  const show = async (env) => JSON.parse((await runCommand([NODE, '-p', 'JSON.stringify(process.env)'], { env })).stdout);
  const plain = await show();
  assert.equal(plain.PATH, process.env.PATH);
  assert.doesNotMatch(JSON.stringify(plain), /secret/);
  const all = await show({ ...process.env });
  assert.equal(all.SOME_TOKEN, 'secret');
  assert.doesNotMatch(JSON.stringify(all), /k1-secret|k2-secret/);
});

test('runCommand: the output is limited', options, async () => {
  const { runCommand } = (await runtime()).module;
  const r = await runCommand([NODE, '-e', 'process.stdout.write("x".repeat(3e6))'], { maxOutputBytes: 1000 });
  assert.deepEqual([r.code, r.stdout.length, r.truncated, r.stderrTruncated], [0, 1000, true, false]);
});

test('runCommand: a long log does not cut the answer, and its end is kept', options, async () => {
  const { runCommand } = (await runtime()).module;
  const r = await runCommand([NODE, '-e', 'process.stderr.write("debug\\n".repeat(5e5) + "REAL CAUSE"); process.stdout.write("the answer")']);
  assert.deepEqual([r.stdout, r.truncated, r.stderrTruncated], ['the answer', false, true]);
  assert.deepEqual([r.stderr.length, r.stderr.slice(-10)], [1024 * 1024, 'REAL CAUSE']);
  for (const [maxOutputBytes, stderr, stderrTruncated] of [[3, 'abc', false], [2, 'bc', true], [0, '', true]]) {
    assert.deepEqual(await runCommand([NODE, '-e', 'process.stderr.write("abc")'], { maxOutputBytes }), { code: 0, stdout: '', stderr, truncated: false, stderrTruncated });
  }
});

test('a program without standard input gets no pipe', options, async () => {
  const { runCommand, startCommand } = (await runtime()).module;
  const show = [NODE, '-e', 'const fs = require("node:fs"); console.log(fs.fstatSync(0).isCharacterDevice(), JSON.stringify(fs.readFileSync(0, "utf8")))'];
  const program = await startCommand(show, { stdin: false });
  assert.equal(await program.readLine(), 'true ""');
  await program.close();
  assert.equal((await runCommand(show)).stdout, 'true ""\n');
  assert.equal((await runCommand(show, { input: 'x' })).stdout, 'false "x"\n');
});

test('runCommand: the time limit stops the whole tree', options, async () => {
  const { runCommand } = (await runtime()).module;
  const file = path.join(tmpDir(), 'pids');
  for (const timeoutSeconds of [1, 5, 60]) { // On a busy computer the program may not even start in a second.
    await assert.rejects(runCommand([NODE, '-e', TREE, file], { timeoutSeconds }), new RegExp(`longer than ${timeoutSeconds} seconds`));
    if (fs.existsSync(file)) break;
  }
  const pids = await pidsIn(file);
  await until(() => !pids.some(alive));
});

test('a child in a session of its own is stopped too: on a time limit, on close, and at the end of the process', options, async () => {
  const { dir, module: { runCommand, startCommand } } = await runtime();
  const work = tmpDir();
  const OWN = TREE.replace("stdio: 'inherit'", "stdio: 'ignore', detached: true"); // As the shell tool of many agents does.
  assert.notEqual(OWN, TREE);
  // A shell without exec: its next command must not run.
  const script = (late) => `${OWN} spawn('sh', ['-c', 'sleep 2; echo x > ${late}'], { stdio: 'ignore', detached: true });`;
  const late = ['limit', 'close', 'exit'].map((n) => path.join(work, `late-${n}`));
  const file = (n) => path.join(work, `pids-${n}`);

  const own = new AbortController();
  const limited = assert.rejects(runCommand([NODE, '-e', script(late[0]), file(0)], { signal: own.signal }));
  const program = await startCommand([NODE, '-e', script(late[1]), file(1)]);
  // A server that ends without a shutdown, as after a crash.
  const crash = `import { existsSync } from 'node:fs'; import { startCommand } from ${JSON.stringify(pathToFileURL(path.join(dir, 'dist/a2aRuntime.js')).href)};
    await startCommand([process.execPath, '-e', ${JSON.stringify(script(late[2]))}, ${JSON.stringify(file(2))}]);
    while (!existsSync(${JSON.stringify(file(2))})) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200)); process.exit(1);`;
  const crashed = runCommand([NODE, '--input-type=module', '-e', crash]);
  const pids = (await Promise.all([0, 1, 2].map((n) => pidsIn(file(n))))).flat();
  own.abort(new Error('enough'));
  await Promise.all([limited, program.close(), crashed]);
  await until(() => !pids.some(alive));
  await new Promise((r) => setTimeout(r, 2_200));
  assert.deepEqual(late.filter((f) => fs.existsSync(f)), []);
});

test('runCommand: what a program leaves behind is stopped and does not block the result', options, async () => {
  const { runCommand } = (await runtime()).module;
  const script = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' }); c.unref(); console.log(c.pid)";
  const r = await runCommand([NODE, '-e', script]);
  assert.equal(r.code, 0);
  await until(() => !alive(Number(r.stdout)));
});

test('cancel and shutdown stop the command of a turn without passing the signal on', options, async (t) => {
  const dir = tmpDir();
  const own = { signal: AbortSignal.timeout(60_000) }; // A signal of its own does not switch the cancel off.
  const a = await start(t, async (turn, { done, runCommand }) => done((await runCommand([NODE, '-e', TREE, path.join(dir, turn.text)], own)).stdout));
  const one = await a.send('one', { now: true });
  const two = await a.send('two', { now: true });
  const [p1, p2] = [await pidsIn(path.join(dir, 'one')), await pidsIn(path.join(dir, 'two'))];
  assert.equal(stateOf((await a.rpc('CancelTask', { id: one.id })).result), 'CANCELED');
  await until(() => !p1.some(alive));
  assert.deepEqual(p2.map(alive), [true, true]);
  await a.a2a.close();
  await until(() => !p2.some(alive));
  const ended = await a.get(two.id);
  assert.deepEqual([stateOf(ended), textOf(ended)], ['CANCELED', 'The agent is shutting down.']);
  await assert.rejects(a.send('three'), { code: -32603 });
});

test('safeArg refuses what a program would read as an option', options, async () => {
  const { safeArg } = (await runtime()).module;
  assert.equal(safeArg('a-b'), 'a-b');
  for (const bad of ['-x', '--output=/etc/x', 'a\0b']) assert.throws(() => safeArg(bad));
});

test('safePath stays inside the folder, also through links', options, async () => {
  const { safePath } = (await runtime()).module;
  const top = tmpDir();
  const root = path.join(top, 'root');
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(top, 'root-other'));
  fs.writeFileSync(path.join(root, 'sub/file'), 'x');
  fs.writeFileSync(path.join(top, 'secret'), 'x');
  fs.symlinkSync(top, path.join(root, 'up'));
  fs.symlinkSync(path.join(top, 'secret'), path.join(root, 'link'));
  fs.symlinkSync(path.join(top, 'not-there'), path.join(root, 'dangling'));
  fs.symlinkSync(path.join(root, 'sub'), path.join(root, 'inner'));
  fs.symlinkSync('loop', path.join(root, 'loop'));
  assert.equal(safePath(root, 'sub/file'), path.join(root, 'sub/file'));
  assert.equal(safePath(root, 'inner/file'), path.join(root, 'sub/file'));
  assert.equal(safePath(root, 'sub/../new/deep.txt'), path.join(root, 'new/deep.txt'));
  assert.equal(safePath(root, '..name'), path.join(root, '..name'));
  for (const itself of ['.', './', 'sub/..', root]) assert.equal(safePath(root, itself), root); // A tool that lists files asks for it.
  for (const bad of ['..', '../secret', '../root-other/x', '/etc/passwd', path.join(top, 'secret'), 'up/secret', 'up/new', 'link', 'dangling', 'dangling/x', 'loop', 'sub/file/../../../secret', '', 'a\0b']) {
    assert.throws(() => safePath(root, bad), /outside the allowed folder/, bad);
  }
});
