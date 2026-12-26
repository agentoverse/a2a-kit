// The command line: options, addresses and credentials.

import fs from 'node:fs';
import { UsageError } from './constants.mjs';
import { escapeUnsafe } from './text.mjs';

export const USAGE = `Usage: node verify.mjs --url <base URL> [options]

What to test
  --url <url>                    Base URL of the agent
  --card-url <url>               Address of the agent card, when it is not at the usual place
  --scenarios <file.json>        Scenario file (see the skill references)
  --allow-side-effects           Run scenarios that change something (needs a testAccount in the scenario)
  --report <file.json>           Write a JSON report
  --work-count <local http url>  An address on this computer, outside the agent, that answers with a number that grows with
                                 the agent's work, such as its model calls. Shows whether a cancel stops the work

Which rules
  --profile <id>                 a2a-1.0 (default, plain A2A 1.0) or agentoverse-1 (also the rules of that platform)
  --profile-url <url>            Read the published profile of agentoverse-1 instead of the bundled copy

Credentials (each repeatable; the value is never printed)
  --header-file "Name=path"      Send header Name with the value stored in a file
  --header-env "Name=ENV"        Send header Name with the value of environment variable ENV
  --query-file "name=path"       Send the query parameter name with the value stored in a file
  --query-env "name=ENV"         Send the query parameter name with the value of environment variable ENV
  --other-header-file "Name=path"
  --other-header-env "Name=ENV"  Credential of a second caller, to test that callers cannot reach each other's tasks

Limits
  --task-seconds <1-7200>        Time for one message until its final answer (default 300; not with agentoverse-1)
  --timeout-seconds <1-600>      Time for one request that should be answered at once (default 30)
  --run-seconds <1-86400>        No new check starts after this time (default 1800)
  --max-reply-mb <1-100>         Largest reply that is read (default 10)
  --messages-per-minute <1-1000> Send no more messages than this in a minute, for an agent with a limit of its own
  --big-body-mb <1-50>           Size of the oversized request that the agent must refuse or survive (default 5)

Connection
  --connect-to <local url>       Send every request for the --url origin to this address on this computer
                                 (for a container started with a placeholder https public URL)
  --allow-origin <origin>        Another origin that may be called and receive the credentials (repeatable)
  --allow-insecure-http <origin> Allow plain http to this private address, for example http://192.168.1.20:8080
                                 (repeatable). Credentials then travel unencrypted.
  --extension <uri>              Send this URI in the A2A-Extensions header (repeatable)

  --version                      Print the version
  --help                         Print this text

Exit codes: 0 all required checks passed, 1 a required check failed,
2 incomplete (a required check did not run, the published profile could not be read, or the kit is outdated),
3 bad usage.`;

const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'content-type', 'connection', 'transfer-encoding', 'a2a-version', 'a2a-extensions', 'accept',
  'accept-encoding', 'user-agent', 'upgrade', 'te', 'trailer', 'expect',
]);

const TEXT = { '--url': 'url', '--card-url': 'cardUrl', '--scenarios': 'scenarios', '--report': 'report', '--profile': 'profile', '--profile-url': 'profileUrl', '--connect-to': 'connectTo', '--work-count': 'workCount' };
const LISTS = {
  '--header-env': 'headerEnv', '--header-file': 'headerFile', '--query-env': 'queryEnv', '--query-file': 'queryFile',
  '--other-header-env': 'otherHeaderEnv', '--other-header-file': 'otherHeaderFile',
  '--allow-origin': 'allowOrigin', '--allow-insecure-http': 'allowInsecureHttp', '--extension': 'extensions',
};
const NUMBERS = {
  '--timeout-seconds': ['timeoutSeconds', 600], '--task-seconds': ['taskSeconds', 7200], '--run-seconds': ['runSeconds', 86400],
  '--max-reply-mb': ['maxReplyMb', 100], '--big-body-mb': ['bigBodyMb', 50], '--messages-per-minute': ['perMinute', 1000],
};
const FLAGS = { '--allow-side-effects': 'allowSideEffects', '--help': 'help', '--version': 'version' };

