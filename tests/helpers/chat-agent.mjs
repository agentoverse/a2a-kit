// A second fake agent: a chat agent with real tasks that run in the background, conversations, files, streaming,
// callers and a body limit. Correct by default, and unusual where an option says so. `bad` names one defect.
// It listens on 127.0.0.1 only and is stopped by close().

import http from 'node:http';
import { randomUUID } from 'node:crypto';

const FINAL = ['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED'];
const STOP = [...FINAL, 'TASK_STATE_INPUT_REQUIRED'];

export async function startChat(opts = {}) {
  const o = {
    bad: null, workMs: 20, slowMs: 60, messageOnly: false, streaming: false, cardPath: '/.well-known/agent-card.json',
    // users: { credential: name }. The credential is the whole header value, or the query value.
    users: null, header: 'authorization', query: null, schemes: null, requirements: null,
    refuse: (send) => send(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' }),
    bodyLimit: 100000, tooLarge: (send) => send(413, { error: 'too large' }),
    cancelMs: 0, queueMs: 0, purge: false, uuidOnly: false, nullIds: false, card: {}, mangle: (x) => x, headers: {}, extension: null, prefix: '',
    // Correct ways to behave that differ from agent to agent:
    empty: 'help', // an empty message: 'help', 'rejected', or an error code
    blank: 'ask', // an empty answer to a question: 'ask' again, an error code (the question stays), 'refused' (the task ends), or 'counts' as an answer
    file: 'read', // a file: 'read', 'says' that it was not read, 'rejected', or an error code
    running: -32004, // a new message to a running task: an error code, or 'join' (both are answered)
    serial: false, // one turn at a time in a conversation; the next one waits
    busy: null, // an error code for a second message in a conversation that is still working
    cancelAnswerMs: 0, // how long CancelTask itself takes
    foreverMs: 60000, // how long the job "forever" takes
    id: (x) => x, // what the agent does to the id of a request
    parts: 'all', // two text parts: 'all' are answered, 'joined' into one text the agent does not understand, or an error code
    prefers: null, // the one answer to a message with two requests
    names: false, // the answer to the first of two requests, with a word about the second
    hangUp: 'goes on', // the caller closes the connection of a plain send: the work 'goes on', or the task 'ends' and says so
    stillBusy: null, // an error code for a repeat of a message that is still running
    question: 'serves', // while a question is open: 'serves' others, or an error code for them
    sameTalk: 'new', // a message without a taskId in a conversation with an open question: a 'new' task, or it 'closes' the question
    plainLimitMs: 0, // how long a plain send waits at most
    firstMs: 0, // lost-turn: how much longer the turn takes that found the conversation idle
    places: 'artifact', // where the answer of a completed task is: 'artifact', 'status', 'both', or 'pieces' (both, the artifact in several parts)
    counts: false, // every answer says how many messages the conversation holds
    approves: false, // asks before it answers any message; "yes" is the only approval
    oneAtATime: false, // all conversations share one place to work
    limit: 0, busyAs: -32004, // how many tasks run at once; the next message gets this error code or 'rejected' or 'failed'
    afterBreak: 'goes on', // the conversation after a cancel or a failure: 'goes on', or is 'closed' and says so
    noteAfterBreak: null, // a text that the answers after a cancel or a failure end with
    failsAgain: false, // the message that failed stays in the conversation and makes every later one fail too
    unknownName: null, // the state of the answer to "what is my name?" when the agent does not know
    remembers: 'conversation', // what a caller said is known in this 'conversation', or to this 'caller' everywhere
    lateEffect: null, // what a cancelled task writes all the same
    echo: false, // the answer to any other text repeats it
    hello: null, // the greeting: 'asks' a question first; for a caller who cannot answer it 'fails', gives a 'help' text, or asks 'anyway'
    helloMs: 0, // the greeting takes this long, and counts as work (see counter)
    asksWith: 'Which colour?', failsWith: 'I cannot do that',
    oneRule: false, // only the first line that fits a rule is answered, in words that change
    maxText: Infinity, // a longer message breaks it
    rate: null, // { n, ms }: takes n messages in ms, and refuses the next ones
    wording: null, // a function that changes each text of an answer, as a model words it anew
    counter: null, stepMs: 30, // { n }: grows with every step of the job "forever", as model calls would
    ...opts,
  };
  const bad = (x) => o.bad === x;
  const log = [];
  const tasks = new Map();
  const seen = new Map();
  const names = new Map(); // conversation -> what the caller said about themselves
  const active = new Map(); // conversation -> its newest task
  const refused = new Set(); // retry-hangs: messageIds of refused requests, never cleaned up
  const poisoned = new Set(); // hang-up-poisons: messageIds of calls whose caller hung up
  const timers = new Set();
  const effects = [];
  const taken = []; // rate: when the last messages came
  const dropped = new Map(); // conversation -> the message that was cancelled there
  const said = new Map(); // conversation -> how many messages of the caller it holds
  const broken = new Set(); // conversations in which a task was cancelled or failed
  let place = Promise.resolve(); // oneAtATime
  let failedIn = null; // failsAgain
  let stuck = false; // blocks-together
  let newest = null; // mixes-conversations: the answer to the newest message of anybody
  let origin = '';
  let variant = 0;
  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
  const now = () => new Date().toISOString();

  const card = () => ({
    name: 'Chat Agent', description: 'Talks.', version: '2.0.0',
    supportedInterfaces: [{ url: `${origin}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: o.streaming },
    ...(o.schemes ? { securitySchemes: o.schemes, securityRequirements: o.requirements || [{ schemes: Object.fromEntries(Object.keys(o.schemes).map((k) => [k, { list: [] }])) }] } : {}),
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
    skills: [{ id: 'chat', name: 'Chat', description: 'Talks', tags: ['chat'] }],
    ...(typeof o.card === 'function' ? o.card(origin) : o.card),
  });

  // What the agent says: { state?, text?, parts?, ms? }
  function think(message, contextId, owner) {
    const cancelled = dropped.get(contextId);
    dropped.delete(contextId);
    if (cancelled) cancelled.again = true;
    if (cancelled && bad('answers-cancelled')) return answer(cancelled, contextId, owner);
    const r = message.quiet && !bad('ignores-quiet') ? unattended(answer(message, contextId, owner)) : answer(message, contextId, owner);
    if (cancelled && bad('answers-both')) return { ...r, text: `${answer(cancelled, contextId, owner).text}\n${r.text}` };
    if (o.wording && r.text) return { ...r, text: o.wording(r.text) };
    if (o.approves && r.state !== 'TASK_STATE_FAILED' && r.state !== 'TASK_STATE_INPUT_REQUIRED') return { state: 'TASK_STATE_INPUT_REQUIRED', text: 'Approve?', approve: () => answer(message, contextId, owner, true) };
    return r;
  }
  // Nobody can answer a question.
  const unattended = (r) => (r.state !== 'TASK_STATE_INPUT_REQUIRED' ? r : r.quiet || { state: 'TASK_STATE_FAILED', text: `Nobody can answer: ${r.text}` });
  function answer(message, contextId, owner, really = !o.approves) {
    const texts = message.parts.filter((p) => p.text && p.text.trim()).map((p) => p.text.trim());
    const line = o.oneRule && texts.join('\n').split('\n').find((x) => /^(capital of|two plus)/.test(x));
    if (line) return { text: /^two/.test(line) ? 'It is 4' : `${['Hi', 'Hey'][variant++ % 2]}, it is Paris` };
    if (texts.length > 1 && o.parts === 'all' && !bad('first-part')) return o.prefers ? { text: o.prefers } : o.names ? { text: `${answer({ parts: [{ text: texts[0] }] }, contextId, owner).text}\nAsk me later about: ${texts[1]}` } : { text: texts.map((x) => answer({ parts: [{ text: x }] }, contextId, owner).text).join('\n') };
    if (texts.join('').length > o.maxText) return { state: 'TASK_STATE_FAILED', text: 'Internal error.' };
    const text = bad('first-part') ? texts[0] || '' : texts.join(' ');
    if (o.hello && /^Hello\. This is a harmless/.test(text)) return { state: 'TASK_STATE_INPUT_REQUIRED', text: 'Run this?', quiet: o.hello === 'help' ? { text: 'I run commands. Send me one.' } : o.hello === 'anyway' ? { state: 'TASK_STATE_INPUT_REQUIRED', text: 'Run this?' } : undefined };
    if (o.helloMs && /^Hello\. This is a harmless/.test(text)) return { text: 'Hello!', ms: o.helloMs, steps: true };
    const memory = bad('global-memory') ? 'all' : bad('context-of-anybody') ? contextId : o.remembers === 'caller' ? owner : `${owner} ${contextId}`;
    const lost = bad('forgets-after-break') && broken.has(contextId);
    const file = message.parts.find((p) => p.raw);
    if (file && o.file === 'rejected') return { state: 'TASK_STATE_REJECTED', text: 'No.' };
    if (file && o.file === 'says') return { text: 'Hello! I read text only; your attachment was left out.' };
    if (file && !bad('ignores-parts')) return { text: `I got ${file.filename} with ${Buffer.from(file.raw, 'base64').length} bytes` };
    if (!text && o.empty === 'rejected') return { state: 'TASK_STATE_REJECTED', text: 'Send a text.' };
    // lost-turn: each turn reads the memory at its start and writes that copy back at its end.
    if (bad('lost-turn') && /^(my name is |Hello)/.test(text)) { const copy = /^my name is /.test(text) ? text.slice(11) : names.get(memory); return { text: `Hello, ${copy || 'you'}!`, ms: o.workMs + (active.has(contextId) && !STOP.includes(active.get(contextId).status.state) ? 0 : o.firstMs), end: () => names.set(memory, copy) }; }
    if (text === 'which seats are free?') return names.get(memory) ? { state: 'TASK_STATE_INPUT_REQUIRED', text: `Which row, ${names.get(memory)}?` } : { state: 'TASK_STATE_FAILED', text: 'I do not know your booking.' };
    if (/^my name is /.test(text)) { if (!bad('forgets') && really) names.set(memory, text.slice(11)); return { text: `Nice to meet you, ${text.slice(11)}.` }; }
    if (text === 'what is my name?') return { text: names.get(memory) && !lost ? `You are ${names.get(memory)}.` : 'I do not know your name.', ...(o.unknownName && !(names.get(memory) && !lost) ? { state: o.unknownName } : {}) };
    if (text === 'capital of France?') return { text: ['The capital is **Paris**.', 'paris, of course!', 'It is Paris\nas everyone knows'][variant++ % 3] };
    if (text === 'two plus two') return { text: 'It is 4' };
    if (text === 'impossible') return bad('fakes-success') ? { text: 'Done!' } : { state: 'TASK_STATE_FAILED', text: o.failsWith };
    if (text === 'slow') return { text: 'Slow work done', ms: o.slowMs };
    if (/^wait for /.test(text)) return { text: `You said: ${text}`, ms: message.again ? undefined : o.foreverMs, steps: true };
    if (text === 'forever') return { text: 'never', ms: o.foreverMs, steps: true };
    if (text === 'ask me') return { state: 'TASK_STATE_INPUT_REQUIRED', text: o.asksWith };
    if (text === 'draw') return { parts: [{ raw: Buffer.from('png').toString('base64'), mediaType: 'image/png', filename: 'cat.png' }, { data: { width: 64 } }] };
    // Asks for approval first; the work is done after a "yes".
    if (/^order /.test(text)) return { state: 'TASK_STATE_INPUT_REQUIRED', text: 'Approve?', then: { text: `Ordered ${text.slice(6)}`, effect: text.slice(6), ms: /forever/.test(text) ? 60000 : undefined, steps: /forever/.test(text) } };
    if (/^write /.test(text)) { if (really) effects.push(text.slice(6)); return { text: `Written ${text.slice(6)}` }; }
    if (/^read /.test(text)) return { text: `Lines: ${effects.filter((e) => e === text.slice(5)).length}` };
    return { text: o.echo && text ? `You said: ${text}` : 'Hello!' };
  }

  const agentMessage = (text, t) => ({ messageId: randomUUID(), role: 'ROLE_AGENT', contextId: t.contextId, taskId: t.id, parts: [{ text }] });
  function finish(t, r, owner) {
    if (FINAL.includes(t.status.state) || t.dead) return;
    if (bad('mixes-conversations') && t.beside && !r.state) r = { ...r, text: newest.text };
    if (r.state === 'TASK_STATE_FAILED') { broken.add(t.contextId); failedIn = t.contextId; }
    const state = r.state || 'TASK_STATE_COMPLETED';
    if (r.text && o.counts) r = { ...r, text: `${r.text} (turn ${r.count ?? t.count})` };
    if (r.text && bad('doubled') && state === 'TASK_STATE_COMPLETED') r = { ...r, text: r.text + r.text };
    if (r.effect) effects.push(r.effect);
    if (r.end) r.end();
    if (t.joined) r = { ...r, text: `${r.text}\n${t.joined}` };
    t.then = r.then;
    t.approve = r.approve;
    const done = state === 'TASK_STATE_COMPLETED';
    t.status = { state, timestamp: now(), ...(done && (o.places === 'artifact' || r.parts) ? {} : { message: agentMessage(r.text, t) }) };
    if (done && (o.places !== 'status' || r.parts)) t.artifacts = [{ artifactId: 'answer', parts: r.parts || (o.places === 'pieces' ? r.text.split(/(?= )/).map((text) => ({ text })) : [{ text: r.text }]) }];
    t.watchers.forEach((w) => w());
    void owner;
  }
  const waits = (t) => t.status.state === 'TASK_STATE_INPUT_REQUIRED';
  const busy = () => [...tasks.values()].filter((t) => ['TASK_STATE_WORKING', 'TASK_STATE_SUBMITTED'].includes(t.status.state)).length;
  // The steps of a long job. A cancel ends them, or lets the running one come to its end, or changes nothing.
  function count(t, r) {
    if (!o.counter || !r.steps) return;
    o.counter.n++;
    const step = () => {
      const over = FINAL.includes(t.status.state);
      if (over && !bad('cancel-leaves-work') && !(o.lastStep && !t.stepped)) return;
      if (over) t.stepped = true;
      o.counter.n++;
      later(o.stepMs, step);
    };
    later(o.stepMs, step);
  }
  // Starts or continues a task. Returns it at once; the work runs in the background.
  function start(message, owner) {
    let t = message.taskId ? tasks.get(message.taskId) : null;
    if (!t) {
      t = { id: o.prefix + randomUUID(), contextId: (bad('new-context-id') ? null : message.contextId) || randomUUID(), status: { state: o.queueMs ? 'TASK_STATE_SUBMITTED' : 'TASK_STATE_WORKING', timestamp: now() }, watchers: [], owner, ...(message.messageId ? { history: [message] } : {}) };
      tasks.set(t.id, t);
      const others = [...tasks.values()].some((x) => x !== t && x.contextId !== t.contextId && x.status.state === 'TASK_STATE_WORKING');
      const had = said.get(t.contextId) || 0;
      t.count = had + 1;
      if (!bad('lost-count')) said.set(t.contextId, t.count);
      let r = think(message, t.contextId, owner);
      newest = r;
      t.beside = others;
      // lost-count: each turn reads the number at its start and writes it back at its end.
      if (bad('lost-count')) r = { ...r, end: () => said.set(t.contextId, had + 1) };
      if (bad('fails-together') && others) r = { state: 'TASK_STATE_FAILED', text: '[SQLITE_ERROR] duplicate column name' };
      if (bad('blocks-together') && (stuck || (others && message.parts[0].text !== 'forever'))) { stuck = true; r = { ...r, ms: 60000 }; }
      if (broken.has(t.contextId)) {
        if (o.afterBreak === 'closed') r = { state: 'TASK_STATE_REJECTED', text: 'This conversation has ended. Start a new conversation.' };
        if (o.noteAfterBreak && r.text) r = { ...r, text: `${r.text}\n\n${o.noteAfterBreak}` };
        if (o.failsAgain && t.contextId === failedIn) r = { state: 'TASK_STATE_FAILED', text: 'I cannot do that' };
        if (bad('break-poisons')) r = { state: 'TASK_STATE_FAILED', text: 'AbortError: This operation was aborted' };
      }
      if (o.limit && busy() > o.limit && o.busyAs === 'rejected') r = { state: 'TASK_STATE_REJECTED', text: 'Too much to do.' };
      if (o.limit && busy() > o.limit && o.busyAs === 'failed') r = { state: 'TASK_STATE_FAILED', text: 'I am busy with another request. Try again later.' };
      const run = () => { if (FINAL.includes(t.status.state)) return; t.status = { state: 'TASK_STATE_WORKING', timestamp: now() }; count(t, r); later(r.ms ?? o.workMs, () => finish(t, r)); };
      const work = () => {
        // cancel-keeps-lock: a cancelled turn holds the conversation until its work would have ended.
        const old = [...tasks.values()].find((x) => x !== t && x.contextId === t.contextId && x.lockedUntil > Date.now());
        if (bad('cancel-keeps-lock') && old) later(old.lockedUntil - Date.now(), run);
        else if (o.oneAtATime) { const front = place; place = front.then(() => { run(); return settled(t); }); } else run();
        t.lockedUntil = Date.now() + (r.ms ?? o.workMs);
      };
      const front = active.get(t.contextId);
      if (front && waits(front)) {
        if (bad('question-by-context')) front.then = { state: 'TASK_STATE_INPUT_REQUIRED', text: 'Which colour?' };
        if (o.sameTalk === 'closes') { front.status = { state: 'TASK_STATE_CANCELED', timestamp: now(), message: agentMessage('You went on without an answer.', front) }; }
      }
      active.set(t.contextId, t);
      const other = [...tasks.values()].find((x) => x !== t && waits(x) && x.contextId !== t.contextId);
      if (other && bad('answers-any-question')) finish(Object.assign(other, { status: { state: 'TASK_STATE_WORKING' } }), { text: `I like ${message.parts[0].text}` });
      if (other && bad('question-blocks')) other.watchers.push(work);
      else if (o.serial && front && !STOP.includes(front.status.state)) { t.status.state = 'TASK_STATE_SUBMITTED'; t.front = front; settled(front).then(work); } else if (o.queueMs) later(o.queueMs, work); else if (o.queueMs !== null) work();
    } else {
      const next = t.approve ? (/^yes/i.test(message.parts[0].text.trim()) ? t.approve() : { text: 'Then I do nothing.' }) : t.then || { text: `I like ${message.parts[0].text}` };
      // The question stays visible until the work on the answer has begun.
      later(o.workMs, () => { t.status = { state: 'TASK_STATE_WORKING', timestamp: now() }; count(t, next); later(next.ms ?? o.workMs, () => finish(t, next)); });
      t.resumed = true;
    }
    return t;
  }
  const wire = (t) => {
    const x = JSON.parse(JSON.stringify({ id: t.id, contextId: t.contextId, status: t.status, artifacts: t.artifacts, history: t.history }));
    if (bad('no-context-id')) delete x.contextId;
    return o.mangle(x);
  };
  const settled = (t) => new Promise((resolve) => {
    const from = t.status;
    const look = () => { if (STOP.includes(t.status.state) && !(t.resumed && t.status === from)) { t.resumed = false; resolve(); } };
    t.watchers.push(look);
    if (!t.resumed) look();
  });

  async function handle(method, params, owner, send, res, id) {
    const reply = (result) => send(200, { jsonrpc: '2.0', id, result });
    const error = (code, message) => send(200, { jsonrpc: '2.0', id: o.nullIds ? null : id, error: { code, message } });
    const mine = (t) => t && (t.owner === owner || bad('shared-tasks') || bad('open-get'));
    const m = params && params.message;
    const checkMessage = () => m && Array.isArray(m.parts) && m.parts.length > 0;
    if (method === 'SendMessage') {
      if (bad('params-500') && !m) return send(500, '<html><head><title>Error</title></head><body><pre>TypeError: x is undefined<br> &nbsp; &nbsp;at handle (/srv/agent/server.js:10:5)</pre></body></html>', { 'content-type': 'text/html' });
      if (!checkMessage()) return bad('params-ok') ? reply({ task: wire(start({ parts: [{ text: 'hi' }] }, owner)) }) : send(200, { jsonrpc: '2.0', id, error: { code: -32602, message: o.paramsMessage || 'message.parts is required', ...(o.paramsData ? { data: o.paramsData } : {}) } });
      const text = m.parts.map((p) => p.text || '').join('').trim();
      Object.defineProperty(m, 'quiet', { value: !!params.metadata && params.metadata['agentoverse.non_interactive'] === true });
      if (o.rate) {
        while (taken.length && Date.now() - taken[0] > o.rate.ms) taken.shift();
        taken.push(Date.now());
        if (taken.length > o.rate.n) { const t = { id: randomUUID(), contextId: m.contextId || randomUUID(), owner, watchers: [] }; tasks.set(t.id, t); t.status = { state: 'TASK_STATE_REJECTED', timestamp: new Date().toISOString(), message: agentMessage('Too many chat requests.', t) }; return reply({ task: wire(t) }); }
      }
      if (bad('retry-hangs') && refused.has(m.messageId)) return undefined;
      if (m.taskId && !mine(tasks.get(m.taskId))) { refused.add(m.messageId); return error(-32001, 'Task not found'); }
      if (bad('empty-internal') && !text && !m.taskId) return error(-32603, 'Message.text cannot be empty');
      if (!text && !m.taskId && Number.isInteger(o.empty)) return error(o.empty, 'Send a text');
      if (Number.isInteger(o.file) && m.parts.some((p) => p.raw)) return error(o.file, 'Only text');
      if (m.taskId && !seen.has(m.messageId) && FINAL.includes(tasks.get(m.taskId).status.state)) return error(-32004, 'The task has ended');
      const now = !!(params.configuration || {}).returnImmediately;
      if (poisoned.has(m.messageId)) return error(-32603, 'context canceled');
      if (o.stillBusy && seen.has(m.messageId) && !STOP.includes(seen.get(m.messageId).status.state)) return error(o.stillBusy, 'Still working on this message');
      if (Number.isInteger(o.question) && !seen.has(m.messageId) && !m.taskId && [...tasks.values()].some(waits)) return error(o.question, 'Waiting for the answer to another question');
      if (Number.isInteger(o.parts) && m.parts.filter((p) => p.text).length > 1) return error(o.parts, 'Send one text part');
      const enough = (t) => Promise.race([settled(t), ...(o.plainLimitMs ? [new Promise((go) => later(o.plainLimitMs, go))] : [])]);
      if (seen.has(m.messageId)) {
        const t = seen.get(m.messageId);
        if (now ? bad('repeat-held') : !bad('repeat-unfinished')) await enough(t);
        return reply({ task: wire(t) });
      }
      const open = m.taskId && tasks.get(m.taskId);
      if (open && open.status.state === 'TASK_STATE_INPUT_REQUIRED' && !text) {
        if (bad('blank-internal')) return error(-32603, 'internal error');
        if (bad('blank-ends')) { open.status = { state: 'TASK_STATE_REJECTED', timestamp: new Date().toISOString() }; return reply({ task: wire(open) }); }
        if (Number.isInteger(o.blank)) return error(o.blank, 'Send a text');
        if (o.blank === 'refused') { open.status = { state: 'TASK_STATE_REJECTED', timestamp: new Date().toISOString(), message: agentMessage('Send a text.', open) }; return reply({ task: wire(open) }); }
        if (o.blank === 'ask') return reply({ task: wire(open) });
      }
      if (open && open.status.state === 'TASK_STATE_WORKING' && !bad('repeats')) {
        if (bad('answers-old')) { if (!now) await settled(open); return reply({ task: wire(open) }); }
        if (o.running !== 'join') return error(o.running, 'The task is still running');
        open.joined = answer(m, open.contextId, owner).text;
        if (!now) await settled(open);
        return reply({ task: wire(open) });
      }
      const front = active.get(m.contextId);
      if (o.busy && !m.taskId && front && !STOP.includes(front.status.state)) return error(o.busy, 'Busy with your last message');
      if (o.limit && Number.isInteger(o.busyAs) && !m.taskId && busy() >= o.limit) return error(o.busyAs, 'Too many requests at once');
      if (o.messageOnly) {
        const contextId = m.contextId || randomUUID();
        const r = think(m, contextId, owner);
        await new Promise((go) => later(r.ms ?? o.workMs, go));
        if (r.state === 'TASK_STATE_FAILED') return error(-32050, r.text);
        return reply({ message: { messageId: randomUUID(), role: 'ROLE_AGENT', contextId, parts: r.parts || [{ text: r.text }] } });
      }
      const t = start(m, owner);
      // races: remembers a message only a moment after it began to work on it.
      if (bad('races')) later(10, () => seen.set(m.messageId, t));
      else if (!bad('repeats')) seen.set(m.messageId, t);
      if (now) { if (bad('holds')) await settled(t); if (bad('lost-tasks')) tasks.delete(t.id); return reply({ task: wire(t) }); }
      if (bad('plain-send-working')) return reply({ task: wire(t) });
      res.on('close', () => {
        if (res.writableEnded) return;
        if (bad('hang-up-poisons')) poisoned.add(m.messageId);
        if (bad('hang-up-stops')) t.dead = true;
        if (bad('hang-up-forgets')) { t.dead = true; seen.delete(m.messageId); }
        if (o.hangUp === 'ends' && !STOP.includes(t.status.state)) finish(t, { state: 'TASK_STATE_CANCELED', text: 'The caller hung up.' });
      });
      await enough(t);
      return reply({ task: wire(t) });
    }
    if (method === 'SendStreamingMessage') {
      if (!o.streaming && !bad('hidden-stream')) return error(-32004, 'Streaming is not supported');
      if (bad('stream-retry-hangs') && refused.has(m.messageId)) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders(); return undefined; }
      if (m.taskId && !mine(tasks.get(m.taskId))) { refused.add(m.messageId); return error(-32001, 'Task not found'); }
      return stream(m, owner, res, id, send);
    }
    if (method === 'GetTask') {
      if (!params || !params.id) return error(-32602, 'id is required');
      if (o.uuidOnly && !new RegExp(`^${o.prefix}[0-9a-f-]{36}$`).test(params.id)) return error(-32602, 'Invalid task id format');
      const t = tasks.get(params.id);
      return mine(t) ? reply(wire(t)) : error(-32001, 'Task not found');
    }
    if (method === 'ListTasks') return reply({ tasks: [...tasks.values()].filter((t) => mine(t) || bad('lists-all')).map(wire), nextPageToken: '', pageSize: 100, totalSize: 0 });
    if (method === 'CancelTask') {
      const t = params && tasks.get(params.id);
      if (!t || (!mine(t) && !bad('cancel-by-anyone'))) return error(-32001, 'Task not found');
      if (o.notCancelable || FINAL.includes(t.status.state)) return error(-32002, 'Task cannot be cancelled');
      if (bad('stops-only-in-queue') && t.status.state === 'TASK_STATE_WORKING') return reply(wire(t));
      const stop = () => { if (o.lateEffect) effects.push(o.lateEffect); broken.add(t.contextId); if (!bad('keeps-cancelled') && t.count) said.set(t.contextId, said.get(t.contextId) - 1); if (t.history) dropped.set(t.contextId, t.history[0]); t.status = { state: 'TASK_STATE_CANCELED', timestamp: now() }; if (o.purge) tasks.delete(t.id); t.watchers.forEach((w) => w()); };
      if (bad('cancel-waits-for-turn') && t.front) await settled(t.front);
      if (o.cancelAnswerMs) await new Promise((go) => later(o.cancelAnswerMs, go));
      if (o.cancelMs) { later(o.cancelMs, stop); return reply(wire(t)); }
      stop();
      return reply(wire(t));
    }
    return error(-32601, 'Method not found');
  }

  async function stream(m, owner, res, id, send) {
    const t = start(m, owner);
    if (bad('stream-is-json')) return send(200, { jsonrpc: '2.0', id, result: { task: wire(t) } });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (result, eid = id) => res.write(`: keep-alive\r\n\r\nevent: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: eid, result })}\r\n\r\n`);
    const status = () => ({ statusUpdate: { taskId: t.id, contextId: t.contextId, status: wire(t).status } });
    if (o.messageOnly) { ev({ message: agentMessage('Hello!', t) }); return res.end(); }
    if (bad('stream-no-task')) ev(status());
    else ev({ task: wire(t) }, bad('stream-wrong-id') ? 999 : id);
    if (bad('stream-cut')) return res.end();
    await settled(t);
    // Two writes for one event: a client must put the pieces together.
    const a = JSON.stringify({ jsonrpc: '2.0', id, result: { artifactUpdate: { taskId: bad('stream-other-task') ? 'x' : t.id, contextId: t.contextId, artifact: { artifactId: 'a', parts: [{ text: 'Hello! \u2603' }] }, lastChunk: true } } });
    res.write(`data: ${a.slice(0, 30)}`);
    await new Promise((go) => later(5, go));
    res.write(`${a.slice(30)}\n\n`);
    ev(status());
    if (bad('stream-after-final')) ev(status());
    if (bad('stream-stays-open')) return undefined;
    return res.end();
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    let refused = false;
    const send = (status, body, headers = {}) => { if (res.headersSent) return; res.writeHead(status, { 'content-type': 'application/json', ...o.headers, ...headers }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    req.on('error', () => {});
    req.on('data', (c) => {
      size += c.length;
      if (size <= o.bodyLimit) chunks.push(c);
      else if (!refused) { refused = true; o.tooLarge(send, { req, res, server }); }
    });
    req.on('end', async () => {
      if (refused) return;
      const u = new URL(req.url, 'http://x');
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* answered below */ }
      log.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.method === 'GET') return u.pathname === o.cardPath ? send(200, card()) : send(404, 'not found');
      if (u.pathname !== '/rpc') return send(404, 'not found');
      let owner = 'anyone';
      if (o.users) {
        const given = o.query ? u.searchParams.get(o.query) : req.headers[o.header];
        owner = o.users[given];
        const method = body && body.method;
        if (bad('any-key') && given) owner = owner || 'guest';
        if (bad('open')) owner = owner || 'guest';
        if (bad('open-get') && method === 'GetTask') owner = owner || 'guest';
        if (bad('works-then-refuses') && !owner && method === 'SendMessage' && body.params.message) think(body.params.message, 'x', 'nobody');
        if (!owner) return o.refuse(send, body);
      }
      if (!body) {
        if (bad('json-trace')) return send(200, { detail: 'Traceback (most recent call last):\n  File "/opt/agent/main.py", line 3, in post\njson.JSONDecodeError' });
        if (bad('json-ignored')) return send(200, 'ok');
        return send(400, { error: 'bad json' });
      }
      const version = req.headers['a2a-version'] || (o.noHeaderOk ? '1.0' : '0.3');
      if (![...(o.versions || ['1.0'])].includes(version)) return send(200, { jsonrpc: '2.0', id: o.nullIds ? null : body.id, error: { code: -32009, message: 'version not supported' } });
      if (o.extension && req.headers['a2a-extensions'] !== o.extension) return send(200, { jsonrpc: '2.0', id: body.id, error: { code: -32008, message: 'extension required' } });
      return handle(body.method, body.params, owner, send, res, o.id(body.id));
    });
  });
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, url: origin, log, tasks, effects, port: server.address().port,
    calls: (method) => log.filter((l) => l.body && l.body.method === method),
    async close() {
      for (const t of timers) clearTimeout(t);
      for (const s of sockets) s.destroy();
      if (server.listening) await new Promise((r) => server.close(r));
    },
  };
}

// A number outside the agent, read over HTTP: { n, url, log }. body(n) is what it answers.
export async function withCounter(fn, { n = 0, status = 200, body = String } = {}) {
  const counter = { n, log: [] };
  const server = http.createServer((req, res) => { counter.log.push(req.headers); res.writeHead(status, { 'content-type': 'text/plain', location: '/other' }); res.end(body(counter.n)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  counter.url = `http://127.0.0.1:${server.address().port}/calls`;
  try { return await fn(counter); } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
}

// Starts the agent, runs fn, and always stops it.
export async function withChat(opts, fn) {
  const a = await startChat(opts);
  try { return await fn(a); } finally { await a.close(); }
}

const S = (...x) => x.map((s) => `TASK_STATE_${s}`);
// A scenario file for this agent. `over` replaces scenarios by id; null removes one.
export function chatDoc(over = {}, top = {}) {
  const list = {
    fail: { kind: 'failure', message: 'impossible', sideEffects: false, expect: { states: [...S('FAILED', 'REJECTED'), 'JSONRPC_ERROR'], contains: ['cannot'] } },
    ask: { kind: 'needs-input', message: 'ask me', sideEffects: false, expect: { states: S('INPUT_REQUIRED') }, followUp: { message: 'red', expect: { states: S('COMPLETED'), contains: ['red'] } } },
    stop: { kind: 'cancel', message: 'forever', sideEffects: false, expect: { states: S('CANCELED') } },
    long: { kind: 'long-running', message: 'slow', sideEffects: false, expect: { states: S('COMPLETED'), contains: ['Slow work done'] } },
    twice: { kind: 'duplicate', message: 'write {run}', sideEffects: true, testAccount: 'test', expect: { states: S('COMPLETED') },
      probe: { message: 'read {run}', expect: { states: S('COMPLETED'), contains: ['Lines: 1'] }, expectAfterNewMessageId: { states: S('COMPLETED'), contains: ['Lines: 2'] }, expectAfterConcurrent: { states: S('COMPLETED'), contains: ['Lines: 3'] } } },
    fact: { kind: 'behaviour', message: 'capital of France?', sideEffects: false, expect: { states: S('COMPLETED'), matches: ['(?i)\\bparis\\b'] } },
    ...over,
  };
  return { schemaVersion: 1, scenarios: Object.entries(list).filter(([, s]) => s).map(([id, s]) => ({ ...s, id })), ...top };
}

export const MEMORY = {
  kind: 'behaviour', sideEffects: false,
  turns: [
    { message: 'my name is Zdenka', expect: { states: S('COMPLETED'), contains: ['Zdenka'] } },
    { message: 'what is my name?', expect: { states: S('COMPLETED'), contains: ['Zdenka'] } },
  ],
  freshContext: { expect: { states: S('COMPLETED'), notContains: ['Zdenka'] } },
};
