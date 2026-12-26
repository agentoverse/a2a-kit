// The rules of one platform, Agentoverse. They run only with --profile agentoverse-1 or --profile-url.
// The plain A2A 1.0 profile must never need this file: `S.platform` is then null.

import { isObj } from './text.mjs';
import { schemeFormProblems, schemeKind, schemesOf } from './card.mjs';
import { fail, pass } from './results.mjs';

export const PROFILE_ID = 'agentoverse-1';
export const TASK_TRANSPORT = 'urn:agentoverse:extensions:task-transport:v1';
export const NON_INTERACTIVE_KEY = 'agentoverse.non_interactive';
// Where Agentoverse publishes the profile document. The kit has not called it.
export const PUBLISHED_PROFILE_URL = 'https://api.agentoverse.com/api/Features/a2a-profiles';

// ---------------------------------------------------------------- task transport

function transportExtension(card) {
  const ext = isObj(card) && isObj(card.capabilities) ? card.capabilities.extensions : undefined;
  return Array.isArray(ext) ? ext.find((e) => isObj(e) && e.uri === TASK_TRANSPORT) : undefined;
}

// The step budget of the card (from rawNumbers): a whole number from 1 to 1500, written without a point. Else the default
// counts, and `ignored` is what the card says in its place.
function taskBudget(rawCard, limits) {
  const e = transportExtension(rawCard);
  const v = e && isObj(e.params) ? e.params.stepBudgetSeconds : undefined;
  const written = isObj(v) && typeof v.written === 'string' ? v.written : null;
  if (written && /^\d+$/.test(written) && Number(written) >= 1 && Number(written) <= 1500) return { seconds: Math.min(Number(written), limits.taskBudgetMaxSeconds) };
  return { seconds: Math.min(limits.taskBudgetDefaultSeconds, limits.taskBudgetMaxSeconds), ...(v === undefined || v === null ? {} : { ignored: written ?? JSON.stringify(v) }) };
}

// How long a call may take. No option changes these limits.
function callLimits(rawCard, limits, reqSeconds) {
  if (transportExtension(rawCard)) {
    const budget = taskBudget(rawCard, limits).seconds;
    return {
      totalSeconds: budget + limits.taskGraceSeconds,
      totalText: `the task transport allows ${budget} seconds (the step budget) plus ${limits.taskGraceSeconds} seconds of grace`,
      submitSeconds: reqSeconds,
      submitText: 'With the task transport, return the task at once and do the work in the background',
    };
  }
  const text = `without the task transport extension a call has ${limits.syncLimitSeconds} seconds. Finish sooner, or declare the extension`;
  return { totalSeconds: limits.syncLimitSeconds, totalText: text, submitSeconds: limits.syncLimitSeconds, submitText: text };
}

// ---------------------------------------------------------------- security schemes

const SECURITY_FORM_HINT = 'Serve the card in the A2A 1.0 JSON form: each scheme has one direct key such as "httpAuthSecurityScheme": {"scheme": "Bearer"} or "apiKeySecurityScheme": {"location": "header", "name": "X-Api-Key"}, with no "$case" or "value" wrapper anywhere in the card, and do not put "internal" or "agentoverse" in a scheme name.';

// A card must not use these words in a scheme name.
const isReservedSchemeName = (name) => /internal|agentoverse/i.test(name);

// Why a card should not use this scheme, or null when it can (http, oauth2, or apiKey in a header).
function unusableSchemeReason(s) {
  const k = schemeKind(s);
  switch (k.type) {
    case 'http': case 'oauth2': return null;
    case 'apiKey': return { header: null, query: 'apiKey in a query string', cookie: 'apiKey in a cookie' }[k.location] ?? (k.location === 'header' ? null : 'apiKey without a header location');
    case 'mutualTls': return 'mutualTls';
    case 'openIdConnect': return 'openIdConnect';
    default: return 'not in the A2A 1.0 JSON form';
  }
}

// The scheme word the agent must accept for the word in its card.
export function platformSchemeWord(word) {
  const w = (word || '').trim();
  if (w === '' || w.toLowerCase() === 'bearer') return 'Bearer';
  if (w.toLowerCase() === 'basic') return 'Basic';
  return w;
}

// ---------------------------------------------------------------- checks only the platform has, or judges differently