export function parseArgs(argv) {
  const o = {};
  for (const k of Object.values(TEXT)) o[k] = null;
  for (const k of Object.values(LISTS)) o[k] = [];
  for (const [k] of Object.values(NUMBERS)) o[k] = null;
  for (const k of Object.values(FLAGS)) o[k] = false;
  const known = (table, a) => Object.prototype.hasOwnProperty.call(table, a);
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let v;
    if (typeof a !== 'string') throw new UsageError('bad argument');
    if (a === '-h') a = '--help';
    if (a.startsWith('--') && a.includes('=')) {
      v = a.slice(a.indexOf('=') + 1);
      a = a.slice(0, a.indexOf('='));
    }
    if (known(FLAGS, a)) {
      if (v !== undefined) throw new UsageError(`${a} takes no value`);
      o[FLAGS[a]] = true;
      continue;
    }
    if (!known(TEXT, a) && !known(LISTS, a) && !known(NUMBERS, a)) throw new UsageError(`unknown option ${escapeUnsafe(a.slice(0, 40))}`);
    if (v === undefined) {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      v = argv[++i];
    }
    if (v === '') throw new UsageError(`${a} needs a value`);
    if (known(LISTS, a)) o[LISTS[a]].push(v);
    else if (known(TEXT, a)) {
      if (o[TEXT[a]] !== null) throw new UsageError(`${a} can be given once`);
      o[TEXT[a]] = v;
    } else {
      const [key, max] = NUMBERS[a];
      if (!/^\d{1,5}$/.test(v) || Number(v) < 1 || Number(v) > max) throw new UsageError(`${a} must be a whole number from 1 to ${max}`);
      o[key] = Number(v);
    }
  }
  return o;
}

// ---------------------------------------------------------------- addresses

const bareHost = (h) => h.replace(/^\[|\]$/g, '').toLowerCase();
export const isLoopbackHost = (h) => {
  const x = bareHost(h);
  return x === 'localhost' || x === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(x);
};

// insecure: the origins given with --allow-insecure-http.
export const schemeOk = (u, insecure) => u.protocol === 'https:' || (u.protocol === 'http:' && (isLoopbackHost(u.hostname) || !!(insecure && insecure.has(u.origin))));

// http://localhost:8080 and http://127.0.0.1:8080 are the same place: this computer, the same port.
export function sameOrigin(a, b) {
  if (a === b) return true;
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.protocol === y.protocol && x.port === y.port && isLoopbackHost(x.hostname) && isLoopbackHost(y.hostname);
  } catch { return false; }
}

export function parseBaseUrl(text, label, { allowPath, allowQuery = false, insecure }) {
  let u;
  try { u = new URL(text); } catch { throw new UsageError(`${label} is not a valid URL`); }
  if (!schemeOk(u, insecure)) {
    throw new UsageError(u.protocol === 'http:'
      ? `${label} must use https. Plain http is allowed for this computer, and for a private address that you name with --allow-insecure-http ${escapeUnsafe(u.origin.slice(0, 80))}`
      : `${label} must be an https address`);
  }
  if (u.username || u.password) throw new UsageError(`${label} must not contain a user name or password. Use --header-file or --header-env`);
  if (u.hash || (u.search && !allowQuery)) throw new UsageError(`${label} must not contain a query or a fragment`);
  if (!allowPath && u.pathname !== '/') throw new UsageError(`${label} must be an origin without a path`);
  return u;
}

// Private networks only: 10/8, 172.16/12, 192.168/16, 100.64/10, IPv6 fc00::/7, and names that cannot be public.
export function isPrivateHost(h) {
  const x = bareHost(h);
  const m = x.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (x.includes(':')) return /^f[cd]/.test(x);
  return !x.includes('.') || /\.(local|internal|lan|home\.arpa|test|localhost)$/.test(x);
}

export function parseInsecureOrigins(list) {
  const out = new Set();
  for (const text of list) {
    let u;
    try { u = new URL(text); } catch { throw new UsageError('--allow-insecure-http is not a valid URL'); }
    if (u.protocol !== 'http:' || u.pathname !== '/' || u.search || u.hash || u.username || u.password) throw new UsageError('--allow-insecure-http must be an origin such as http://192.168.1.20:8080');
    if (!isPrivateHost(u.hostname) && !isLoopbackHost(u.hostname)) throw new UsageError('--allow-insecure-http is only for private addresses (such as 192.168.1.20, a container name, or host.docker.internal). Use https for a public address');
    out.add(u.origin);
  }
  return out;
}

