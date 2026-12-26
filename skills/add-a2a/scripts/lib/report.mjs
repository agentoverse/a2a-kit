// The result of a run as text and as a report.

import { CONCURRENT_SENDS, DEFAULT_PROFILE_ID, KIND_CHECK, KIT_VERSION } from './constants.mjs';
import { isObj, plural } from './text.mjs';
import { isLoopbackHost } from './options.mjs';
import { connectedText } from './checks-basic.mjs';
import { PUBLISHED_PROFILE_URL } from './platform.mjs';

const LABEL = { pass: 'PASS', pass_limited: 'LIMITED', fail: 'FAIL', not_run: 'NOT RUN', not_applicable: 'N/A' };

const LIMIT_SEEN = (ctx) => `The agent refused at least one message because of a limit ("${ctx.limitSeen}"). If that is a limit on messages per minute, run again with ${ctx.perMinute ? 'a smaller number in ' : ''}--messages-per-minute`;

export function ruleText(entry, platform) {
  if (entry.origin === 'spec') return `the A2A 1.0 specification${entry.spec ? `, section${entry.spec.includes(',') ? 's' : ''} ${entry.spec}` : ''}`;
  if (entry.origin === 'platform') return platform ? platform.name : 'the platform';
  return 'this kit. A2A itself does not require it';
}

// One check result as it stands in the report.
export function makeEntry(ctx, def, r, platform) {
  // `blocking`: a platform check with a lower severity whose failure makes every real run fail (for example a
  // security scheme the platform cannot use). It counts as required; the report says so in `escalated`.
  const escalated = r.state === 'fail' && r.blocking === true && def.severity !== 'error';
  const origin = r.rule || def.origin;
  const e = { id: def.id, group: def.group, title: def.title, origin, ...(origin === 'spec' && def.origin === 'spec' && def.spec ? { spec: def.spec } : {}), severity: def.severity, required: def.severity === 'error' || escalated, state: r.state, message: ctx.safe(r.message, 600) };
  if (escalated) e.escalated = r.escalated || `${platform.name} rates this check lower, but this problem makes every real run fail, so the tester counts it as required`;
  if (r.scenarios) e.scenarios = r.scenarios.map((s) => ({ id: s.id, ...(s.token ? { token: s.token } : {}), state: s.state, message: ctx.safe(s.message, 300) }));
  const notes = [...(r.notes || []), ...(r.note ? [r.note] : [])];
  if (notes.length) e.limitations = notes.map((n) => ctx.safe(n, 600));
  const warnings = [...(r.warnings || []), ...(r.warning ? [r.warning] : [])];
  if (warnings.length) e.warnings = warnings.map((n) => ctx.safe(n, 600));
  if (r.state === 'fail') e.hint = r.hint || def.hint;
  return e;
}

export function printEntry(out, e, platform) {
  // A failed check that is only a warning or a note is shown as such. It does not fail the run.
  const label = e.state === 'fail' && !e.required ? (e.severity === 'warning' ? 'WARN' : 'NOTE') : LABEL[e.state];
  out(`${label.padEnd(8)} ${e.id}  [${e.origin}] ${e.title}`);
  if (e.state !== 'pass') out(`         ${e.message}`);
  for (const n of e.limitations || []) out(`         LIMIT: ${n}`);
  for (const n of e.warnings || []) out(`         WARN: ${n}`);
  if (e.state === 'fail') {
    out(`         Rule of: ${ruleText(e, platform)}`);
    out(`         ${e.required ? 'Fix' : 'Advice'}: ${e.hint}`);
  }
}

