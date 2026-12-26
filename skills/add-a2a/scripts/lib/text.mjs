// Text safety and small helpers. Everything that comes from an agent passes through here before it is printed.

export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
export const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const firstFew = (list) => list.slice(0, 3).join('; ');

// The words of a text with four or more letters.
export const wordsOf = (t) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []);

// C0, DEL, C1, soft hyphen, bidi and zero-width format characters, line and paragraph separators.
const UNSAFE_CHARS = '\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb';
const UNSAFE = new RegExp('[\\u0000-\\u001f' + UNSAFE_CHARS + ']', 'g');
const UNSAFE_KEEP_NL = new RegExp('[\\u0000-\\u0009\\u000b-\\u001f' + UNSAFE_CHARS + ']', 'g');

export function escapeUnsafe(s, keepNewline = false) {
  return String(s).replace(keepNewline ? UNSAFE_KEEP_NL : UNSAFE, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Any value as text. String() can throw on an object an agent sent, so objects are shown as JSON.
export function toText(v) {
  if (typeof v === 'string') return v;
  if (v === undefined) return '';
  try { return JSON.stringify(v) ?? ''; } catch { return ''; }
}

export function makeRedactor(secrets) {
  const variants = new Set();
  for (const s of secrets) {
    const parts = [s];
    // "Bearer <key>" and "session=<key>": hide the key alone too.
    for (const sep of [' ', '=']) {
      const at = s.indexOf(sep);
      if (at > 0 && s.length - at - 1 >= 8) parts.push(s.slice(at + 1));
    }
    for (const p of parts) {
      variants.add(p);
      variants.add(JSON.stringify(p).slice(1, -1));
      variants.add(encodeURIComponent(p));
      variants.add(Buffer.from(p, 'utf8').toString('base64'));
      variants.add(Buffer.from(p, 'utf8').toString('base64').replace(/=+$/, ''));
      variants.add(Buffer.from(p, 'utf8').toString('hex'));
    }
  }
  // Case does not matter: an agent may echo the secret in lower or upper case.
  const list = [...variants].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
  const re = list.length ? new RegExp(list.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi') : null;
  return (text) => (re ? String(text).replace(re, '[redacted]') : String(text));
}

// What an answer to a bad request must not show to a stranger. Returns a short name of the leak, or null.
// Every repeat has an upper bound, so that a hostile answer cannot make these patterns slow.
const LEAKS = [
  [/Traceback \(most recent call last\)|\bFile "[^"\n]{1,300}", line \d+/, 'a Python stack trace'],
  [/(?:^|\n|&nbsp;|\\n|<br>)[ \t]{0,20}at (?:[^\n<(]{1,200}\([^\n<)]{1,300}:\d+(?::\d+)?\)|(?:file:|node:|\/|[A-Za-z]:\\)[^\n<]{1,300}:\d+:\d+)/, 'a stack trace'],
  [/\bat [\w$.<>]{1,200}\([\w$]{1,100}\.(?:java|kt|scala):\d+\)|\bat [\w.<>`[\],]{1,200}\([^)\n]{0,200}\) in [^\n]{1,300}:line \d+/, 'a stack trace'],
  [/\bgoroutine \d+ \[|thread '[^'\n]{0,100}' panicked at/, 'a stack trace'],
  [/<title>[^<]{0,200}(?:Werkzeug|Debugger|Traceback|Exception|Whoops)|Werkzeug Debugger|DEBUG = True|Developer Exception Page/i, 'a debug page'],
  [/(?:^|[\s"'(=:>,[])(?:\/(?:home|Users|usr|opt|var|srv|tmp|root|private|workspace|app|code|mnt|etc)\/[^\s"'<>:]{0,300}\.[A-Za-z]{1,5}\b|[A-Za-z]:\\{1,2}[^\s"'<>:\\]{1,100}\\{1,2}[^\s"'<>:]{1,300})|\/(?:node_modules|site-packages)\//, 'a file path of the server'],
];
// All texts inside a JSON body, unescaped: an SDK may hide a trace in error.data, where its line breaks are written "\\n".
function innerTexts(text) {
  const out = [text];
  let left = 2000;
  const walk = (v, depth) => {
    if (left-- <= 0 || depth > 20) return;
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => walk(x, depth + 1));
  };
  try { walk(JSON.parse(text), 0); } catch { /* not JSON: the text itself is enough */ }
  return out;
}
export function leakIn(text) {
  const texts = innerTexts(String(text || '').slice(0, 100000));
  for (const [re, what] of LEAKS) if (texts.some((t) => re.test(t))) return what;
  return null;
}
// The same for an ordinary text of the agent, such as a question. Also a home folder counts, which names a user of the
// server. `given`: what the caller sent. A path from there is no news. Returns { what, shown? }, or null.
const SERVER_PATH = /(?:^|[\s"'`(=:>,[])((?:\/(?:home|Users)\/[^\s"'`<>:)\]]{1,300}|\/(?:usr|opt|var|srv|tmp|root|private|workspace|app|code|mnt|etc)\/[^\s"'`<>:)\]]{0,300}\.[A-Za-z]{1,5}\b|[A-Za-z]:\\[^\s"'`<>:\\]{1,100}\\[^\s"'`<>:]{1,300}))/g;
export function leakInAnswer(text, given = '') {
  const t = String(text || '').slice(0, 100000);
  for (const [re, what] of LEAKS.slice(0, -1)) if (re.test(t) && !re.test(given)) return { what };
  for (const m of t.matchAll(SERVER_PATH)) if (!given.includes(m[1].replace(/[.,;?!]+$/, ''))) return { what: 'a file path of the server', shown: m[1] };
  return null;
}

// Raw text of the parser or validation library inside an error. It names inner types, not secrets. The Python SDK
// (a2a-sdk 1.4.1) sends it on its own: error.data[0].metadata.parseError = "Failed to parse message field: ...".
const PARSER_TEXT = /"parseError"|Failed to parse \w{1,60} field|\b\d+ validation errors? for \w|errors\.pydantic\.dev|com\.fasterxml\.|System\.Text\.Json|\bjson: cannot unmarshal/;
export const parserTextIn = (text) => PARSER_TEXT.test(String(text || '').slice(0, 100000));
