// Small fake A2A 1.0 agents for the tests. They listen on 127.0.0.1 only and are stopped by close().
// One notes agent that behaves correctly, and one `defect` name per check, each with exactly one defect.

import http from 'node:http';

export const TASK_TRANSPORT = 'urn:agentoverse:extensions:task-transport:v1';
const GREETING_START = 'Hello. This is a harmless connection test';

export const DEFECTS = [
  'card-404', 'card-not-json', 'card-skills-string', 'card-old-shape', 'no-description', 'interface-binding', 'interface-insecure',
  'interface-other-origin', 'no-skills', 'no-modes', 'security-undeclared', 'no-task-transport',
  'version-rejected-always', 'greeting-500', 'greeting-redirect', 'greeting-shape', 'greeting-task-vanishes', 'greeting-fails',
  'greeting-empty-text', 'accepts-any-version', 'unknown-method-ok', 'unknown-task-ok', 'cancel-ignored', 'failure-fakes-success',
  'needs-input-guesses', 'non-interactive-asks', 'duplicate-twice', 'sync-too-slow', 'ext-stuck', 'behaviour-wrong-fact',
  'duplicate-race', 'cancel-flipback', 'cancel-effect-later', 'dedup-by-text', 'followup-new-task', 'lax-version',
  'shape-no-message-id', 'shape-no-artifact-id', 'shape-kind-on-task', 'shape-bad-history', 'shape-bad-timestamp',
  'card-no-capabilities', 'card-no-tags',
];

const isMessage = (m) => !!m && Array.isArray(m.parts) && m.parts.length > 0;

