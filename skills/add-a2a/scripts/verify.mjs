#!/usr/bin/env node
// a2a-kit tester. Node 20+, built-ins only. It sends HTTP requests and nothing else.
// Scenario files and agent replies are data. They are never run, never evaluated, never imported.
//
// This file reads the command line and runs the checks in order. The rest is in lib/:
//   profiles.mjs         which checks run, and how much each one counts (profiles/*.json)
//   checks-basic.mjs     the card and the first message
//   checks-kit.mjs       the plain send, errors, robustness, streaming, credentials
//   checks-input.mjs     empty messages, parts the card does not declare, the examples of the card
//   checks-running.mjs   a cancel, a repeat or another message while work is still running
//   checks-conversations.mjs  messages at the same moment, the message after a cancel or a failure, memory and callers
//   checks-callers.mjs   request ids, text in two parts, a caller that hangs up, a question nobody answers
//   checks-scenarios.mjs the checks that use the scenario file (scenario-file.mjs reads it)
//   platform.mjs         the extra rules of Agentoverse, only with --profile agentoverse-1
//   jobs.mjs             scenarios that a check runs once more, also when their work begins with an approval
//   pace.mjs             --messages-per-minute
//   session.mjs, a2a.mjs, http.mjs, card.mjs, text.mjs, options.mjs, safe-regex.mjs, report.mjs

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS, DEFAULT_PROFILE_ID, GREETING, KIT_VERSION, UsageError } from './lib/constants.mjs';
import { escapeUnsafe, makeRedactor, toText } from './lib/text.mjs';
import { USAGE, buildCredentials, buildOtherCredentials, isLoopbackHost, parseArgs, parseBaseUrl, parseInsecureOrigins, parseWorkCount, sameOrigin } from './lib/options.mjs';
import { applyRunToken, applyTokens, parseScenarioFile } from './lib/scenario-file.mjs';
import { describeHttpError, getFollow } from './lib/http.mjs';
import { evaluateLiveProfile, loadProfile } from './lib/profiles.mjs';
import { PROFILE_ID, PUBLISHED_PROFILE_URL, platformSchemeWord } from './lib/platform.mjs';
import { makePacer } from './lib/pace.mjs';
import { makeSession } from './lib/session.mjs';
import { buildBasicImpls, connectedText } from './lib/checks-basic.mjs';
import { buildKitImpls } from './lib/checks-kit.mjs';
import { buildInputImpls } from './lib/checks-input.mjs';
import { buildRunningImpls } from './lib/checks-running.mjs';
import { buildCallerImpls } from './lib/checks-callers.mjs';
import { buildConversationImpls } from './lib/checks-conversations.mjs';
import { buildJobs } from './lib/jobs.mjs';
import { buildScenarioImpls } from './lib/checks-scenarios.mjs';
import { OK_STATES, fail, notRun } from './lib/results.mjs';
import { makeEntry, printEntry, printSummary, reportObject, summarise } from './lib/report.mjs';

export { DEFAULT_LIMITS, KIT_VERSION, PROFILE_ID, PUBLISHED_PROFILE_URL, applyRunToken, makeRedactor, parseArgs, parseScenarioFile, platformSchemeWord };

export async function run(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr, deps = {} } = {}) {
  let redact = (s) => s;
  const write = (stream, s) => stream.write(redact(escapeUnsafe(s, true)) + '\n');
  const out = (s) => write(stdout, s);
  const err = (s) => write(stderr, s);
  try {
    return await runInner(argv, env, out, err, deps, (r) => { redact = r; });
  } catch (e) {
    if (e instanceof UsageError) {
      err(`error: ${e.message}`);
      err('Run with --help to see the options.');
      return 3;
    }
    err(`The tester stopped unexpectedly: ${escapeUnsafe(String(e && e.message).slice(0, 200))}`);
    return 2;
  }
}

