// HTTP requests. Nothing here follows a link to another origin or decides where a credential may go.

import http from 'node:http';
import https from 'node:https';
import { KIT_VERSION } from './constants.mjs';
import { schemeOk } from './options.mjs';
import { plural } from './text.mjs';

export const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Resolves, never rejects: { status, headers, text } or { error, detail?, seconds?, status? }.
// tolerant: a server may refuse a large body and close the connection before it was read in full. What did arrive counts.
// onText: gets the text of a 200 text/event-stream reply as it arrives, with a function that ends the request.
export function httpRequest(ctx, { method, url, headers = {}, body, timeoutMs, maxBytes, tolerant = false, onText }) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { resolve({ error: 'network', detail: 'bad URL' }); return; }
    if (!schemeOk(u, ctx.insecure)) { resolve({ error: 'network', detail: 'URL scheme not allowed' }); return; }
    // --connect-to: a request for the --url origin goes to the local address instead. Everything else (the origin
    // checks, the credential rule, redirects) still works with the URL as written, the logical one.
    const to = ctx.connect && u.origin === ctx.connect.from ? ctx.connect.to : u;
    const lib = to.protocol === 'https:' ? https : http;
    let done = false;
    let timer;
    let req;
    let partial = null; // { status, headers, chunks } once the reply has begun
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    // reading: the reply itself broke off. Otherwise the request did (EPIPE), and a reply that has begun may still arrive in full.
    const broken = (detail, reading) => {
      if (partial && !reading) return;
      const text = tolerant && partial ? Buffer.concat(partial.chunks).toString('utf8') : '';
      // The status of a refusal says enough. Any other reply that broke off before its text came is no answer.
      if (tolerant && partial && (partial.status >= 400 || text)) finish({ status: partial.status, headers: partial.headers, text });
      else finish({ error: 'network', detail });
    };
    const hdrs = { 'user-agent': `a2a-kit/${KIT_VERSION}`, 'accept-encoding': 'identity', ...(ctx.httpAgent ? {} : { connection: 'close' }), ...headers };
    if (body !== undefined) hdrs['content-length'] = Buffer.byteLength(body);
    try {
      req = lib.request({
        protocol: to.protocol, hostname: to.hostname.replace(/^\[|\]$/g, ''), port: to.port || undefined,
        path: u.pathname + u.search, method, headers: hdrs, agent: (lib === http && ctx.httpAgent) || false,
      }, (res) => {
        const status = res.statusCode;
        const chunks = [];
        partial = { status, headers: res.headers, chunks };
        const cl = Number(res.headers['content-length']);
        if (Number.isFinite(cl) && cl > maxBytes) { req.destroy(); finish({ error: 'too_large', status, maxBytes }); return; }
        const live = onText && status === 200 && /^text\/event-stream\b/i.test(res.headers['content-type'] || '');
        const decoder = live ? new TextDecoder() : null;
        let total = 0;
        res.on('data', (c) => {
          if (done) return;
          total += c.length;
          ctx.bytesUsed += c.length;
          if (total > maxBytes) { req.destroy(); finish({ error: 'too_large', status, maxBytes }); return; }
          if (ctx.bytesUsed > ctx.limits.maxTotalBytes) { req.destroy(); finish({ error: 'budget', status }); return; }
          if (live) onText(decoder.decode(c, { stream: true }), () => { req.destroy(); finish({ status, headers: res.headers, stopped: true }); });
          else chunks.push(c);
        });
        res.on('end', () => finish({ status, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', () => broken('connection closed early', true));
        res.on('aborted', () => broken('connection closed early', true));
      });
    } catch (e) {
      finish({ error: 'network', detail: String(e && e.code ? e.code : 'request failed') });
      return;
    }
    timer = setTimeout(() => { finish({ error: 'timeout', seconds: timeoutMs / 1000, status: partial ? partial.status : undefined }); req.destroy(); }, timeoutMs);
    req.on('error', (e) => broken(String((e && (e.code || e.message)) || 'request failed')));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const RAISE = 'Raise the limit with --timeout-seconds if the agent needs longer';

// r.limitText: what to say about the limit, when it is not the one of --timeout-seconds.
export function describeHttpError(ctx, r, what) {
  switch (r.error) {
    case 'timeout': return `${what}: no complete answer within ${plural(r.seconds, 'second')}. ${r.limitText || RAISE}`;
    case 'too_large': return `${what}: the reply is larger than the limit of ${r.maxBytes} bytes. ${r.sizeText || 'Raise the limit with --max-reply-mb'}`;
    case 'budget': return `${what}: the total reply size of this run went over its limit`;
    case 'redirect_other_origin': return `${what}: redirected to another origin (${ctx.safe(r.detail, 80)}), which the tester never follows`;
    case 'too_many_redirects': return `${what}: more than ${ctx.limits.maxRedirects} redirects`;
    case 'bad_redirect': return `${what}: a redirect without a usable Location`;
    default: return `${what}: could not connect or the connection broke (${ctx.safe(r.detail || 'network error', 60)})`;
  }
}

// GET without credentials. Follows only same-origin redirects, at most maxRedirects times.
export async function getFollow(ctx, url, { timeoutMs, maxBytes }) {
  const origin = new URL(url).origin;
  let cur = url;
  for (let hop = 0; ; hop++) {
    const r = await httpRequest(ctx, { method: 'GET', url: cur, headers: { accept: 'application/json' }, timeoutMs, maxBytes });
    if (r.error) return { sizeText: 'A card should be small', ...r };
    if (REDIRECTS.has(r.status)) {
      const loc = r.headers.location;
      let next;
      try { next = loc ? new URL(loc, cur) : null; } catch { next = null; }
      if (!next) return { error: 'bad_redirect' };
      if (next.origin !== origin) return { error: 'redirect_other_origin', detail: next.origin };
      if (hop >= ctx.limits.maxRedirects) return { error: 'too_many_redirects' };
      cur = next.href;
      continue;
    }
    return r;
  }
}

// Reads the events of a text/event-stream reply. feed(text) returns the data of each complete event.
export function sseReader() {
  let buffer = '';
  let data = [];
  return (text) => {
    const events = [];
    buffer += text;
    for (;;) {
      const m = buffer.match(/\r\n|\n|\r(?!$)/);
      if (!m) break;
      const line = buffer.slice(0, m.index);
      buffer = buffer.slice(m.index + m[0].length);
      if (line === '') {
        if (data.length) events.push(data.join('\n'));
        data = [];
      } else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
      else if (line === 'data') data.push('');
    }
    return events;
  };
}