export function summarise(S, entries, { profileId, source, publishedStatus, outdatedReasons, profileProblem }) {
  const { ctx, base, platform } = S;
  const count = (s) => entries.filter((e) => e.state === s).length;
  const requiredFailed = entries.some((e) => e.required && e.state === 'fail');
  const requiredNotRun = entries.some((e) => e.required && e.state === 'not_run');
  const outdated = outdatedReasons.length > 0;
  const exitCode = requiredFailed ? 1 : requiredNotRun || outdated || profileProblem ? 2 : 0;
  const matched = !!platform && exitCode === 0 && source === 'published' && publishedStatus === 'active';
  const streams = entries.some((e) => e.id === 'kit.streaming' && ['pass', 'fail'].includes(e.state));

  // What this run did not prove. Never empty: some things the tester cannot check at all.
  const limitations = [
    ...entries.flatMap((e) => e.limitations || []),
    ...Object.entries(S.notApplicable).map(([k, v]) => `${KIND_CHECK[k]} was not checked: marked not applicable (${ctx.safe(v, 200)})`),
    ...entries.filter((e) => e.state === 'not_run').map((e) => `${e.id} did not run: ${e.message}`),
    ...(S.scenarioFileGiven && !S.scenarios.some((s) => s.turns) ? ['Whether the agent remembers earlier messages of a conversation was not tested. If it should, write a behaviour scenario with "turns"'] : []),
    ...(platform && source !== 'published' ? [`The profile is the copy bundled with the kit, not read from the platform. ${profileProblem ? `The address given with --profile-url could not be read (${ctx.safe(profileProblem, 200)})` : 'Run with --profile-url to compare with the published profile'}`] : []),
    ...(ctx.limitSeen ? [LIMIT_SEEN(ctx)] : []),
    ...(ctx.perMinute && ctx.perMinute < CONCURRENT_SENDS ? [`With --messages-per-minute ${ctx.perMinute} the tester could not send ${CONCURRENT_SENDS} messages at the same moment, so requests at the same moment were tested only in part`] : []),
    ...(ctx.connect ? [`Every request for ${ctx.safe(base.origin, 100)} went to ${ctx.safe(ctx.connect.to.origin, 80)} (--connect-to). The public address, its TLS certificate and any proxy in front of the agent were not tested`] : []),
    ...(ctx.insecure.size ? [`Plain http was allowed for ${[...ctx.insecure].join(', ')} (--allow-insecure-http). Requests and credentials were not encrypted. A public agent needs https`] : []),
    'Restarts and crashes were not tested: whether tasks and the duplicate table survive them, a crash between claiming and finishing a request, and whether running work ends when the server is stopped',
    'Many conversations or open questions at once were not tested: how many the agent holds, and which one it forgets first',
    'Duplicates per caller, the same messageId with different content, and how long duplicate entries are kept were not tested',
    `${streams ? 'Joining a running task with SubscribeToTask' : 'Streaming'}, push notifications, gRPC and REST were not tested`,
    ...(platform ? platform.limitations : ['Only this tester called the agent. Call it once with the client or platform that will use it']),
  ];
  // Warnings: failed checks with severity warning that are not required, and warnings inside a passing check.
  // Notes: failed checks with severity info. The report lists both, and the summary counts exactly those lists.
  const warnings = [
    ...entries.filter((e) => e.state === 'fail' && !e.required && e.severity !== 'info').map((e) => `${e.id}: ${e.message}`),
    ...entries.flatMap((e) => (e.warnings || []).map((w) => `${e.id}: ${w}`)),
  ];
  const notes = entries.filter((e) => e.state === 'fail' && !e.required && e.severity === 'info').map((e) => `${e.id}: ${e.message}`);

  const nextSteps = [];
  if (exitCode === 0) {
    const local = isLoopbackHost(base.hostname) || ctx.insecure.has(base.origin);
    if (ctx.connect) nextSteps.push(`Once the agent is deployed, run the tester against ${ctx.safe(base.origin, 100)} itself, without --connect-to`);
    if (platform) {
      if (!matched) nextSteps.push(`Compare with the published profile: run the tester again with --profile-url ${PUBLISHED_PROFILE_URL}`);
      nextSteps.push('Run the platform\'s own compatibility check (preflight) when you register the agent, on its public https address, with a quick, harmless test message');
    } else {
      if (local) nextSteps.push('Once the agent is deployed, run the tester again with --url and its public https address');
      nextSteps.push('Call the agent once with the client or platform that will use it');
    }
  }
  return {
    exitCode, matched, outdated, requiredNotRun, profileProblem, limitations, warnings, notes, nextSteps,
    outcome: ['passed', 'failed', outdated ? 'kit_outdated' : 'incomplete'][exitCode],
    summary: {
      pass: count('pass'), pass_limited: count('pass_limited'), fail: entries.filter((e) => e.state === 'fail' && e.required).length,
      warnings: warnings.length, notes: notes.length, not_run: count('not_run'), not_applicable: count('not_applicable'),
    },
    profileId,
  };
}

