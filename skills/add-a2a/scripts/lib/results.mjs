// What a check returns. Extra fields: note (a limitation), warning, warnings, hint, and rule: 'spec' | 'platform' | 'kit'
// when the broken rule has another origin than the check itself.

export const pass = (message, extra) => ({ state: 'pass', message, ...extra });
export const fail = (message, extra) => ({ state: 'fail', message, ...extra });
export const notRun = (message, extra) => ({ state: 'not_run', message, ...extra });
export const notApplicable = (message, extra) => ({ state: 'not_applicable', message, ...extra });
// A required check that passed only part of what it normally proves. It does not fail the run, and the
// report lists what was left out under `limitations`.
export const passLimited = (message, extra) => ({ state: 'pass_limited', message, ...extra });
export const OK_STATES = new Set(['pass', 'pass_limited', 'not_applicable']);
