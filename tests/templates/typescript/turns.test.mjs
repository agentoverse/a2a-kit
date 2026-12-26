// Guarantees 5 to 8: duplicates, waiting and not waiting, cancel, questions and conversations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gate, message, options, sleep, start, stateOf, textOf, until } from './support.mjs';

const TWO = { A2A_API_KEYS: 'ada:key-of-ada-1234567,ben:key-of-ben-1234567' };
/** Waits like a well-behaved agent: until the time is over or the signal comes. */
const nap = (ms, signal) => new Promise((ok, no) => {
  const timer = setTimeout(ok, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); no(signal.reason); }, { once: true });
});

test('a repeated message is done once: blocking, not blocking, streaming, at the same moment and later', options, async (t) => {
  let runs = 0;
  const g = gate();
  const a = await start(t, async (turn, { done }) => { runs++; await g.hold(turn.signal); return done(`run ${runs}`); });
  const m = message('x');
  const send = (now) => a.rpc('SendMessage', { message: { ...m, metadata: { attempt: Math.random() } }, configuration: { returnImmediately: now } });
  const waiting = Promise.all([send(false), send(false), send(false), a.stream('SendStreamingMessage', { message: m }), a.stream('SendStreamingMessage', { message: m })]);
  const now = await send(true);
  g.open();
  const [first, ...rest] = await waiting;
  const id = first.result.task.id;
  assert.equal(stateOf(first.result.task), 'COMPLETED');
  assert.equal(stateOf(now.result.task), 'WORKING');
  assert.deepEqual([now, rest[0], rest[1]].map((r) => r.result.task.id), [id, id, id]);
  assert.equal(textOf(rest[0].result.task), 'run 1');
  for (const s of rest.slice(2)) {
    assert.equal(s.events[0].task.id, id);
    assert.equal(s.events.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  }
  const later = await a.stream('SendStreamingMessage', { message: m });
  assert.deepEqual([later.events.length, later.events[0].task.id], [1, id]);
  assert.equal((await send(false)).result.task.id, id);
  assert.equal(runs, 1);
  // The same id with other content, another context or another task is an error, never the old answer.
  for (const other of [{ parts: [{ text: 'y' }] }, { contextId: 'c' }, { taskId: 't' }]) {
    assert.equal((await a.rpc('SendMessage', { message: { ...m, ...other } })).error.code, -32602);
  }
  assert.notEqual((await a.send('x')).id, id);
  assert.equal(runs, 2);
});

test('a repeat waits as it asks, whatever the first one asked', options, async (t) => {
  const g = gate();
  const a = await start(t, async (turn, { done }) => { await g.hold(turn.signal); return done('ready'); });
  const m = message('x');
  const send = (now) => a.rpc('SendMessage', { message: m, configuration: { returnImmediately: now } });
  const { task } = (await send(true)).result;
  let answered = false;
  const plain = send(false).then((r) => { answered = true; return r.result.task; });
  for (let i = 0; i < 3; i++) assert.equal(stateOf((await send(true)).result.task), 'WORKING');
  assert.equal(answered, false);
  g.open();
  const last = await plain;
  assert.deepEqual([last.id, stateOf(last)], [task.id, 'COMPLETED']);
});

test('duplicates are kept apart per caller, and a streamed first message counts too', options, async (t) => {
  let runs = 0;
  const a = await start(t, (turn, { done }) => done(`${turn.caller} ${++runs}`), { env: TWO });
  const params = { message: message('x') };
  const [ada, ben] = [a.as('key-of-ada-1234567'), a.as('key-of-ben-1234567')];
  const s = await ada.stream('SendStreamingMessage', params);
  assert.equal(textOf((await ada.rpc('SendMessage', params)).result.task), 'ada 1');
  assert.equal(textOf((await ben.rpc('SendMessage', params)).result.task), 'ben 2');
  assert.ok(s.events[0].task);
});

test('a refused message leaves no claim, also when it was streamed', options, async (t) => {
  const a = await start(t, (turn, { ask, done }) => (turn.text === 'ask' ? ask('?') : done('ok')), { card: { extensions: [{ uri: 'urn:needed', required: true }] } });
  const headers = { 'a2a-extensions': 'urn:needed' };
  const post = async (method, over, h) => (await a.post({ jsonrpc: '2.0', id: 1, method, params: { message: message('x', { messageId: 'm', ...over }) } }, h)).json;
  const task = async (text) => (await post('SendMessage', { parts: [{ text }], messageId: text }, headers)).result.task.id;
  const [ended, asked] = [await task('x'), await task('ask')];
  // The SDK itself refuses the first one, after the claim: the extension is missing.
  for (const [over, code, h] of [[{}, -32008], [{ taskId: 'none' }, -32001, headers], [{ taskId: ended }, -32004, headers], [{ taskId: asked, contextId: 'c' }, -32602, headers]]) {
    for (const method of ['SendStreamingMessage', 'SendMessage', 'SendStreamingMessage']) assert.equal((await post(method, over, h)).error.code, code);
  }
  assert.equal(stateOf((await post('SendMessage', {}, headers)).result.task), 'COMPLETED');
});

test('returnImmediately returns at once, a plain send waits', options, async (t) => {
  const g = gate();
  const a = await start(t, async (turn, { done }) => { turn.progress('half way'); await g.hold(turn.signal); return done('ready'); });
  const task = await a.send('x', { now: true });
  assert.equal(stateOf(task), 'WORKING');
  await until(async () => textOf(await a.get(task.id)) === 'half way');
  let answered = false;
  const plain = a.send('y').then((r) => { answered = true; return r; });
  await a.get(task.id);
  assert.equal(answered, false);
  g.open();
  assert.equal(textOf(await plain), 'ready');
  assert.equal(textOf(await a.until(task.id, /COMPLETED/)), 'ready');
});

test('returnImmediately is answered first, also when the handler never pauses', options, async (t) => {
  let answered;
  let response;
  const a = await start(t, (_turn, { done }) => { answered ??= response.writableEnded; return done('x'); });
  a.server.on('request', (_req, res) => { response = res; });
  const task = await a.send('x', { now: true });
  assert.equal(answered ?? true, true); // The answer was out before handle() began.
  assert.equal(stateOf(await a.until(task.id, /COMPLETED/)), 'COMPLETED');
});

test('a client that hangs up does not stop the work', options, async (t) => {
  const a = await start(t, async (turn, { done }) => {
    for (let i = 0; i < 4; i++) { turn.stream(`${i} `); await nap(80, turn.signal); }
    return done();
  });
  let id;
  await a.stream('SendStreamingMessage', { message: message('x') }, (e) => { id ??= e.task?.id; return !e.artifactUpdate; });
  const task = await a.until(id, /COMPLETED/);
  assert.equal(textOf(task), '0 1 2 3 ');
  assert.equal(task.artifacts[0].parts[0].text, '0 1 2 3 ');

  const m = message('y');
  await assert.rejects(fetch(`${a.base}/a2a`, { method: 'POST', signal: AbortSignal.timeout(100), headers: { 'content-type': 'application/json', 'a2a-version': '1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: m } }) }));
  assert.equal(stateOf((await a.rpc('SendMessage', { message: m })).result.task), 'COMPLETED');
});

test('streaming: pieces as one artifact, the whole answer in the final status', options, async (t) => {
  const a = await start(t, async (turn, { done }) => {
    for (const w of ['The ', 'full ', 'answer']) { turn.stream(w); await nap(70, turn.signal); }
    return done();
  });
  const { events } = await a.stream('SendStreamingMessage', { message: message('x') });
  assert.ok(events[0].task);
  const pieces = events.filter((e) => e.artifactUpdate).map((e) => e.artifactUpdate);
  assert.ok(pieces.length >= 3);
  assert.equal(new Set(pieces.map((p) => p.artifact.artifactId)).size, 1);
  assert.deepEqual([pieces[0].append ?? false, pieces[1].append, pieces.at(-1).lastChunk], [false, true, true]);
  assert.equal(pieces.map((p) => p.artifact.parts[0].text ?? '').join(''), 'The full answer');
  assert.equal(events.at(-1).statusUpdate.status.message.parts[0].text, 'The full answer');
  const plain = await a.send('y');
  assert.deepEqual([textOf(plain), plain.artifacts.map((x) => x.parts[0].text)], ['The full answer', ['The full answer']]);
});

test('SubscribeToTask follows a running task', options, async (t) => {
  const g = gate();
  const a = await start(t, async (turn, { done }) => { await g.hold(turn.signal); return done('ready'); });
  const task = await a.send('x', { now: true });
  const { events } = await a.stream('SubscribeToTask', { id: task.id }, () => { g.open(); });
  assert.equal(events[0].task.id, task.id);
  assert.equal(events.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED');
});

test('a subscriber that hangs up leaves nothing behind, also when the task waits for an answer', options, async (t) => {
  const a = await start(t, (turn, { ask, done }) => (turn.pending ? done('ready') : ask('?')));
  const { id } = await a.send('x');
  let listeners = 0;
  const { addEventListener: add, removeEventListener: remove } = EventTarget.prototype;
  t.after(() => Object.assign(EventTarget.prototype, { addEventListener: add, removeEventListener: remove }));
  EventTarget.prototype.addEventListener = function (type, ...rest) { if (type === 'event') listeners++; return add.call(this, type, ...rest); };
  EventTarget.prototype.removeEventListener = function (type, ...rest) { if (type === 'event') listeners--; return remove.call(this, type, ...rest); };
  await Promise.all(Array.from({ length: 5 }, () => a.stream('SubscribeToTask', { id }, () => false)));
  await until(() => listeners === 0);
  // One that stays gets the rest.
  let answer;
  const { events } = await a.stream('SubscribeToTask', { id }, () => { answer ??= a.send('y', { taskId: id }); });
  assert.equal(events.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(textOf(await answer), 'ready');
});

test('cancel stops the handler first and is the last word', options, async (t) => {
  const seen = [];
  const a = await start(t, async (turn, { done }) => {
    turn.signal.addEventListener('abort', () => { seen.push('signal'); });
    await gate().hold(turn.signal).catch(() => {});
    await sleep(120);
    seen.push('stopped');
    turn.progress('too late');
    turn.stream('too late');
    return done('too late');
  });
  const m = message('x');
  const blocked = a.rpc('SendMessage', { message: m });
  await sleep(50);
  const { id } = (await a.rpc('SendMessage', { message: m, configuration: { returnImmediately: true } })).result.task;
  const answers = await Promise.all([a.rpc('CancelTask', { id }), a.rpc('CancelTask', { id })]);
  assert.deepEqual(seen, ['signal', 'stopped']);
  for (const r of answers) assert.equal(stateOf(r.result), 'CANCELED');
  assert.equal(stateOf((await blocked).result.task), 'CANCELED');
  await sleep(50);
  const task = await a.get(id);
  assert.deepEqual([stateOf(task), task.artifacts], ['CANCELED', undefined]);
  assert.doesNotMatch(JSON.stringify(task), /too late/);
  assert.equal(stateOf((await a.rpc('CancelTask', { id })).result), 'CANCELED');
  const finished = await start(t, (_turn, { done }) => done('x'));
  assert.equal((await finished.rpc('CancelTask', { id: (await finished.send('x')).id })).error.code, -32002);
});

test('work that ignores the signal: the task ends, the log says so, the conversation waits', options, async (t) => {
  let running = 0;
  let overlap = false;
  const g = gate();
  const a = await start(t, async (turn, { done }) => { overlap ||= running++ > 0; if (turn.text === 'x') await g.hold(); running--; return done('x'); });
  const task = await a.send('x', { now: true });
  await until(() => running);
  const next = await a.send('y', { now: true, contextId: task.contextId });
  assert.equal(stateOf((await a.rpc('CancelTask', { id: task.id })).result), 'CANCELED');
  assert.match(a.log.join('\n'), /ignores turn\.signal/);
  assert.equal(stateOf(await a.get(next.id)), 'SUBMITTED');
  g.open();
  await a.until(next.id, /COMPLETED/);
  assert.equal(overlap, false);
  assert.equal(stateOf(await a.get(task.id)), 'CANCELED');
});

test('ask: the answer continues the same task, and the state comes back', options, async (t) => {
  const a = await start(t, (turn, { ask, done }) => {
    if (turn.pending) return done(`${turn.pending.order} for ${turn.text}`);
    return ask('For whom?', { order: turn.text });
  });
  const asked = await a.send('tea');
  assert.deepEqual([stateOf(asked), textOf(asked)], ['INPUT_REQUIRED', 'For whom?']);
  // Two answers at the same moment: one counts.
  const both = await Promise.allSettled([a.send('Ada', { taskId: asked.id, contextId: asked.contextId }), a.send('Ben', { taskId: asked.id })]);
  const [won] = both.filter((r) => r.status === 'fulfilled');
  const [lost] = both.filter((r) => r.status === 'rejected');
  assert.equal(won.value.id, asked.id);
  assert.match(textOf(won.value), /^tea for (Ada|Ben)$/);
  assert.equal(lost.reason.code, -32004);
  await assert.rejects(a.send('Cid', { taskId: asked.id }), { code: -32004 });

  // An answer that is not waited for is not shown as an open question again.
  const second = await a.send('milk');
  assert.notEqual(stateOf(await a.send('Dan', { taskId: second.id, now: true })), 'INPUT_REQUIRED');
  const third = await a.send('water');
  await assert.rejects(a.send('Eve', { taskId: third.id, contextId: 'other' }), { code: -32602 });

  // A new message in the same conversation is a new task without the state.
  assert.equal(stateOf(await a.send('juice', { contextId: third.contextId })), 'INPUT_REQUIRED');
  // A parked task can be cancelled, also twice, and its question is gone.
  assert.equal(stateOf((await a.rpc('CancelTask', { id: third.id })).result), 'CANCELED');
  assert.equal(stateOf((await a.rpc('CancelTask', { id: third.id })).result), 'CANCELED');
  await assert.rejects(a.send('Eve', { taskId: third.id }), { code: -32004 });
});

test('ask when nobody can answer becomes a failure that says what was missing', options, async (t) => {
  const seen = [];
  const a = await start(t, (turn, { ask }) => { seen.push(turn.interactive); return ask('For whom?'); });
  const flag = { 'agentoverse.non_interactive': true };
  for (const extra of [{ metadata: flag }, {}]) {
    const params = { message: message('tea', extra.metadata ? {} : { metadata: flag }), ...extra };
    const { task } = (await a.rpc('SendMessage', params)).result;
    assert.equal(stateOf(task), 'FAILED');
    assert.match(textOf(task), /For whom\?/);
  }
  assert.deepEqual(seen, [false, false]);
});

test('conversations: per caller and context, one turn at a time, others in parallel', options, async (t) => {
  let now = 0;
  let most = 0;
  const a = await start(t, async (turn, { done }) => {
    most = Math.max(most, ++now);
    const list = [...(turn.conversation.data.list ?? [])];
    if (turn.text === 'p') await until(() => most === 4);
    else await nap(30, turn.signal);
    now--;
    turn.conversation.data.list = [...list, turn.text]; // Reads, waits and writes back: two at the same time would lose one.
    list.push(turn.text);
    return done(`${turn.conversation.isNew ? 'new' : 'known'} ${list.join(',')}`);
  }, { env: TWO });
  const [ada, ben] = [a.as('key-of-ada-1234567'), a.as('key-of-ben-1234567')];
  const answers = [];
  for (const p of ['a', 'b', 'c'].map((x) => ada.send(x, { contextId: 'c1' }))) answers.push(textOf(await p));
  assert.equal(answers.filter((x) => x.startsWith('new')).length, 1);
  assert.deepEqual(textOf(await ada.send('d', { contextId: 'c1' })).split(' ')[1].split(',').sort(), ['a', 'b', 'c', 'd']); // Nothing is lost.
  assert.equal(most, 1);
  assert.equal(textOf(await ben.send('x', { contextId: 'c1' })), 'new x');
  most = 0;
  await Promise.all(['1', '2', '3', '4'].map((c) => ada.send('p', { contextId: c })));
  assert.equal(most, 4);
});

test('a waiting turn is cancelled at once, while the one before it goes on', options, async (t) => {
  const g = gate();
  const started = [];
  const a = await start(t, async (turn, { ask, done }) => {
    started.push(turn.text);
    if (turn.text === 'ask') return ask('?');
    await g.hold(); // Ignores the signal: a cancel that waits for this one would take five seconds.
    return done('x');
  }, { env: { A2A_MAX_RUNNING: '2' } });
  const question = await a.send('ask', { contextId: 'd' });
  const running = [await a.send('one', { now: true, contextId: 'c' }), await a.send('two', { now: true, contextId: 'd' })];
  // They wait for a conversation, for a free place, and for a conversation with an answer.
  const waiting = [await a.send('w1', { now: true, contextId: 'c' }), await a.send('w2', { now: true }), await a.send('w3', { now: true, taskId: question.id })];
  for (const { id } of waiting) assert.equal(stateOf((await a.rpc('CancelTask', { id })).result), 'CANCELED');
  for (const { id } of running) assert.equal(stateOf(await a.get(id)), 'WORKING');
  g.open();
  for (const { id: r } of running) await a.until(r, /COMPLETED/);
  assert.deepEqual(started.filter((x) => x.startsWith('w')), []);
  assert.doesNotMatch(a.log.join('\n'), /ignores/);
});

test('an answer and a cancel in the same moment, also while the conversation is busy', options, async (t) => {
  const g = gate();
  const a = await start(t, async (turn, { ask, done }) => {
    if (turn.text === 'hold') await g.hold(turn.signal);
    return turn.text === 'ask' ? ask('?') : done('x');
  }, { env: { A2A_MAX_WAITING: '100' } });
  await a.send('hold', { now: true, contextId: 'busy' });
  const parked = [];
  for (let i = 0; i < 20; i++) {
    const { id } = await a.send('ask');
    const calls = [() => a.rpc('CancelTask', { id }), () => a.rpc('SendMessage', { message: message('y', { taskId: id }), configuration: { returnImmediately: i % 4 < 2 } })];
    const replies = await Promise.all((i % 2 ? calls : calls.reverse()).map((f) => f()));
    for (const r of replies) assert.ok(r.result || [-32002, -32004].includes(r.error.code), JSON.stringify(r));
    parked.push(id);
  }
  for (const id of parked) await a.until(id, /CANCELED|COMPLETED/);
  g.open();
});

test('a blank answer leaves the question open', options, async (t) => {
  const a = await start(t, (turn, { ask, done }) => (turn.pending ? done(`${turn.pending} + ${turn.text}`) : ask('?', turn.text)));
  const { id } = await a.send('x');
  for (const parts of [[{ text: '' }], [{ text: ' \n\t' }], [{ text: '' }, { text: ' ' }]]) {
    for (const method of ['SendMessage', 'SendStreamingMessage']) {
      const { error } = (await a.post({ jsonrpc: '2.0', id: 1, method, params: { message: message(parts, { taskId: id, messageId: 'm' }) } })).json;
      assert.equal(error.code, -32602);
      assert.match(error.message, /empty/);
    }
  }
  assert.equal(stateOf(await a.get(id)), 'INPUT_REQUIRED');
  assert.equal(textOf(await a.send('blue', { taskId: id, messageId: 'm' })), 'x + blue');
});

test('a question belongs to its task, and holds nothing while it is open', options, async (t) => {
  const a = await start(t, (turn, { ask, done }) => {
    if (turn.pending) return done(`${turn.pending} + ${turn.text}`);
    return turn.text.startsWith('ask ') ? ask('?', turn.text.slice(4)) : done(`did ${turn.text}`);
  }, { env: { A2A_MAX_RUNNING: '1', A2A_MAX_WAITING: '0' } });
  const first = await a.send('ask x');
  const { contextId } = first;
  const other = await a.send('blue', { contextId }); // No taskId: a new task, not the answer.
  assert.notEqual(other.id, first.id);
  assert.equal(textOf(other), 'did blue');
  assert.equal(textOf(await a.send('elsewhere')), 'did elsewhere');
  const second = await a.send('ask y', { contextId });
  assert.equal(stateOf((await a.rpc('CancelTask', { id: second.id })).result), 'CANCELED');
  const third = await a.send('ask z', { contextId });
  assert.equal(stateOf(await a.get(first.id)), 'INPUT_REQUIRED');
  assert.equal(textOf(await a.send('red', { taskId: third.id, contextId })), 'z + red');
  assert.equal(textOf(await a.send('green', { taskId: first.id, contextId })), 'x + green');
});

test('streamed text does not stay on a task that ends without an answer', options, async (t) => {
  const a = await start(t, async (turn, { ask, done, failed }) => {
    if (turn.pending) return done('ready');
    turn.stream('thinking ');
    await sleep(100);
    turn.stream('aloud');
    if (turn.text === 'cancel') { await sleep(100); await gate().hold(turn.signal); }
    return turn.text === 'ask' ? ask('?') : failed('No.');
  });
  for (const [text, state] of [['ask', 'INPUT_REQUIRED'], ['fail', 'FAILED'], ['cancel', 'CANCELED']]) {
    const pieces = {};
    let id;
    let last;
    await a.stream('SendStreamingMessage', { message: message(text) }, (e) => {
      id ??= e.task?.id;
      if (e.artifactUpdate) {
        const { append, artifact } = e.artifactUpdate;
        pieces[artifact.artifactId] = (append ? pieces[artifact.artifactId] : '') + artifact.parts[0].text;
        if (text === 'cancel' && artifact.parts[0].text === 'aloud') void a.rpc('CancelTask', { id });
      }
      if (e.statusUpdate) last = stateOf(e.statusUpdate);
    });
    assert.deepEqual([last, Object.values(pieces)], [state, ['']]);
    assert.equal((await a.get(id)).artifacts, undefined);
    if (text === 'ask') assert.deepEqual([textOf(await a.send('x', { taskId: id })), (await a.get(id)).artifacts.map((x) => x.parts[0].text)], ['ready', ['ready']]);
  }
});

test('only a clear yes approves', options, async (t) => {
  const a = await start(t, (turn, { approved, ask, done }) => {
    if (turn.pending && approved(turn)) return done(`deleted ${turn.pending.what}`);
    if (!turn.pending && turn.text !== 'delete') return done(`did ${turn.text}, ${approved(turn)}`);
    return ask('Delete a? Answer yes or no.', turn.pending ?? { what: 'a' });
  }, { card: { inputModes: ['application/json'] } });
  for (const says of ['yes', ' Yes.', 'Y', 'APPROVE', 'approved!\n']) assert.equal(textOf(await a.send(says, { taskId: (await a.send('delete')).id })), 'deleted a', says);
  const { id, contextId } = await a.send('delete');
  const refused = ['no', 'ok', 'yes please delete only b', 'yes\nno', 'not yes', 'ye', 'yes?', 'sure', '0', 'ye\u017f', 'ja', [{ text: 'yes' }, { data: { but: 'not all' } }], [{ data: true }]];
  for (const says of refused) assert.equal(stateOf(await a.send(says, { taskId: id })), 'INPUT_REQUIRED', JSON.stringify(says));
  assert.equal(textOf(await a.send('yes', { contextId })), 'did yes, false'); // Answers no question.
  assert.equal(stateOf(await a.get(id)), 'INPUT_REQUIRED');
});

test('the state of a dropped question is closed', options, async (t) => {
  const closed = [];
  const g = gate();
  const a = await start(t, async (turn, { ask, done }) => {
    if (turn.text === 'hold') await g.hold();
    const { text } = turn;
    return turn.pending ? done(turn.pending.text) : ask('?', { text, close() { closed.push(text); throw new Error('only for the log'); } });
  }, { env: { A2A_KEEP_MAX: '5' } });
  assert.equal(textOf(await a.send('x', { taskId: (await a.send('answered')).id })), 'answered');
  await a.rpc('CancelTask', { id: (await a.send('cancelled')).id });
  await a.send('nobody there', { metadata: { 'agentoverse.non_interactive': true } });
  const queued = await a.send('queued', { contextId: 'c' });
  await a.send('hold', { now: true, contextId: 'c' });
  await a.rpc('CancelTask', { id: (await a.send('x', { now: true, taskId: queued.id })).id });
  assert.deepEqual(closed, ['cancelled', 'nobody there', 'queued']);
  g.open();
  for (let i = 0; i < 6; i++) await a.send(`many ${i}`);
  assert.ok(closed.length > 3); // Too many.
  await a.a2a.close();
  assert.deepEqual(closed.sort(), ['cancelled', 'hold', ...[0, 1, 2, 3, 4, 5].map((i) => `many ${i}`), 'nobody there', 'queued']);
});

test('files and data go out with a question, and are not lost when nobody can answer', options, async (t) => {
  const a = await start(t, async (turn, { ask, done }) => {
    if (turn.pending) return done('ready');
    turn.stream('thinking');
    await sleep(100);
    return ask('Is this right?', 'state', { files: [{ name: 'a.txt', mediaType: 'text/plain', bytes: 'abc' }], data: { n: 1 } });
  });
  let id;
  await a.stream('SendStreamingMessage', { message: message('x') }, (e) => { id ??= e.task?.id; });
  for (const [task, state] of [[await a.get(id), 'INPUT_REQUIRED'], [await a.send('x'), 'INPUT_REQUIRED'], [await a.send('x', { metadata: { 'agentoverse.non_interactive': true } }), 'FAILED']]) {
    assert.equal(stateOf(task), state);
    const [file, data] = task.artifacts.map((x) => x.parts[0]);
    assert.deepEqual([task.artifacts.length, file.filename, Buffer.from(file.raw, 'base64').toString(), data.data], [2, 'a.txt', 'abc', { n: 1 }]);
  }
  assert.deepEqual((await a.send('yes', { taskId: id })).artifacts.map((x) => x.name), ['a.txt', 'data', 'answer']);
});

test('the failure of a service is told, its text is not; another text than the streamed one is reported', options, async (t) => {
  class APIConnectionError extends Error {}
  const make = (fields = {}, options) => Object.assign(new Error('secret', options), fields);
  const cases = {
    sdk: [make({ status: 429 }), 'answered with HTTP 429. Try again later.'],
    ai: [make({ statusCode: 500 }), 'answered with HTTP 500. Try again later.'],
    axios: [make({ response: { status: 503 } }), 'answered with HTTP 503. Try again later.'],
    wrapped: [make({}, { cause: make({ lastError: make({ statusCode: 503 }) }) }), 'answered with HTTP 503. Try again later.'],
    wrong: [make({ status: 400 }), 'answered with HTTP 400.'],
    silent: [new APIConnectionError('secret'), 'did not answer. Try again later.'],
    fetch: [make({}, { cause: make({ code: 'ECONNREFUSED' }) }), 'did not answer. Try again later.'],
    own: [make({ status: 404, expose: true }), 'internal error (HTTP 404).'],
    fine: [make({ status: 200 }), 'internal error.'],
    text: [make({ status: '500' }), 'internal error.'],
    pipe: [make({ code: 'EPIPE' }), 'internal error.'],
    nothing: [undefined, 'internal error.'],
  };
  const a = await start(t, (turn, { done }) => {
    if (turn.text in cases) throw cases[turn.text][0];
    turn.stream('one ');
    turn.stream('two');
    return done(turn.text);
  });
  for (const [text, [, end]] of Object.entries(cases)) {
    const task = await a.send(text);
    assert.equal(stateOf(task), 'FAILED');
    assert.ok(textOf(task).endsWith(end) && !textOf(task).includes('secret'), `${text}: ${textOf(task)}`);
  }
  await a.send('one two\n');
  assert.doesNotMatch(a.log.join(), /differs/);
  assert.equal((await a.send('two')).artifacts[0].parts[0].text, 'two');
  assert.match(a.log.join(), /differs/);
});