export function printSummary(out, S, r) {
  const { platform } = S;
  const s = r.summary;
  out('');
  out('Not checked:');
  for (const l of r.limitations) out(`  - ${l}`);
  out('');
  out(`${s.pass} passed, ${s.pass_limited ? `${s.pass_limited} passed with limits, ` : ''}${s.fail} failed, ${plural(s.warnings, 'warning')}, ${plural(s.notes, 'note')}, ${s.not_run} not run, ${s.not_applicable} not applicable.`);
  if (r.exitCode === 1) {
    out('Required checks failed. Fix the FAIL lines above.');
    if (S.ctx.limitSeen) out(LIMIT_SEEN(S.ctx));
    return;
  }
  if (r.exitCode === 2) {
    if (r.outdated) out('This kit is outdated for the published profile. Update the kit, then run it again.');
    if (r.requiredNotRun) out('Incomplete. Some required checks did not run. See the NOT RUN lines above.');
    if (r.profileProblem) out(`Incomplete. The published profile could not be read (${S.ctx.safe(r.profileProblem, 200)}). Check the address of --profile-url and the network, or leave the option out to use the bundled copy.`);
    return;
  }
  if (platform) {
    out(`Local checks passed. ${platform.name} compatibility is not confirmed.`);
    if (r.matched) out(`These checks follow the published profile ${r.profileId}. Registering the agent is still the real test.`);
    out('Next steps to confirm it:');
  } else {
    out('All required checks passed. The agent follows A2A 1.0 as far as this tester can see.');
    out('Next steps:');
  }
  for (const n of r.nextSteps) out(`  - ${n}`);
}

export function reportObject(S, entries, r, { doc, source, publishedStatus, outdatedReasons, profileProblem, runToken }) {
  const { ctx, base, platform } = S;
  const connect = ctx.connect;
  return {
    tool: 'a2a-kit verify', kitVersion: KIT_VERSION, generatedAt: new Date().toISOString(), exitCode: r.exitCode, outcome: r.outcome,
    kitOutdated: r.outdated, kitOutdatedReasons: outdatedReasons.map((x) => ctx.safe(x, 300)),
    platformCompatibility: platform ? (r.matched ? 'profile_matched' : 'not_confirmed') : null,
    profile: { id: r.profileId, source, bundledStatus: r.profileId === DEFAULT_PROFILE_ID ? null : doc.status, publishedStatus, problem: profileProblem ? ctx.safe(profileProblem, 300) : null },
    target: { origin: base.origin, cardUrl: S.cardUrl ? ctx.safe(S.cardUrl, 300) : null, connectedTo: connect ? connect.to.origin : null, ...(connect ? { connection: connectedText(ctx, ctx.safe(base.origin, 100)) } : {}) },
    agent: isObj(S.card) ? { name: ctx.safe(S.card.name, 100), version: ctx.safe(S.card.version, 40) } : null,
    limits: {
      ...(platform ? { syncLimitSeconds: ctx.limits.syncLimitSeconds } : { taskSeconds: ctx.taskSeconds }),
      ...(ctx.perMinute ? { messagesPerMinute: ctx.perMinute } : {}),
      requestTimeoutSeconds: ctx.reqMs / 1000, runSeconds: ctx.runSeconds, maxReplyBytes: ctx.limits.maxReplyBytes, bigBodyBytes: ctx.limits.bigBodyBytes,
    },
    sideEffectsAllowed: S.opts.allowSideEffects, scenarioFile: S.scenarioFileGiven,
    notApplicable: Object.fromEntries(Object.entries(S.notApplicable).map(([k, v]) => [k, ctx.safe(v, 300)])),
    runToken, noSideEffects: S.noSideEffects ? ctx.safe(S.noSideEffects, 300) : null,
    limitations: r.limitations, warnings: r.warnings, notes: r.notes, nextSteps: r.nextSteps, summary: r.summary, checks: entries,
  };
}
