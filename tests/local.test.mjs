import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { freePort, main, waitFor } from '../skills/add-a2a/scripts/local.mjs';

test('keys: two callers, files only for the owner, ignored by git, never printed, new every time', async (t) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kit-local-')), 'run');
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true }));
  const out = [];
  assert.equal(await main(['keys', dir], (s) => out.push(s)), 0);
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  const [a, b] = read('keys.txt').trim().split('\n').map((line) => line.split(':')[1]);
  assert.match(a, /^[0-9a-f]{48}$/);
  assert.notEqual(a, b);
  assert.equal(read('caller-a.txt'), `Bearer ${a}\n`);
  assert.equal(read('caller-b.txt'), `Bearer ${b}\n`);
  assert.equal(read('.gitignore'), '*\n');
  assert.ok(!out.join().includes(a) && !out.join().includes(b));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'keys.txt')).mode & 0o077, 0);
  await main(['keys', dir], () => {});
  assert.ok(!read('keys.txt').includes(a));
});

test('keys: files and links that are not ours stay as they are', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-local-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\n');
  await assert.rejects(main(['keys', root], () => {}), /gitignore of its own/);
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), 'node_modules\n');
  fs.mkdirSync(path.join(root, 'run'));
  fs.writeFileSync(path.join(root, 'victim'), 'keep');
  fs.symlinkSync(path.join(root, 'victim'), path.join(root, 'run', '.gitignore'));
  await assert.rejects(main(['keys', path.join(root, 'run')], () => {}), /gitignore of its own/);
  fs.symlinkSync(path.join(root, 'run'), path.join(root, 'link'));
  await assert.rejects(main(['keys', path.join(root, 'link')], () => {}), /link or a file/);
  assert.equal(fs.readFileSync(path.join(root, 'victim'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(root, 'run', 'keys.txt')), false);
});

test('port and wait', async (t) => {
  const port = await freePort();
  await assert.rejects(waitFor(`http://127.0.0.1:${port}/`, 0.3), /did not answer/);
  let ready = false;
  const server = http.createServer((q, r) => { r.statusCode = ready ? 200 : 503; r.end(); }).listen(port, '127.0.0.1');
  t.after(() => server.close());
  setTimeout(() => { ready = true; }, 300);
  await waitFor(`http://127.0.0.1:${port}/`, 5);
});

test('bad usage prints the help and gives exit code 3', async () => {
  for (const args of [[], ['nope'], ['keys'], ['wait', 'http://127.0.0.1:1/', 'x']]) assert.equal(await main(args, () => {}), 3);
});