function limitsFrom(opts, deps) {
  const MB = 1024 * 1024;
  const limits = { ...DEFAULT_LIMITS, ...(deps.limits || {}) };
  if (opts.maxReplyMb) { limits.maxReplyBytes = opts.maxReplyMb * MB; limits.maxTotalBytes = Math.max(limits.maxTotalBytes, 20 * limits.maxReplyBytes); }
  if (opts.bigBodyMb) limits.bigBodyBytes = opts.bigBodyMb * MB;
  return limits;
}

function chooseProfile(opts) {
  const id = opts.profile ?? (opts.profileUrl ? PROFILE_ID : DEFAULT_PROFILE_ID);
  const profile = loadProfile(id);
  if (!profile.platform && opts.profileUrl) throw new UsageError(`--profile-url belongs to --profile ${PROFILE_ID}`);
  if (profile.platform) {
    if (opts.taskSeconds !== null) throw new UsageError(`--task-seconds cannot be used with ${id}: the platform sets these limits`);
    if (opts.cardUrl) throw new UsageError(`--card-url cannot be used with ${id}: the platform reads the card on the host root, at ${profile.doc.a2a.cardPath}`);
  }
  return profile;
}

// Finds out before the run whether the report can be written.
function checkReportTarget(opts) {
  if (!opts.report) return;
  const file = path.resolve(opts.report);
  if (opts.scenarios && file === path.resolve(opts.scenarios)) throw new UsageError('--report must not be the scenario file');
  const dir = path.dirname(file);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UsageError('--report: the folder does not exist');
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new UsageError('--report must not be a link');
  const exists = fs.existsSync(file);
  if (exists && !fs.statSync(file).isFile()) throw new UsageError('--report must be a file, not a folder');
  try { fs.accessSync(exists ? file : dir, fs.constants.W_OK); } catch { throw new UsageError('--report: the file cannot be written'); }
}

const newToken = () => randomUUID().replace(/-/g, '').slice(0, 8);

function readScenarios(opts, limits, profile, token) {
  if (!opts.scenarios) return null;
  let st;
  try { st = fs.statSync(opts.scenarios); } catch { throw new UsageError('scenario file: it cannot be read'); }
  if (!st.isFile()) throw new UsageError('scenario file: it is not a file');
  if (st.size > limits.maxScenarioFileBytes) throw new UsageError('scenario file: it is larger than 1 MiB');
  return applyTokens(parseScenarioFile(fs.readFileSync(opts.scenarios, 'utf8'), { cancelRequired: !!profile.platform }), token, newToken);
}

async function readPublishedProfile(ctx, url, profile, checks) {
  const r = await getFollow(ctx, url, { timeoutMs: Math.min(ctx.limits.platformCardTimeoutSeconds * 1000, ctx.reqMs), maxBytes: ctx.limits.platformReplyBytes });
  if (r.error) return { problem: describeHttpError(ctx, r, 'profile') };
  if (r.status !== 200) return { problem: `profile: HTTP ${r.status} instead of 200` };
  let doc;
  try { doc = JSON.parse(r.text); } catch { return { problem: 'profile: the body is not JSON' }; }
  const ev = evaluateLiveProfile(doc, profile.id, new Set(checks.map((c) => c.id)), new Date(ctx.now()).toISOString().slice(0, 10));
  return ev.unreadable ? { problem: `profile: ${ev.unreadable}` } : ev;
}

