// What the tester reads from an agent card.

import { isObj, isStr } from './text.mjs';

export function majorMinor(v) {
  // "1.0", " 1.0 " and "1.0.3" are version 1.0. "1", "v1.0" and "" are not versions.
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)(\.(0|[1-9]\d*))?$/);
  return m ? `${m[1]}.${m[2]}` : null;
}

export const isJsonRpc = (i) => isObj(i) && typeof i.protocolBinding === 'string' && i.protocolBinding.trim().toUpperCase() === 'JSONRPC';

// The card with every number as { written: "900.0" }. JSON.parse makes 900 of 900.0, but not every reader does.
export function rawNumbers(text) {
  const marked = text.replace(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (x) => (x[0] === '"' ? x : `{"written":"${x}"}`));
  try { return JSON.parse(marked); } catch { return null; }
}

// null means "not set" (ProtoJSON, section 5.5). Removes such fields where the card has fixed fields, and names them.
export function withoutNulls(card) {
  const names = [];
  const clean = (o, where) => {
    if (!isObj(o)) return o;
    const out = {};
    for (const [k, v] of Object.entries(o)) { if (v === null) names.push(where ? `${where}.${k}` : k); else out[k] = v; }
    return out;
  };
  const list = (v, where) => (Array.isArray(v) ? v.map((x, i) => clean(x, `${where}[${i}]`)) : v);
  const c = clean(card, '');
  if (isObj(c)) {
    c.capabilities = clean(c.capabilities, 'capabilities');
    if (c.capabilities === undefined) delete c.capabilities;
    for (const k of ['supportedInterfaces', 'skills']) if (k in c) c[k] = list(c[k], k);
  }
  return { card: c, names };
}

// ---------------------------------------------------------------- security schemes
// The A2A 1.0 JSON form of a security scheme has exactly one of these keys, in this order in the A2A proto. Some
// SDKs keep a choice ("oneof") field as {"$case": "...", "value": ...} inside, and send that form if the card object
// is serialised as it is (seen with @a2a-js/sdk 1.3.0 and JSON.stringify). A caller that reads the JSON form then
// sees a scheme of no known kind.
export const SCHEME_KEYS = ['apiKeySecurityScheme', 'httpAuthSecurityScheme', 'oauth2SecurityScheme', 'openIdConnectSecurityScheme', 'mtlsSecurityScheme'];

export const schemesOf = (card) => (isObj(card) && isObj(card.securitySchemes) ? card.securitySchemes : {});

// Paths of "$case" keys anywhere in the card (at most 3), except at the root of a security scheme
// (securitySchemes.<name>.scheme), and in the free-form params of an extension.
export function caseWrapperPaths(v, p = '', out = [], depth = 0) {
  if (out.length >= 3 || depth > 30 || /^capabilities\.extensions\[\d+\]\.params$/.test(p)) return out;
  if (Array.isArray(v)) v.forEach((x, i) => caseWrapperPaths(x, `${p}[${i}]`, out, depth + 1));
  else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (k === '$case') { if (out.length < 3 && !/^securitySchemes\.[^.]+\.scheme$/.test(p)) out.push(p || '(top level)'); } else caseWrapperPaths(x, p ? `${p}.${k}` : k, out, depth + 1);
    }
  }
  return out;
}

// The kind of a scheme: http, apiKey, oauth2, openIdConnect, mutualTls, or unknown.
export function schemeKind(s) {
  if (!isObj(s)) return { type: 'unknown' };
  const key = SCHEME_KEYS.find((k) => isObj(s[k]));
  if (!key) return { type: 'unknown' };
  const v = s[key];
  switch (key) {
    case 'httpAuthSecurityScheme': return { type: 'http', word: typeof v.scheme === 'string' ? v.scheme.trim() : '' };
    case 'oauth2SecurityScheme': return { type: 'oauth2' };
    case 'openIdConnectSecurityScheme': return { type: 'openIdConnect' };
    case 'mtlsSecurityScheme': return { type: 'mutualTls' };
    default: {
      const loc = typeof v.location === 'string' ? v.location.toLowerCase() : '';
      return { type: 'apiKey', location: ['header', 'query', 'cookie'].includes(loc) && typeof v.name === 'string' ? loc : null, name: v.name };
    }
  }
}

