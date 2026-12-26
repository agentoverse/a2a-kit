#!/usr/bin/env node
// Small helpers for local runs, the same on macOS, Linux and Windows. Node 20+, no packages, no network
// except to the address given to `wait`. It never prints a key.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const HELP = `node local.mjs port                 print a free port on 127.0.0.1
node local.mjs keys <folder>         write throwaway test keys for two callers into <folder>:
                                     keys.txt (for A2A_API_KEYS_FILE), caller-a.txt and caller-b.txt
                                     (for the tester's --header-file and --other-header-file)
node local.mjs wait <url> [seconds]  wait until <url> answers with HTTP 200 (default 60 s)`;

export const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

export function writeKeys(folder) {
  // The repo may be a stranger's: never write through a link, and never replace a file that is not ours.
  const kind = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
  const parent = path.dirname(path.resolve(folder));
  if ([folder, parent].some((p) => kind(p) && !kind(p).isDirectory())) throw new Error(`${folder}: it or its parent is a link or a file. Choose a real folder.`);
  const ignore = path.join(folder, '.gitignore');
  if (kind(ignore) && !(kind(ignore).isFile() && fs.readFileSync(ignore, 'utf8') === '*\n')) throw new Error(`${folder} has a .gitignore of its own. Choose a new folder, such as a2a-kit/.run.`);
  fs.mkdirSync(folder, { recursive: true });
  // The folder ignores itself, so a key can not be committed by accident.
  if (!kind(ignore)) fs.writeFileSync(ignore, '*\n', { flag: 'wx' });
  const keys = { a: randomBytes(24).toString('hex'), b: randomBytes(24).toString('hex') };
  const write = (name, text) => {
    const file = path.join(folder, name);
    fs.rmSync(file, { force: true }); // A new file, so that the mode below applies.
    fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
    return file;
  };
  return [write('keys.txt', `caller-a:${keys.a}\ncaller-b:${keys.b}\n`), write('caller-a.txt', `Bearer ${keys.a}\n`), write('caller-b.txt', `Bearer ${keys.b}\n`)];
}

export async function waitFor(url, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  let last = 'no answer';
  while (Date.now() < end) {
    try {
      const reply = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: 'manual' });
      await reply.body?.cancel();
      if (reply.status === 200) return;
      last = `HTTP ${reply.status}`;
    } catch (error) { last = error.cause?.code ?? error.name; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${url} did not answer with HTTP 200 within ${seconds} s (last: ${last}). Read the server's log.`);
}

export async function main([command, first, second], print = console.log) {
  if (command === 'port' && !first) print(String(await freePort()));
  else if (command === 'keys' && first) print(`Wrote ${writeKeys(first).join(', ')}. Test keys only; do not use them for a deployed agent.`);
  else if (command === 'wait' && first && (second === undefined || Number(second) > 0)) { await waitFor(first, second && Number(second)); print('ready'); }
  else { print(HELP); return command === 'help' || command === '--help' ? 0 : 3; }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(error.message); process.exitCode = 1; });
}