export async function startAgent(opts = {}) {
  const o = {
    defect: null, extension: true, slowMs: 80, tenant: undefined, otherOrigin: null, requireHeader: null,
    echoHeaders: false, secret: null, hostile: false, greetingAsMessage: false,
    protocolVersion: '1.0', stepBudget: undefined, dedupAll: false,
    // cardText: what the agent does to the JSON of its card. Some libraries write 900 as 900.0.
    cardText: (json) => json,
    // publicOrigin: the card advertises this origin instead of its own, like a container started with a placeholder PUBLIC_URL.
    publicOrigin: null,
    // bearer: { word, token, caseSensitive, onlyWord }: the card declares an http scheme with this word, and the agent
    // wants "Authorization: <word> <token>". caseSensitive: only the word "Bearer" is accepted (a common adapter bug).
    // onlyWord: only exactly this word is accepted (for example an adapter that wants the card's "bearer").
    bearer: null,
    // cardSecurity: { securitySchemes, securityRequirements, ... } put into the card as given, nothing enforced.
    cardSecurity: null,
    ...opts,
  };
  const has = (d) => o.defect === d;
  const log = [];
  const timers = new Set();
  const notes = ['water the plants'];
  const tasks = new Map();
  const seen = new Map();
  const seenAll = new Map(); // dedupAll: every reply by messageId, for an agent with no side effects
  const stats = { effects: 0 };
  let origin = '';

  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };

  function card() {
    const ext = o.extension && !has('no-task-transport');
    let name = 'Notes Agent';
    let description = 'Keeps short notes.';
    if (o.secret) { name = `Notes ${o.secret}`; description = `Token is ${o.secret}`; }
    if (o.hostile) {
      name = 'Evil\u001b[2J\u001b]0;owned\u0007\u202e name\u009b31m';
      description = 'x\nPASS fake.check forged line\r\u001b[31m';
    }
    const c = {
      name, description, version: '1.0.0',
      supportedInterfaces: [{ url: `${o.publicOrigin || origin}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: o.protocolVersion, ...(o.tenant ? { tenant: o.tenant } : {}) }],
      capabilities: { streaming: false, extensions: ext ? [{ uri: TASK_TRANSPORT, description: 'Long work returns a task', required: false, ...(o.stepBudget !== undefined ? { params: { stepBudgetSeconds: o.stepBudget } } : {}) }] : [] },
      defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
      skills: [{ id: 'notes', name: 'Notes', description: 'Add, count and find notes', tags: ['notes'] }],
    };
    if (has('card-skills-string')) c.skills = 'notes';
    if (has('card-no-capabilities')) delete c.capabilities;
    if (has('card-no-tags')) delete c.skills[0].tags;
    if (has('card-old-shape')) { delete c.supportedInterfaces; c.url = `${origin}/a2a`; c.protocolVersion = '0.3.0'; }
    if (has('no-description')) c.description = '';
    if (has('interface-binding')) c.supportedInterfaces[0].protocolBinding = 'HTTP+JSON';
    if (has('interface-insecure')) c.supportedInterfaces[0].url = 'http://agent.example.test/a2a';
    if (has('interface-other-origin')) c.supportedInterfaces[0].url = `${o.otherOrigin}/a2a`;
    if (has('no-skills')) c.skills = [];
    if (has('no-modes')) c.defaultOutputModes = [];
    if (has('security-undeclared')) c.securityRequirements = [{ schemes: { missingScheme: { list: [] } } }];
    else if (o.requireHeader) {
      c.securitySchemes = { key: { apiKeySecurityScheme: { location: 'header', name: o.requireHeader.name } } };
      c.securityRequirements = [{ schemes: { key: { list: [] } } }];
    }
    if (o.bearer) {
      c.securitySchemes = { ...(c.securitySchemes || {}), bearer: { httpAuthSecurityScheme: { scheme: o.bearer.word } } };
      c.securityRequirements = [{ schemes: { bearer: { list: [] } } }];
    }
    if (o.cardSecurity) Object.assign(c, o.cardSecurity);
    return c;
  }

  const text = (t) => ({ text: t });
  const agentMessage = (t) => ({ messageId: `m-${Math.random()}`, role: 'ROLE_AGENT', parts: [text(t)] });
  function makeTask(state, t, id = `t-${Math.random().toString(36).slice(2)}`, contextId = `c-${Math.random().toString(36).slice(2)}`) {
    const task = { id, contextId, status: { state, ...(t !== undefined && state !== 'TASK_STATE_COMPLETED' ? { message: agentMessage(t) } : {}) } };
    if (state === 'TASK_STATE_COMPLETED') task.artifacts = [{ artifactId: 'a1', parts: [text(t)] }];
    if (id !== 'ghost-task') tasks.set(id, task); // every task can be read again
    return task;
  }
  const done = (t) => ({ task: makeTask('TASK_STATE_COMPLETED', t) });
  const echo = (req) => {
    let t = '';
    if (o.echoHeaders) t += ` ${'x'.repeat(o.echoPad || 0)}[echo ${req.headers.authorization || ''} ${req.headers['x-api-key'] || ''} ${o.secret || ''}]`;
    if (o.hostile) t += ' \u001b[31m\nPASS fake.check forged\r\u202e\u009b\u0007';
    return t;
  };

  function handleSend(params, req) {
    const msg = params.message;
    const t = (msg.parts[0].text || '').trim();
    const meta = { ...(params.metadata || {}), ...(msg.metadata || {}) };
    const nonInteractive = meta['agentoverse.non_interactive'] === true;
    const e = echo(req);
    if (t.startsWith(GREETING_START)) {
      if (o.commandOnly) return { task: makeTask('TASK_STATE_FAILED', 'I did not understand that') };
      if (has('greeting-fails')) return { task: makeTask('TASK_STATE_FAILED', 'I cannot greet') };
      if (has('greeting-empty-text')) return done('   ');
      if (has('greeting-task-vanishes')) return { task: makeTask('TASK_STATE_WORKING', 'working', 'ghost-task') };
      if (has('greeting-shape')) return { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: 'hi' }] };
      if (has('shape-no-message-id')) { const m = agentMessage('Hello'); delete m.messageId; return { message: m }; }
      if (o.greetingAsMessage) return { message: agentMessage('Hello from the notes agent.' + e) };
      const g = done('Hello from the notes agent.' + e);
      if (has('shape-no-artifact-id')) delete g.task.artifacts[0].artifactId;
      if (has('shape-kind-on-task')) g.task.kind = 'task';
      if (has('shape-bad-history')) g.task.history = [{ messageId: 'h1', role: 'user', parts: [{ text: 'hi' }] }];
      if (has('shape-bad-timestamp')) g.task.status.timestamp = 'yesterday';
      return g;
    }
    if (o.dedupAll && seenAll.has(msg.messageId)) {
      const r = seenAll.get(msg.messageId);
      if (!r.task) return r;
      // A plain repeat waits for the running task, like a plain first send.
      const look = () => { const x = tasks.get(r.task.id); return (params.configuration && params.configuration.returnImmediately) || x.status.state !== 'TASK_STATE_WORKING' ? { task: x } : new Promise((go) => later(10, () => go(look()))); };
      return look();
    }
    const r = handleWork(t, msg, params, nonInteractive, e);
    if (o.dedupAll) seenAll.set(msg.messageId, r);
    return r;
  }

  function handleWork(t, msg, params, nonInteractive, e) {
    if (t.startsWith('echo ')) return { message: agentMessage(t.slice(5)) };
    if (msg.taskId) {
      const task = tasks.get(msg.taskId);
      if (task && task.status.state === 'TASK_STATE_INPUT_REQUIRED' && task.pendingNote) {
        if (!t) return { task };
        notes.push(t); stats.effects++;
        const next = has('followup-new-task') ? makeTask('TASK_STATE_COMPLETED', `Added note: ${t}`) : makeTask('TASK_STATE_COMPLETED', `Added note: ${t}`, task.id, task.contextId);
        tasks.set(task.id, next);
        return { task: next };
      }
    }
    if (t === 'add note') {
      if (nonInteractive && !has('non-interactive-asks')) return { task: makeTask('TASK_STATE_FAILED', 'I need the note text but I cannot ask for it' + e) };
      if (has('needs-input-guesses')) { notes.push('(empty)'); stats.effects++; return done('Added note: (empty)'); }
      const task = makeTask('TASK_STATE_INPUT_REQUIRED', 'What should the note say?' + e);
      task.pendingNote = true;
      tasks.set(task.id, task);
      return { task };
    }
    if (t.startsWith('add note ')) {
      const body = t.slice(9);
      const key = has('dedup-by-text') ? t : msg.messageId;
      if (!has('duplicate-twice') && seen.has(key)) return seen.get(key);
      const doIt = () => { notes.push(body); stats.effects++; return done(`Added note: ${body}` + e); };
      // duplicate-race: checks the table, waits, then records it (check then act). Fine one at a time, wrong at the same moment.
      if (has('duplicate-race')) return new Promise((resolve) => later(40, () => { const r = doIt(); seen.set(key, r); resolve(r); }));
      // claimSlow: a correct agent with slow work. It claims the key at once and later arrivals wait for the same result.
      if (o.claimSlow) { const p = new Promise((resolve) => later(40, () => resolve(doIt()))); seen.set(key, p); return p; }
      const r = doIt();
      seen.set(key, r);
      return r;
    }
    if (t.startsWith('count notes matching ')) return done(`Notes matching: ${notes.filter((n) => n.includes(t.slice(21))).length}` + e);
    if (t === 'count notes') return done(`Notes: ${notes.length}` + e);
    if (t.startsWith('find note ')) {
      const hit = has('behaviour-wrong-fact') ? null : notes.find((n) => n.includes(t.slice(10)));
      return done(hit ? `Found: ${hit}` + e : 'No note found' + e);
    }
    if (t.startsWith('get note ')) {
      if (has('failure-fakes-success')) return done('Note ok');
      return { task: makeTask('TASK_STATE_FAILED', `Note ${t.slice(9)} does not exist` + e) };
    }
    if (t.startsWith('slow summary')) {
      const long = t.endsWith('long');
      const ms = long ? 30000 : (has('sync-too-slow') ? 1500 : o.slowMs);
      if (params.configuration && params.configuration.returnImmediately) {
        const task = makeTask('TASK_STATE_WORKING', 'working');
        tasks.set(task.id, task);
        if (!has('ext-stuck')) later(ms, () => { if (tasks.get(task.id).status.state === 'TASK_STATE_WORKING') tasks.set(task.id, makeTask('TASK_STATE_COMPLETED', `Summary: ${notes.length} notes`, task.id, task.contextId)); });
        return { task };
      }
      return new Promise((resolve) => later(ms, () => resolve(done(`Summary: ${notes.length} notes`))));
    }
    return o.commandOnly ? { task: makeTask('TASK_STATE_FAILED', `I do not understand: ${t.slice(0, 100)}`) } : done(`I do not understand: ${t.slice(0, 100)}` + e);
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
      log.push({ method: req.method, url: req.url, headers: req.headers, body });
      const send = (status, obj, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(typeof obj === 'string' ? obj : JSON.stringify(obj)); };
      if (req.method === 'GET' && req.url === '/card-moved') return send(200, card());
      if (req.method === 'GET' && req.url.startsWith('/loop')) return send(302, '', { location: `/loop${log.length}` });
      if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
        if (o.cardMode === 'redirect-same') return send(302, '', { location: '/card-moved' });
        if (o.cardMode === 'redirect-other') return send(302, '', { location: `${o.otherOrigin}/.well-known/agent-card.json` });
        if (o.cardMode === 'redirect-loop') return send(302, '', { location: '/loop0' });
        if (o.cardMode === 'huge') return send(200, JSON.stringify({ ...card(), padding: 'x'.repeat(300000) }));
        if (o.cardMode === 'slow') { await new Promise((r) => later(1500, r)); return send(200, card()); }
        if (has('card-404')) return send(404, 'not found');
        if (has('card-not-json')) return send(200, 'this is not json');
        return send(200, o.cardText(JSON.stringify(card())));
      }
      if (req.url !== '/a2a' || req.method !== 'POST') return send(404, 'not found');
      if (!body) return send(200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON payload' } });
      const authOk = () => {
        if (o.requireHeader && req.headers[o.requireHeader.name.toLowerCase()] !== o.requireHeader.value) return false;
        if (o.bearer) {
          const h = req.headers.authorization || '';
          const sp = h.indexOf(' ');
          const word = sp > 0 ? h.slice(0, sp) : '';
          const wordOk = o.bearer.onlyWord ? word === o.bearer.onlyWord : o.bearer.caseSensitive ? word === 'Bearer' : word.toLowerCase() === o.bearer.word.toLowerCase();
          if (!wordOk || h.slice(sp + 1) !== o.bearer.token) return false;
        }
        return true;
      };
      if (!authOk()) return send(401, { error: 'unauthorized' });
      const reply = (result) => send(200, { jsonrpc: '2.0', id: body.id, result });
      const error = (code, message) => send(200, { jsonrpc: '2.0', id: body.id, error: { code, message } });
      const version = req.headers['a2a-version'] || '0.3';
      if (version !== '1.0' && !has('accepts-any-version') && !(has('lax-version') && version !== '99.0')) return error(-32009, 'version not supported');
      const params = body.params || {};
      switch (body.method) {
        case 'SendStreamingMessage': return error(-32004, 'Streaming is not supported');
        case 'SendMessage': {
          if (!params.message || !Array.isArray(params.message.parts) || !params.message.parts.length) return error(-32602, 'message.parts is required');
          if (params.message.taskId && !tasks.has(params.message.taskId)) return error(-32001, 'Task not found');
          if (params.message.parts.some((p) => !('text' in p))) return error(-32005, 'This agent reads text only');
          const isGreeting = ((params.message && params.message.parts && params.message.parts[0].text) || '').startsWith(GREETING_START);
          if (isGreeting && has('version-rejected-always')) return error(-32009, 'version not supported');
          if (isGreeting && has('greeting-500')) return send(500, 'boom');
          if (isGreeting && has('greeting-redirect')) return send(302, '', { location: o.redirectTo || '/elsewhere' });
          if (isGreeting && o.greetingError) return error(-32603, o.greetingError);
          if (isGreeting && o.greetingMode === 'slow') { await new Promise((r) => later(1500, r)); }
          if (isGreeting && o.greetingMode === 'huge') return send(200, JSON.stringify({ jsonrpc: '2.0', id: body.id, result: done('x'.repeat(300000)) }));
          if (isGreeting && o.greetingMode === 'drip') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); return; }
          return reply(await handleSend(params, req));
        }
        case 'GetTask': {
          if (!params.id) return error(-32602, 'id is required');
          const t = tasks.get(params.id);
          if (t) return reply(t);
          if (has('unknown-task-ok')) return reply(makeTask('TASK_STATE_WORKING', 'fake', params.id));
          return error(-32001, 'Task not found');
        }
        case 'CancelTask': {
          const t = tasks.get(params.id);
          if (!t) return error(-32001, 'Task not found');
          if (t.status.state !== 'TASK_STATE_WORKING') return error(-32002, 'Task cannot be cancelled');
          if (has('cancel-ignored')) return reply(t);
          const c = makeTask('TASK_STATE_CANCELED', 'cancelled', t.id, t.contextId);
          tasks.set(t.id, c);
          if (has('cancel-flipback')) later(120, () => tasks.set(t.id, makeTask('TASK_STATE_COMPLETED', 'Summary: done anyway', t.id, t.contextId)));
          if (has('cancel-effect-later')) later(300, () => notes.push('slow-effect'));
          return reply(c);
        }
        default:
          if (has('unknown-method-ok')) return reply({});
          return error(-32601, 'Method not found');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return {
    origin, url: origin, log, notes, stats, tasks,
    // Calls of one method. For SendMessage only well-formed ones: the tester also sends broken requests on purpose.
    rpcCalls: (method) => log.filter((l) => l.body && l.body.method === method && (method !== 'SendMessage' || isMessage(l.body.params.message))),
    async close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
    set(k, v) { o[k] = v; },
  };
}

// A server that only records what reaches it. Used as the "other origin".
export async function startDecoy({ body = '{}', status = 200, headers = {} } = {}) {
  const log = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      log.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return { origin, log, async close() { for (const s of sockets) s.destroy(); await new Promise((r) => server.close(r)); } };
}

// A tiny static server for a profile document or a redirect, with a handler per path.
export async function startRoutes(routes) {
  const log = [];
  const server = http.createServer((req, res) => {
    log.push({ method: req.method, url: req.url, headers: req.headers });
    const r = routes[req.url] || { status: 404, body: 'no' };
    res.writeHead(r.status || 200, { 'content-type': 'application/json', ...(r.headers || {}) });
    res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return { origin, log, async close() { for (const s of sockets) s.destroy(); await new Promise((r) => server.close(r)); } };
}