// Problems of the 1.0 JSON form that leave a caller unable to send a usable key. Each is a sentence.
export function schemeFormProblems(card, ctx) {
  const out = [];
  const wrapped = caseWrapperPaths(card);
  if (wrapped.length) out.push(`the card holds an SDK's internal form of a choice field ({"$case": ..., "value": ...}) at ${wrapped.map((x) => ctx.safe(x, 60)).join(', ')}. Serve the A2A 1.0 JSON form, where the chosen field is a direct key`);
  for (const [name, s] of Object.entries(schemesOf(card))) {
    const keys = isObj(s) ? SCHEME_KEYS.filter((k) => k in s) : [];
    if (keys.length > 1) out.push(`the scheme "${ctx.safe(name, 40)}" has more than one kind (${keys.join(', ')})`);
  }
  return out;
}

// The http (Authorization) schemes of a card in the JSON form, with their scheme words. A blank word means Bearer.
export const httpSchemeWords = (card) => Object.values(schemesOf(card)).map(schemeKind).filter((k) => k.type === 'http').map((k) => k.word || 'Bearer');

// What the card asks of a caller. alternatives: one list of scheme kinds for each entry of securityRequirements.
export function authOf(card) {
  const schemes = schemesOf(card);
  const reqs = isObj(card) && Array.isArray(card.securityRequirements) ? card.securityRequirements.filter(isObj) : [];
  const alternatives = reqs.map((r) => (isObj(r.schemes) ? Object.keys(r.schemes).map((n) => schemeKind(schemes[n])) : []));
  const required = alternatives.length > 0 && alternatives.every((a) => a.length > 0);
  return {
    declared: Object.keys(schemes).length > 0,
    required,
    alternatives,
    onlyMutualTls: required && alternatives.every((a) => a.every((k) => k.type === 'mutualTls')),
    needsHttp: required && alternatives.every((a) => a.some((k) => k.type === 'http')),
  };
}

// How to give the tester the credential this card asks for.
export function authHelp(card, ctx) {
  const kinds = [...authOf(card).alternatives.flat(), ...Object.values(schemesOf(card)).map(schemeKind)];
  const k = kinds.find((x) => x.type !== 'unknown' && x.type !== 'mutualTls');
  if (!k) return 'Give the tester a credential with --header-file "Header-Name=path/to/file" or --header-env "Header-Name=ENV_NAME"';
  if (k.type === 'apiKey' && k.location === 'query') return `The card wants the query parameter ${ctx.safe(k.name, 40)}: run with --query-file "${ctx.safe(k.name, 40)}=path/to/file" or --query-env "${ctx.safe(k.name, 40)}=ENV_NAME"`;
  if (k.type === 'apiKey') {
    const header = k.location === 'cookie' ? 'Cookie' : isStr(k.name) ? ctx.safe(k.name, 40) : 'Header-Name';
    return `The card wants ${k.location === 'cookie' ? `the cookie ${ctx.safe(k.name, 40)}` : `the header ${header}`}: run with --header-file "${header}=path/to/file" or --header-env "${header}=ENV_NAME"${k.location === 'cookie' ? `, where the value is "${ctx.safe(k.name, 40)}=<key>"` : ''}`;
  }
  const word = k.type === 'http' ? ctx.safe(k.word || 'Bearer', 30) : 'Bearer';
  return `The card wants an Authorization header: run with --header-file "Authorization=path/to/file" or --header-env "Authorization=ENV_NAME", where the value is "${word} <key>"`;
}
