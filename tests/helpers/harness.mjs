import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../../skills/add-a2a/scripts/verify.mjs';

/** Tests at the same time. Many of them measure short times, so a small machine runs fewer: KIT_TEST_CONCURRENCY=2. */
export const atMost = (n) => Math.min(n, Number(process.env.KIT_TEST_CONCURRENCY) || n);
export const VERIFY_PATH = fileURLToPath(new URL('../../skills/add-a2a/scripts/verify.mjs', import.meta.url));
export const PLAIN_PROFILE_PATH = fileURLToPath(new URL('../../skills/add-a2a/profiles/a2a-1.0.json', import.meta.url));
export const PROFILE_PATH = fileURLToPath(new URL('../../skills/add-a2a/profiles/agentoverse-1.json', import.meta.url));

// Small limits keep the tests fast. They are passed as `deps`, which only a caller of run() can do.
export const FAST = {
  syncLimitSeconds: 0.6, taskSeconds: 3, requestTimeoutSeconds: 3, platformCardTimeoutSeconds: 1, sendTimeoutSeconds: 1, bigBodyBytes: 300000,
  repeatWaitSeconds: 0.3, hangUpSeconds: 0.05, patienceSeconds: 1, runningJobMs: 10, followUpGraceSeconds: 0.3, streamCloseSeconds: 0.3,
  pollDeadlineSeconds: 1, taskBudgetDefaultSeconds: 0.5, taskGraceSeconds: 0.5, cancelStartSeconds: 0.3, cancelAfterSeconds: 0.05, cancelWaitSeconds: 0.5, cancelSettleSeconds: 0.2, concurrentRecheckMs: 30, workCountPauseMs: 60, besideJobSeconds: 1, pollIntervalMs: 20, maxPollIntervalMs: 50,
};

const made = [];
process.on('exit', () => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });
export function tmpDir(name = 'a2a-kit-test-') {
  const root = process.env.A2A_KIT_TEST_TMP || os.tmpdir();
  const d = fs.mkdtempSync(path.join(root, name));
  made.push(d);
  return d;
}

export function scenarioDoc(over = {}) {
  const doc = {
    schemaVersion: 1,
    scenarios: [
      { id: 'fail-missing', kind: 'failure', message: 'get note 999', sideEffects: false, expect: { states: ['TASK_STATE_FAILED', 'TASK_STATE_REJECTED'], contains: ['999'] } },
      { id: 'ask-text', kind: 'needs-input', message: 'add note', sideEffects: true, testAccount: 'test-account-1', expect: { states: ['TASK_STATE_INPUT_REQUIRED'] },
        followUp: { message: 'buy milk', expect: { states: ['TASK_STATE_COMPLETED'], contains: ['buy milk'] } } },
      { id: 'no-ask', kind: 'non-interactive', message: 'add note', sideEffects: true, testAccount: 'test-account-1', expect: { states: ['TASK_STATE_FAILED', 'TASK_STATE_REJECTED'] } },
      { id: 'twice', kind: 'duplicate', message: 'add note remember the milk {run}', sideEffects: true, testAccount: 'test-account-1', expect: { states: ['TASK_STATE_COMPLETED'] },
        probe: { message: 'count notes matching remember the milk {run}', expect: { states: ['TASK_STATE_COMPLETED'], contains: ['Notes matching: 1'] },
          expectAfterNewMessageId: { states: ['TASK_STATE_COMPLETED'], contains: ['Notes matching: 2'] },
          expectAfterConcurrent: { states: ['TASK_STATE_COMPLETED'], contains: ['Notes matching: 3'] } } },
      { id: 'slow', kind: 'long-running', message: 'slow summary', sideEffects: false, expect: { states: ['TASK_STATE_COMPLETED'], contains: ['Summary'] } },
      { id: 'stop', kind: 'cancel', message: 'slow summary long', sideEffects: false, expect: { states: ['TASK_STATE_CANCELED'] } },
      { id: 'find', kind: 'behaviour', message: 'find note plants', sideEffects: false, expect: { states: ['TASK_STATE_COMPLETED'], contains: ['water the plants'] } },
    ],
    ...over,
  };
  return doc;
}

export function writeJson(dir, name, obj) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
  return file;
}

export class Sink { constructor() { this.text = ''; } write(s) { this.text += s; return true; } }

// Runs the tester in-process and returns exit code, stdout, stderr and the parsed report.
export async function verify(args, { env = {}, deps = {}, report = true } = {}) {
  const stdout = new Sink();
  const stderr = new Sink();
  const dir = tmpDir();
  const reportFile = path.join(dir, 'report.json');
  const argv = report ? [...args, '--report', reportFile] : args;
  // Hundreds of runs with a new connection for each request would use up the ports of the computer.
  const httpAgent = new http.Agent({ keepAlive: true });
  const code = await run(argv, { env, stdout, stderr, deps: { httpAgent, ...deps, limits: { ...FAST, ...((deps && deps.limits) || {}) } } }).finally(() => httpAgent.destroy());
  let rep = null;
  let reportText = null;
  if (report && fs.existsSync(reportFile)) { reportText = fs.readFileSync(reportFile, 'utf8'); rep = JSON.parse(reportText); }
  const states = rep ? Object.fromEntries(rep.checks.map((c) => [c.id, c.state])) : {};
  return { code, stdout: stdout.text, stderr: stderr.text, report: rep, reportText, states, dir };
}

// The same with the rules of the Agentoverse platform (--profile-url already selects them).
export const verifyPlatform = (args, opts) => verify(args.includes('--profile-url') ? args : [...args, '--profile', 'agentoverse-1'], opts);

export const failing = (r) => Object.entries(r.states).filter(([, s]) => s === 'fail').map(([id]) => id).sort();
