import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { compile, DEPS, freePort, options, TEMPLATE, tmpDir, until } from './support.mjs';

// Every project gets the strictest usual settings, so that the template compiles in a strict project too.
const PROJECTS = {
  'ES modules, module nodenext': { options: { verbatimModuleSyntax: true, erasableSyntaxOnly: true } },
  'ES modules, module esnext with a bundler': { options: { module: 'esnext', moduleResolution: 'bundler' } },
  'CommonJS, module node16': { type: 'commonjs', options: { module: 'node16' } },
  'CommonJS, module commonjs with the old resolution': { type: 'commonjs', options: { module: 'commonjs', moduleResolution: 'node10', ignoreDeprecations: '6.0' } },
  'ES modules, TypeScript 7': { compiler: 'typescript7' },
  'CommonJS, TypeScript 7': { compiler: 'typescript7', type: 'commonjs', options: { module: 'node16' } },
  'TypeScript 4.9 with @types/node 20.0': { compiler: 'typescript4', types: 'types-node20' },
  'CommonJS, TypeScript 4.9 with @types/node 22.13': { compiler: 'typescript4', type: 'commonjs', options: { module: 'node16' }, types: 'types-node22' },
  'TypeScript 6 with @types/node 20.0': { types: 'types-node20' },
  'TypeScript 6 with @types/node 22.13': { types: 'types-node22' },
  'TypeScript 7 with @types/node 20.0': { compiler: 'typescript7', types: 'types-node20' },
};
for (const [name, project] of Object.entries(PROJECTS)) {
  test(`compiles: ${name}`, options, () => {
    const r = compile(project);
    assert.equal(r.code, 0, r.output);
  });
}

/** A new project, as in the README of the template: npm init, the two files, tsc --init. */
function fresh(compiler) {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "x", "version": "1.0.0", "type": "module" }');
  fs.symlinkSync(path.join(DEPS, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  for (const f of ['a2aRuntime.ts', 'a2aAgent.ts']) fs.copyFileSync(path.join(TEMPLATE, f), path.join(dir, f));
  const tsc = (...args) => {
    const r = spawnSync(process.execPath, [path.join(dir, 'node_modules', compiler, 'bin/tsc'), ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  tsc('--init');
  return { dir, tsc };
}
for (const compiler of ['typescript', 'typescript7']) {
  test(`compiles in a new project with the tsconfig.json of tsc --init: ${compiler}`, options, () => {
    const { dir, tsc } = fresh(compiler);
    assert.match(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf8'), /"types": \[\]/); // The reason why the runtime names them.
    tsc();
    assert.ok(fs.existsSync(path.join(dir, 'a2aAgent.js')));
  });
}

const [major, minor] = process.versions.node.split('.').map(Number);
const skip = options.skip || (major > 22 || (major === 22 && minor >= 18) ? false : 'this version of Node does not run .ts files');
test('Node runs the .ts files itself, with the import named .ts', { ...options, skip }, async (t) => {
  const { dir, tsc } = fresh('typescript');
  const file = path.join(dir, 'a2aAgent.ts');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('./a2aRuntime.js', './a2aRuntime.ts'));
  tsc('--noEmit', '--allowImportingTsExtensions');
  const child = spawn(process.execPath, [file, '--port', String(await freePort())], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stderr.on('data', (d) => { output += d; });
  await until(() => /listening|rror/.test(output));
  assert.match(output, /listening/);
});
