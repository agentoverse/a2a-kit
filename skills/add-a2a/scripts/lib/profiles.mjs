// Which checks run, and how much each one counts.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROFILE_ID, KIT_SCHEMA_VERSION, UsageError } from './constants.mjs';
import { escapeUnsafe, has, isObj } from './text.mjs';
import { PLATFORM, PROFILE_ID } from './platform.mjs';

const FILES = { [DEFAULT_PROFILE_ID]: 'a2a-1.0.json', [PROFILE_ID]: 'agentoverse-1.json' };
const read = (name) => JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'profiles', name), 'utf8'));

const severitiesOf = (doc) => Object.fromEntries(doc.profiles[0].requirements.map((r) => [r.check, r.severity]));

// Returns { id, doc, platform, checks }. Each check: { id, group, title, hint, dependsOn, origin, spec, severity }.
// A platform profile is the platform's own list, then the kit's checks that the platform does not have.
export function loadProfile(id) {
  if (!has(FILES, id)) throw new UsageError(`--profile must be one of ${Object.keys(FILES).join(', ')}`);
  const plain = read(FILES[DEFAULT_PROFILE_ID]);
  const plainSeverity = severitiesOf(plain);
  const kit = plain.checks.map((c) => ({ ...c, severity: plainSeverity[c.id] }));
  if (id === DEFAULT_PROFILE_ID) return { id, doc: plain, platform: null, checks: kit };
  const doc = read(FILES[id]);
  const severity = severitiesOf(doc);
  return {
    id, doc, platform: PLATFORM,
    checks: [
      ...doc.checks.map((c) => ({ ...c, origin: 'platform', severity: severity[c.id] || 'info' })),
      ...kit.filter((c) => !['card', 'call'].includes(c.group)).map((c) => ({ ...c, ...(PLATFORM.checks[c.id] || {}) })),
    ],
  };
}

function derivedStatus(p, todayIso) {
  if (typeof p.retired === 'string' && p.retired <= todayIso) return 'retired';
  if (typeof p.deprecated === 'string' && p.deprecated <= todayIso) return 'deprecated';
  if (typeof p.status === 'string' && ['planned', 'active', 'deprecated', 'retired'].includes(p.status)) return p.status;
  return 'unknown';
}

// Compares a published profile document with what this kit knows. Returns { unreadable } or { reasons, severities?, status? }.
export function evaluateLiveProfile(doc, id, known, todayIso) {
  if (!isObj(doc) || !Number.isInteger(doc.schemaVersion)) return { unreadable: 'the document is not a profile document' };
  if (doc.schemaVersion > KIT_SCHEMA_VERSION) return { reasons: [`the profile document has schemaVersion ${doc.schemaVersion}, newer than the ${KIT_SCHEMA_VERSION} this kit knows`] };
  if (doc.schemaVersion < 1) return { unreadable: 'the document has an invalid schemaVersion' };
  if (!isObj(doc.a2a) || !Array.isArray(doc.a2a.supportedVersions) || !Array.isArray(doc.profiles)) return { unreadable: 'the document misses a2a.supportedVersions or profiles' };
  const reasons = [];
  const severities = {};
  let status = 'unknown';
  if (!doc.a2a.supportedVersions.includes('1.0')) reasons.push('the platform no longer lists A2A version 1.0, which is the one this kit speaks');
  const p = doc.profiles.find((x) => isObj(x) && x.id === id);
  if (!p) reasons.push(`the published document has no profile ${id}`);
  else {
    status = derivedStatus(p, todayIso);
    if (status === 'deprecated' || status === 'retired') reasons.push(`the profile ${id} is ${status}`);
    if (!Array.isArray(p.requirements)) return { unreadable: 'the profile has no requirements list' };
    for (const r of p.requirements) {
      if (!isObj(r)) continue;
      if (r.severity === 'error' && typeof r.check === 'string' && !known.has(r.check)) reasons.push(`the profile requires the check ${escapeUnsafe(r.check.slice(0, 40))}, which this kit does not implement`);
      if (['error', 'warning', 'info'].includes(r.severity)) severities[r.check] = r.severity;
    }
  }
  return { reasons, severities, status };
}