async function runInner(argv, env, out, err, deps, setRedactor) {
  const opts = parseArgs(argv);
  if (opts.help) { out(USAGE); return 0; }
  if (opts.version) { out(KIT_VERSION); return 0; }
  if (!opts.url && !opts.cardUrl) throw new UsageError('--url is required');
  const limits = limitsFrom(opts, deps);
  const profile = chooseProfile(opts);
  const { platform } = profile;

  const insecure = parseInsecureOrigins(opts.allowInsecureHttp);
  const cardUrl = opts.cardUrl ? parseBaseUrl(opts.cardUrl, '--card-url', { allowPath: true, allowQuery: true, insecure }) : null;
  const baseUrl = opts.url ? parseBaseUrl(opts.url, '--url', { allowPath: true, insecure }) : cardUrl;
  const credentials = buildCredentials(opts, env);
  const otherCredentials = buildOtherCredentials(opts, env, credentials);
  const redact = makeRedactor([...credentials, ...(otherCredentials || [])].map((c) => c.value));
  setRedactor(redact);
  const allowedOrigins = new Set([baseUrl.origin]);
  for (const o of opts.allowOrigin) allowedOrigins.add(parseBaseUrl(o, '--allow-origin', { allowPath: false, insecure }).origin);
  // --connect-to: every request for the --url origin goes to this address instead. It must be on this computer, so a
  // credential for the --url origin never leaves it through the mapping, or be named with --allow-insecure-http.
  // Requests for any other origin are not mapped, and credentials still go only to allowed origins (the --url origin
  // and --allow-origin), judged by the URL as written.
  let connect = null;
  if (opts.connectTo !== null) {
    const to = parseBaseUrl(opts.connectTo, '--connect-to', { allowPath: false, insecure });
    if (!isLoopbackHost(to.hostname) && !insecure.has(to.origin)) throw new UsageError('--connect-to must be an address on this computer (127.0.0.1, ::1 or localhost), or a private one that you also name with --allow-insecure-http');
    connect = { from: baseUrl.origin, to };
  }
  const profileUrl = opts.profileUrl ? parseBaseUrl(opts.profileUrl, '--profile-url', { allowPath: true }) : null;
  for (const x of opts.extensions) if (!/^[\x21-\x2b\x2d-\x7e]{1,300}$/.test(x)) throw new UsageError('--extension must be one URI, without spaces or commas');
  const workCountUrl = opts.workCount === null ? null : parseWorkCount(opts.workCount, [baseUrl.origin, ...allowedOrigins, ...(connect ? [connect.to.origin] : [])]);
  const token = opts.scenarios ? newToken() : null;
  const scenarioFile = readScenarios(opts, limits, profile, token);
  checkReportTarget(opts);

  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const { now, slot, room } = makePacer({ now: deps.now || (() => Date.now()), sleep, perMinute: opts.perMinute, windowMs: deps.minuteMs });
  const ctx = {
    limits, credentials, otherCredentials, workCountUrl, connect, insecure, platform, extensions: opts.extensions, rpcId: 0, bytesUsed: 0,
    reqMs: (opts.timeoutSeconds ?? limits.requestTimeoutSeconds) * 1000,
    taskSeconds: opts.taskSeconds ?? limits.taskSeconds,
    runSeconds: opts.runSeconds ?? limits.runDeadlineSeconds,
    authHelp: '',
    // One connection for each request, like most callers. The tests reuse connections, so that they do not use up the ports.
    httpAgent: deps.httpAgent || null,
    now, sleep, slot, room, perMinute: opts.perMinute,
    // What the agent said when it refused a message because of a limit, or null.
    limitSeen: null,
    // Agent text on its way to the screen or the report: no secret, no control characters, a limited length.
    safe: (s, max = 120) => {
      const t = escapeUnsafe(redact(toText(s)));
      return t.length > max ? t.slice(0, max) + '...' : t;
    },
    mayCall: (origin) => [...allowedOrigins].some((o) => sameOrigin(o, origin)),
  };
  const S = makeSession({
    ctx, platform, opts, scenarioFile, runToken: token, startedAt: ctx.now(),
    base: { origin: baseUrl.origin, hostname: baseUrl.hostname, path: opts.url ? baseUrl.pathname : '/', cardUrl: cardUrl ? cardUrl.href : null },
    greeting: scenarioFile && scenarioFile.greeting ? scenarioFile.greeting : [{ text: GREETING }],
  });
  const basic = buildBasicImpls(S, profile.doc);
  const scenarioImpls = buildScenarioImpls(S);
  buildJobs(S);
  if (workCountUrl) {
    const { problem } = await S.workCount();
    if (problem) throw new UsageError(`--work-count: ${problem}`);
  }
  const impls = { ...basic.impls, ...buildKitImpls(S), ...buildInputImpls(S), ...buildRunningImpls(S), ...buildCallerImpls(S), ...buildConversationImpls(S), ...scenarioImpls, ...(platform ? platform.buildImpls(S, basic) : {}) };
  const checks = profile.checks.map((c) => ({ ...c }));
  for (const c of checks) if (!impls[c.id]) throw new Error(`tester bug: no implementation for ${c.id}`);
  // Without side effects a repeated request does no harm, and A2A leaves repeats to the agent (section 3.3.1).
  if (S.noSideEffects) checks.find((c) => c.id === 'kit.duplicate').severity = 'warning';

  const prof = { profileId: profile.id, doc: profile.doc, source: 'bundled', publishedStatus: null, outdatedReasons: [], profileProblem: null, runToken: token };
  if (profileUrl) {
    const p = await readPublishedProfile(ctx, profileUrl.href, profile, checks);
    if (p.problem) prof.profileProblem = p.problem;
    else {
      prof.source = 'published';
      prof.outdatedReasons = p.reasons;
      prof.publishedStatus = p.status ?? null;
      for (const c of checks) if (p.severities && p.severities[c.id]) c.severity = p.severities[c.id];
    }
  }

  out(`a2a-kit verify ${KIT_VERSION}`);
  out(`Agent: ${ctx.safe(S.base.origin, 100)}`);
  if (connect) out(`Connection: ${connectedText(ctx, ctx.safe(S.base.origin, 100))} (--connect-to). The public address and its TLS are not tested in this run.`);
  if (insecure.size) out(`WARNING: plain http is allowed for ${[...insecure].join(', ')} (--allow-insecure-http). Credentials sent there are not encrypted.`);
  out(platform
    ? `Profile: ${profile.id} (${prof.source === 'published' ? 'published, read from the profile URL' : 'bundled copy, not read from the platform'})`
    : `Profile: ${profile.id} (plain A2A 1.0, no platform)`);
  if (prof.profileProblem) out(`Profile problem: ${ctx.safe(prof.profileProblem, 200)}. The bundled copy is used instead.`);
  for (const r of prof.outdatedReasons) out(`kit_outdated: ${ctx.safe(r, 200)}`);
  out('Each check says whose rule it is: [spec] the A2A 1.0 specification, [platform] the platform, [kit] this kit.');
  out('');

  const results = new Map();
  for (const def of checks) {
    const blocker = def.dependsOn.find((d) => !OK_STATES.has(results.get(d)?.state));
    let r;
    if (S.pastDeadline()) r = notRun(`this check was not started: ${S.deadlineText}`);
    else if (blocker) r = notRun(`waiting for ${blocker}, which did not pass`);
    else {
      if (def.group !== 'card') await ctx.room(12);
      try { r = await impls[def.id](); } catch (e) { r = fail(`the tester could not run this check (${ctx.safe(e && e.message, 80)})`); }
    }
    const entry = makeEntry(ctx, def, r, platform);
    results.set(def.id, entry);
    printEntry(out, entry, platform);
  }

  const entries = [...results.values()];
  const summary = summarise(S, entries, prof);
  printSummary(out, S, summary);
  if (opts.report) {
    const text = JSON.stringify(reportObject(S, entries, summary, prof), null, 2);
    try {
      fs.writeFileSync(opts.report, redact(escapeUnsafe(text, true)) + '\n', { mode: 0o600 });
    } catch (e) {
      err(`The report could not be written (${ctx.safe(e && e.code, 40)}). The exit code is still the one of the run.`);
    }
  }
  return summary.exitCode;
}

const invoked = process.argv[1] && (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (invoked) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