function buildImpls(S, base) {
  const ctx = S.ctx;
  return {
    'card.interface-origin': async () => (S.iface.origin === S.base.origin
      ? pass('the interface is on the origin of the card')
      : fail(`the interface is on ${ctx.safe(S.iface.origin, 80)}, the card is on ${ctx.safe(S.base.origin, 80)}`)),

    'card.security': async () => {
      // First the problems that make a user's key unusable: a required failure.
      const blocking = schemeFormProblems(S.card, ctx);
      const fromSpec = blocking.length > 0;
      for (const name of Object.keys(schemesOf(S.card))) {
        if (isReservedSchemeName(name)) blocking.push(`the scheme name "${ctx.safe(name, 40)}" contains "internal" or "agentoverse". Such names are reserved, and users cannot store a key for them. Choose another name`);
      }
      if (blocking.length) {
        const more = blocking.length > 1 ? ` (and ${blocking.length - 1} more)` : '';
        return fail(`${blocking[0]}${more}. A user's key for such a card cannot be stored or sent, so every real run would fail. This counts as a required failure`, { blocking: true, hint: SECURITY_FORM_HINT, rule: fromSpec ? 'spec' : 'platform' });
      }
      return base.securityReferences();
    },

    // A warning in the profile. The tester counts it as required, because no user can then use a key with the agent.
    'card.auth-scheme': async () => {
      const declared = Object.entries(schemesOf(S.card));
      const unusable = declared.filter(([name]) => !isReservedSchemeName(name)).map(([name, s]) => [name, unusableSchemeReason(s)]).filter(([, r]) => r !== null)
        .slice(0, 5).map(([name, reason]) => `${name}: ${reason}`);
      if (unusable.length === 0) return pass(declared.length ? 'every scheme can carry a user\'s key in a header' : 'the card declares no security scheme');
      return fail(`unusable_scheme: ${ctx.safe(unusable.join('; '), 300)}. Users cannot store a key for such a scheme, so the agent would never get one. The tester counts it as a required failure`, { blocking: true });
    },

    'card.task-transport': async () => {
      if (!transportExtension(S.rawCard)) return fail(`the extension is not declared. The platform then gives each call a deadline of ${ctx.limits.syncLimitSeconds} seconds. Declare it if the work can take longer`);
      const { seconds, ignored } = taskBudget(S.rawCard, ctx.limits);
      if (ignored === undefined) return pass(`the task transport extension is declared; the step budget is ${seconds} seconds`);
      const n = Number(ignored);
      const what = `the card has "stepBudgetSeconds": ${ctx.safe(ignored, 40)}. ${S.platform.name} reads only a whole number from 1 to 1500, written without a point`;
      if (n === seconds) return pass(`the task transport extension is declared; the step budget is ${seconds} seconds`, { warning: `${what}. It ignores this one, and its default happens to be the same. Write ${seconds}` });
      return fail(`${what}. It ignores this one, and stops the work after ${seconds} seconds${Number.isInteger(n) && n >= 1 && n <= 1500 ? `. Write ${n}` : ''}`, {
        blocking: true, escalated: 'The platform does not require a step budget. But this card names one that the platform ignores, so longer work would be stopped',
        hint: 'Write the number as an integer in the JSON that the agent serves, such as 900. A library that builds the card may add the point (protobuf writes every number in params as 900.0): look at the card with curl, not at your code.',
      });
    },
  };
}

export const PLATFORM = {
  id: PROFILE_ID,
  name: 'Agentoverse',
  nonInteractiveKey: NON_INTERACTIVE_KEY,
  schemeWord: platformSchemeWord,
  callLimits,
  buildImpls,
  kindFieldProblem: 'the answer has a "kind" field, which is left over from the 0.3 form. An answer for Agentoverse must not have it. Remove it',
  // How the kit's own checks differ for this platform.
  checks: {
    'auth.scheme-case': {
      origin: 'platform', severity: 'error', title: 'Agent accepts the auth scheme word that Agentoverse sends',
      hint: 'Compare the scheme word of the Authorization header without regard to case (RFC 7235). For a card scheme "bearer" (in any case) Agentoverse sends "Authorization: Bearer <key>", for "basic" it sends "Basic", and any other word exactly as the card writes it.',
    },
    'kit.non-interactive': {
      origin: 'platform', severity: 'error',
      hint: 'When the request metadata says agentoverse.non_interactive is true, fail or use a safe default. Never return input-required.',
    },
    'kit.time-limit': {
      origin: 'platform',
      hint: 'Return a task at once and finish the work in the background. Without the task transport extension the call must be final within 205 seconds; for longer work declare the extension with a step budget.',
    },
  },
  limitations: ['The agent was not called by the platform. Only registration and the platform preflight can confirm compatibility'],
};

