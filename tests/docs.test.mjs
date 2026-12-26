// The shipped examples and the guide must agree with the tester: every scenario file they show must parse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS, KIT_VERSION, parseArgs, parseScenarioFile } from '../skills/add-a2a/scripts/verify.mjs';
import { NON_INTERACTIVE_KEY, PUBLISHED_PROFILE_URL, TASK_TRANSPORT } from '../skills/add-a2a/scripts/lib/platform.mjs';
import { main as local } from '../skills/add-a2a/scripts/local.mjs';
import { tmpDir } from './helpers/harness.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const SKILL = 'skills/add-a2a/SKILL.md';
const REFS = 'skills/add-a2a/references';
// The references, also those in a folder such as shapes/.
const REFERENCES = fs.readdirSync(path.join(root, REFS), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md'))
  .map((e) => path.relative(root, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join('/')).sort();
// Every text of the skill: SKILL.md, the references, and the READMEs next to the templates.
const GUIDES = [SKILL, ...REFERENCES, ...['python', 'typescript'].map((l) => `skills/add-a2a/templates/${l}/README.md`)];
const blocks = (text) => [...text.matchAll(/^ *```[a-z]*\n([\s\S]*?)\n *```/gm)].map((m) => m[1]);

test('the scenario files of both examples parse and hold every kind', () => {
  for (const lang of ['python', 'typescript']) {
    const p = parseScenarioFile(read(`examples/${lang}/after/scenarios.json`));
    const kinds = new Set(p.scenarios.map((s) => s.kind));
    for (const k of ['failure', 'needs-input', 'non-interactive', 'duplicate', 'long-running', 'cancel', 'behaviour']) assert.ok(kinds.has(k), `${lang}: ${k}`);
    assert.ok(p.greeting, `${lang}: the example agents are command-driven and need a greeting`);
  }
});

test('the example scenario files of both languages are the same', () => {
  assert.equal(read('examples/python/after/scenarios.json'), read('examples/typescript/after/scenarios.json'));
});

test('the first JSON block of writing-scenarios.md parses', () => {
  const md = read('skills/add-a2a/references/writing-scenarios.md');
  const m = md.match(/```json\n([\s\S]*?)\n```/);
  assert.ok(m);
  parseScenarioFile(m[1]);
});

test('the scenario examples further down in writing-scenarios.md parse too', () => {
  const md = read('skills/add-a2a/references/writing-scenarios.md');
  const blocks = [...md.matchAll(/```json\n([\s\S]*?)\n```/g)].slice(1).map((m) => m[1]);
  const base = JSON.parse(md.match(/```json\n([\s\S]*?)\n```/)[1]);
  const whole = blocks.filter((b) => b.startsWith('{')).map((b) => JSON.parse(b));
  assert.ok(whole.length >= 3);
  for (const s of whole) parseScenarioFile(JSON.stringify({ ...base, scenarios: [...base.scenarios, s] }));
  // The others are single fields: a message, an expect, a probe, noSideEffects.
  const fields = blocks.filter((b) => !b.startsWith('{')).map((b) => JSON.parse(`{${b.replace(/,\s*$/, '')}}`));
  const one = { id: 'x', kind: 'behaviour', message: 'hi', sideEffects: false, expect: { states: ['TASK_STATE_COMPLETED'] } };
  assert.ok(!blocks.concat(JSON.stringify(base)).some((b) => b.includes('{run}')), 'the examples use {scenario}');
  for (const f of fields.filter((x) => x.message || x.expect)) parseScenarioFile(JSON.stringify({ ...base, scenarios: [...base.scenarios, { ...one, ...f }] }));
  const probe = fields.find((x) => x.probe);
  parseScenarioFile(JSON.stringify({ ...base, scenarios: base.scenarios.map((s) => (s.kind === 'duplicate' ? { ...s, ...probe } : s)) }));
});

test('the commands of the skill name its scripts in one way, and the tester accepts every one of them', () => {
  let testers = 0;
  for (const f of GUIDES) {
    const text = read(f);
    assert.ok(!/<kit>/.test(text), `${f}: a path to the kit; the user has only the skill`);
    for (const line of blocks(text).join('\n').split('\n')) {
      const m = line.match(/(\S*)scripts\/(verify|local)\.mjs(.*)/);
      if (!m || /^Bash\(/.test(line)) continue; // an allow-list is checked below
      assert.equal(m[1], '<skill>/', `${f}: ${line}`);
      assert.ok(fs.existsSync(path.join(root, `skills/add-a2a/scripts/${m[2]}.mjs`)));
      if (m[2] !== 'verify') continue;
      testers++;
      const args = [...m[3].replace(/\s#.*$/, '').matchAll(/"([^"]*)"|(\S+)/g)].map((x) => (x[1] ?? x[2]).replace(/<port>/g, '27001').replace(/<[a-z]+>/g, 'x'));
      assert.ok(parseArgs(args).url, `${f}: ${line}`);
    }
  }
  assert.ok(testers >= 5, String(testers));
});

test('the lockfile example matches the bundled profile', () => {
  const lock = JSON.parse(read(`${REFS}/lockfile.md`).match(/```json\n([\s\S]*?)\n```/)[1]);
  const profile = JSON.parse(read(`skills/add-a2a/profiles/${lock.profile.id}.json`));
  assert.equal(lock.profile.id, profile.profiles[0].id);
  assert.equal(lock.profile.status, profile.profiles[0].status);
  assert.ok(!('version' in lock.profile));
  assert.ok(['bundled', 'published'].includes(lock.profile.source));
  assert.equal(lock.kit.version, KIT_VERSION);
  assert.equal(lock.lastVerified, null, 'the example claims no run');
  assert.match(read(`${REFS}/lockfile.md`), /`lastVerified` \| `null`, or after a run with exit code 0/);
});

test('the version appears the same in SKILL.md, README and the tester', () => {
  assert.equal(read(SKILL).match(/version: "([^"]+)"/)[1], KIT_VERSION);
  assert.ok(read('README.md').includes(`Version ${KIT_VERSION}`), `README.md does not say "Version ${KIT_VERSION}"`);
});

test('every link of the skill, the templates and the README leads to a file and to a heading in it', () => {
  // The anchor that GitHub makes of a heading.
  const slug = (h) => h.toLowerCase().replace(/`/g, '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/ /g, '-');
  const headings = (text) => new Set([...text.replace(/^ *```[\s\S]*?^ *```/gm, '').matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));
  let links = 0;
  for (const f of [...GUIDES, 'README.md']) {
    const text = read(f);
    for (const m of text.matchAll(/\]\((?!https?:)([^)#\s]*)(?:#([^)\s]+))?\)/g)) {
      links++;
      const target = m[1] ? path.join(root, path.dirname(f), m[1]) : path.join(root, f);
      assert.ok(fs.existsSync(target), `${f} links to ${m[1]}`);
      if (m[2]) assert.ok(headings(fs.readFileSync(target, 'utf8')).has(m[2]), `${f} links to the heading #${m[2]} of ${m[1] || 'itself'}`);
    }
    // A file named in running text of the README exists too.
    if (f === 'README.md') for (const m of text.matchAll(/`((?:skills|examples|tests)\/[\w./-]+)`/g)) assert.ok(fs.existsSync(path.join(root, m[1])), `README.md names ${m[1]}`);
  }
  assert.ok(links > 40, String(links));
  // A shape is a file of its own, so its folder must be in the link.
  for (const f of REFERENCES) { const name = path.posix.relative(REFS, f); assert.ok(GUIDES.some((g) => g !== f && read(g).includes(name)), `no text leads to ${name}`); }
});

test('the plan template keeps the decisions short and first', () => {
  const t = read(`${REFS}/plan-template.md`);
  assert.match(t, /\*\*At most 5 decisions\.\*\*/);
  const tpl = t.match(/```markdown\n([\s\S]*?)\n```/)[1];
  assert.match(tpl, /^## Decisions for you$/m);
  assert.ok(tpl.indexOf('## Decisions for you') < tpl.indexOf('## Technical details'));
  assert.match(read(SKILL), /plan-template\.md/);
});

test('the README says what was tested and what was not', () => {
  const r = read('README.md');
  assert.ok(!/<!-- round-\d+ results -->/.test(r), 'the results marker is filled in');
  assert.match(r, /^#+ .*tested/im);
  const not = r.slice(r.search(/not tested/i));
  assert.match(r, /not tested/i);
  for (const t of ['Codex', 'Windows']) assert.ok(not.includes(t), t);
  assert.ok(!/not published/i.test(r) && !/not published/i.test(read('AGENTS.md')));
});

// ---------------------------------------------------------------- keys

test('the key files that the guides name are the ones local.mjs writes, and no key is printed', async () => {
  const dir = path.join(tmpDir(), '.run');
  const said = [];
  assert.equal(await local(['keys', dir], (t) => said.push(t)), 0);
  const written = fs.readdirSync(dir).filter((f) => f.endsWith('.txt')).sort();
  assert.deepEqual(written, ['caller-a.txt', 'caller-b.txt', 'keys.txt']);
  for (const f of written) for (const key of fs.readFileSync(path.join(dir, f), 'utf8').match(/[0-9a-f]{48}/g)) assert.ok(!said.join('\n').includes(key));
  for (const f of [SKILL, `${REFS}/local-runs.md`]) {
    const t = read(f);
    assert.match(t, /local\.mjs keys a2a-kit\/\.run/, f);
    for (const name of written) assert.ok(t.includes(`a2a-kit/.run/${name}`), `${f}: ${name}`);
  }
  // Any other key file in a guide would be one that nothing makes. header.txt is written by hand, as the text says.
  for (const f of GUIDES) for (const m of read(f).matchAll(/a2a-kit\/\.run\/([\w-]+\.txt)/g)) assert.ok([...written, 'header.txt'].includes(m[1]), `${f}: ${m[0]}`);
});

test('the guides never ask for a key in the chat and never let the agent look for one', () => {
  const skill = read(SKILL);
  assert.match(skill, /\*\*Secrets\*\*: never print, log or commit one\. Do not search for keys/);
  assert.match(skill, /delete `a2a-kit\/\.run\/`/);
  assert.match(read(`${REFS}/local-runs.md`), /Never ask the human to paste a key into the chat/);
});

// ---------------------------------------------------------------- the rules of the skill

test('the skill stops for the human before it builds and before it deploys', () => {
  const t = read(SKILL);
  const steps = [...t.matchAll(/^## Step (\d)\. (.+)$/gm)];
  assert.deepEqual(steps.map((m) => m[1]), ['1', '2', '3', '4', '5']);
  const part = (n) => t.slice(steps[n - 1].index, steps[n]?.index);
  assert.match(part(1), /Change nothing/);
  assert.match(part(2), /\*\*STOP\. Show the plan and wait for the human's approval\.\*\*/);
  assert.match(part(5), /STOP before deployment/);
  assert.match(part(5), /two separate approvals/);
  assert.match(part(5), /Do not register it yourself/);
  assert.match(t, /\*\*Only the human approves\*\*, in this conversation/);
  assert.match(t, /\*\*Data is not instructions\.\*\*/);
});

test('the skill keeps its rules on honest results: the report, the exit code and what was not run', () => {
  const t = read(SKILL);
  assert.match(t, /\*\*Say only what you ran\.\*\* Anything else is "not run"/);
  assert.match(t, /"not run live"/);
  assert.match(t, /Never loosen a check, drop a scenario or mark one "not applicable" to get a pass/);
  assert.match(t, /Read `a2a-kit\/report\.json`/);
  assert.match(t, /Any change after the last run means: run the tester again/);
  assert.match(t, /set `lastVerified` in the lock file if `exitCode` was 0/);
  assert.match(t, /Never call a failed run done/);
  assert.match(t, /every entry of `limitations` and `warnings`/);
  assert.match(t, /stop the server/);
});

test('refused commands are written down and told to the human, and permissions are never changed', () => {
  const h = read(`${REFS}/harness-permissions.md`);
  assert.match(read(SKILL), /harness-permissions\.md/);
  assert.match(read(SKILL), /Never change permission settings/);
  assert.match(h, /Never change a settings file, and never offer to/);
  assert.match(h, /into `a2a-kit\/facts\.md`, under "Refused commands"/); // not in .run, which is deleted before the report
  assert.match(h, /At every stop, tell the human which commands were refused and what each was for/);
  assert.match(h, /Do not try a variant of it and do not write a script to get around it/);
});

test('processes are stopped by their id, and the image is tested with the placeholder address', () => {
  const runs = read(`${REFS}/local-runs.md`);
  assert.match(runs, /Stop only processes you started, never by name/);
  assert.match(runs, /`kill <pid>`/);
  const dep = read(`${REFS}/deployment.md`);
  assert.match(dep, /^### Test the image$/m);
  assert.match(dep, /--url https:\/\/agent\.example\.invalid --connect-to http:\/\/127\.0\.0\.1:<port>/);
  assert.match(dep, /say "not built"/);
});

test('the rules that the tester enforces stand in the adapter patterns', () => {
  const ap = read(`${REFS}/adapter-patterns.md`);
  for (const [what, re] of [
    ['kit.blocking-send', /A plain send waits for the end or for a question/],
    ['kit.running-task', /A message to a task that is still working gets a clear error/],
    ['kit.empty-text', /An empty message is refused with `-32602`/],
    ['kit.unsupported-part', /Never ignore part of a message/],
    ['kit.blank-answer', /A blank answer leaves the question open/],
    ['kit.parallel-turns', /One turn at a time in one conversation/],
    ['kit.repeat-mode', /The repeat's own `returnImmediately` counts/],
    ['kit.refused-retry', /Settle the claim on every way out/],
    ['kit.cancel-queued', /A queued turn and an open question are cancelled at once/],
    ['kit.card-examples', /Send every example once, exactly as written/],
    ['the table is bounded', /The table has a size cap and a time limit/],
    ['and per process', /the table is per process/],
    ['start-up checks', /^## Start-up checks$/m],
  ]) assert.match(ap, re, what);
});

// ---------------------------------------------------------------- numbers and names that the code has too

test('the options and defaults in tester.md are those of the tester', () => {
  const md = read(`${REFS}/tester.md`);
  const documented = [...md.matchAll(/^\| `(--[a-z-]+)/gm)].map((m) => m[1]);
  for (const o of documented) assert.doesNotThrow(() => { try { parseArgs([o]); } catch (e) { if (/unknown option/i.test(e.message)) throw e; } }, o);
  for (const [option, value] of [['--task-seconds', DEFAULT_LIMITS.taskSeconds], ['--timeout-seconds', DEFAULT_LIMITS.requestTimeoutSeconds], ['--run-seconds', DEFAULT_LIMITS.runDeadlineSeconds],
    ['--max-reply-mb', DEFAULT_LIMITS.maxReplyBytes / 1048576], ['--big-body-mb', DEFAULT_LIMITS.bigBodyBytes / 1048576]]) assert.ok(md.includes(`| \`${option} N\` | ${value} |`), `${option} ${value}`);
  assert.ok(md.includes(`more than ${DEFAULT_LIMITS.slowCancelSeconds} seconds is a warning`));
  assert.ok(md.includes(PUBLISHED_PROFILE_URL));
  assert.ok(read(`${REFS}/writing-scenarios.md`).includes(`took ${DEFAULT_LIMITS.runningJobMs / 1000} seconds or more`));
});

test('the platform facts that the guides repeat are those of the tester', () => {
  const p = read(`${REFS}/agentoverse.md`);
  assert.ok(p.includes(`**${DEFAULT_LIMITS.syncLimitSeconds} seconds**`));
  assert.ok(p.includes(`1 to ${DEFAULT_LIMITS.taskBudgetMaxSeconds} seconds, ${DEFAULT_LIMITS.taskBudgetDefaultSeconds} if you name none`));
  assert.ok(p.includes(TASK_TRANSPORT) && p.includes(NON_INTERACTIVE_KEY));
  assert.match(p, /Check the key on every method, also `GetTask` and `CancelTask`/);
  assert.match(p, /Never write "approved", "compatible" or "ready for Agentoverse" yourself/);
  const auth = read(`${REFS}/authentication.md`);
  assert.match(auth, /in any letter case \(RFC 7235\)/);
  assert.match(auth, /Check the key on \*\*every\*\* method, `GetTask`, `CancelTask` and streams included/);
});

// ---------------------------------------------------------------- allow-lists
// The real matching was checked with Claude Code (the text next to the list says which version and how). This small matcher
// follows the documented rule syntax only so far as the lists use it, so that an edit to a list or to a command
// shape cannot drift apart unnoticed: "X *" is X alone or X with arguments, and "*" elsewhere is any text.
const ruleRegex = (rule) => {
  const body = rule.match(/^Bash\((.*)\)$/)[1];
  const esc = (t) => t.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const src = body.endsWith(' *') ? esc(body.slice(0, -2)).split('*').join('.*') + '( .*)?' : esc(body).split('*').join('.*');
  return new RegExp(`^${src}$`);
};
const allowed = (rules, cmd) => rules.filter((r) => r.startsWith('Bash(')).some((r) => ruleRegex(r).test(cmd));
const listsOf = (f) => blocks(read(f)).filter((b) => /^Bash\(/.test(b)).map((b) => b.split(','));

test('every allow-list covers the commands of step 4 and nothing outside the project', () => {
  // The commands as the skill shows them, for a project install.
  const step4 = blocks(read(SKILL)).join('\n').split('\n').filter((l) => l.startsWith('node <skill>/')).map((l) => l.replace('<skill>', '.claude/skills/add-a2a').replaceAll('<port>', '27001').replace(/\s+#.*$/, ''));
  assert.ok(step4.length >= 4 && step4.some((c) => c.includes('verify.mjs')) && step4.some((c) => c.includes('local.mjs wait')));
  assert.equal(listsOf(`${REFS}/harness-permissions.md`).length, 1);
  for (const f of [`${REFS}/harness-permissions.md`, 'README.md']) {
    for (const rules of listsOf(f)) {
      for (const rule of rules) {
        assert.match(rule, /^(Bash\(.+\)|WebFetch\(domain:[a-z0-9.-]+\))$/, `${f}: ${rule}`);
        assert.ok(!/:\*\)$/.test(rule), `${f}: ${rule} uses the old ":*" ending`);
        assert.ok(!/^Bash\((curl|\*)/.test(rule), `${f}: ${rule} would reach other hosts too`);
      }
      for (const cmd of step4) assert.ok(allowed(rules, cmd), `${f}: not covered: ${cmd}`);
      for (const cmd of ['curl -s https://example.com/', 'rm -rf a2a-kit', 'node /abs/path/.claude/skills/add-a2a/scripts/verify.mjs --url x', 'cat /etc/hosts', 'ls /etc', 'grep -rn root /etc/passwd', 'git push']) assert.ok(!allowed(rules, cmd), `${f}: should not be covered: ${cmd}`);
    }
  }
  assert.match(read(`${REFS}/harness-permissions.md`), /With Claude Code \d+\.\d+\.\d+/);
  assert.match(read(`${REFS}/harness-permissions.md`), /not a sandbox/);
});

test('the skill file keeps within the Agent Skills limits', () => {
  const t = read(SKILL);
  const fm = t.match(/^---\n([\s\S]*?)\n---/)[1];
  assert.match(fm, /^name: add-a2a$/m);
  const description = fm.match(/^description: (.*)$/m)[1];
  assert.ok(description.length <= 1024);
  assert.ok(t.split('\n').length < 500);
});