// --work-count: only a plain address on this computer, and never the agent itself. The scenario file cannot name one.
export function parseWorkCount(text, agentOrigins) {
  let u;
  try { u = new URL(text); } catch { throw new UsageError('--work-count is not a valid URL'); }
  if (u.protocol !== 'http:' || !isLoopbackHost(u.hostname)) throw new UsageError('--work-count must be an http address on this computer (127.0.0.1, ::1 or localhost)');
  if (u.username || u.password || u.hash) throw new UsageError('--work-count must not contain a user name, a password or a fragment');
  if (agentOrigins.some((o) => sameOrigin(o, u.origin))) throw new UsageError('--work-count must not be the agent itself. Count outside it, for example in a stand-in for the model');
  return u.href;
}

// ---------------------------------------------------------------- credentials

const MAX_SECRET_FILE_BYTES = 16 * 1024;

function checkedValue(value, where) {
  if (!/^[\t\x20-\x7e]+$/.test(value)) throw new UsageError(`the value in ${where} is not a valid header value`);
  if (value.length < 8) throw new UsageError(`the value in ${where} is shorter than 8 characters, which is too short to be a credential and too short to hide safely`);
  if (value.length > 8192) throw new UsageError(`the value in ${where} is too long`);
  return value;
}

function readSecretFile(file, option) {
  const shown = `the file ${escapeUnsafe(file.slice(0, 200))}`;
  let text;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) throw new UsageError(`${option}: ${shown} is not a file`);
    if (st.size > MAX_SECRET_FILE_BYTES) throw new UsageError(`${option}: ${shown} is too large for a credential`);
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError(`${option}: ${shown} cannot be read`);
  }
  const value = text.replace(/^\ufeff/, '').trim();
  if (value === '') throw new UsageError(`${option}: ${shown} is empty`);
  return checkedValue(value, shown);
}

// Each credential is { name, value, in: 'header' | 'query' }.
function collect(sources, env) {
  const creds = [];
  const seen = new Set();
  for (const { option, list, from, place } of sources) {
    for (const spec of list) {
      const eq = spec.indexOf('=');
      const name = eq > 0 ? spec.slice(0, eq) : '';
      const ref = eq > 0 ? spec.slice(eq + 1) : '';
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || ref === '' || (from === 'env' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref))) {
        throw new UsageError(`${option} must look like ${from === 'env' ? '"Name=ENV_NAME"' : '"Name=path/to/file"'}`);
      }
      const key = place === 'header' ? name.toLowerCase() : name;
      if (place === 'header' && FORBIDDEN_HEADERS.has(key)) throw new UsageError(`header ${name} cannot be set with ${option}`);
      if (seen.has(`${place} ${key}`)) throw new UsageError(`${place === 'header' ? 'header' : 'query parameter'} ${name} is given twice`);
      seen.add(`${place} ${key}`);
      let value;
      if (from === 'file') value = readSecretFile(ref, option);
      else {
        const envName = ref;
        value = env[envName];
        if (value === undefined || value === '') throw new UsageError(`environment variable ${envName} is not set or is empty`);
        checkedValue(value, envName);
      }
      creds.push({ name: key, value, in: place });
    }
  }
  return creds;
}

export function buildCredentials(o, env) {
  return collect([
    { option: '--header-env', list: o.headerEnv, from: 'env', place: 'header' },
    { option: '--header-file', list: o.headerFile, from: 'file', place: 'header' },
    { option: '--query-env', list: o.queryEnv, from: 'env', place: 'query' },
    { option: '--query-file', list: o.queryFile, from: 'file', place: 'query' },
  ], env);
}

export function buildOtherCredentials(o, env, own) {
  const other = collect([
    { option: '--other-header-env', list: o.otherHeaderEnv, from: 'env', place: 'header' },
    { option: '--other-header-file', list: o.otherHeaderFile, from: 'file', place: 'header' },
  ], env);
  if (other.length === 0) return null;
  if (own.length === 0) throw new UsageError('--other-header-file and --other-header-env need the credential of the first caller too (--header-file or --header-env)');
  if (other.every((c) => own.some((x) => x.in === c.in && x.name === c.name && x.value === c.value))) throw new UsageError('the second credential is the same as the first. Use the credential of a different caller');
  return other;
}
