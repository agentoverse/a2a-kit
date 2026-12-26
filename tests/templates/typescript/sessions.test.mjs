// Sessions: turn.session(), turn.dropSession(), what is forgotten, and what is closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gate, message, options, runtime, sleep, start, stateOf, textOf, until } from './support.mjs';

const TWO = { A2A_API_KEYS: 'ada:key-of-ada-1234567,ben:key-of-ben-1234567' };
const NOTE = '\n\n(Note: the earlier conversation is gone. The agent began a new one.)';
const QUIET = { 'agentoverse.non_interactive': true };

/** Sessions that see when they are misused. */
function sessions(t) {
  const all = [];
  const make = (name = '') => {
    // Not earlier: the hooks run in this order, and the agent must be closed before.
    if (!all.length) t.after(() => { for (const s of all) assert.deepEqual([s.name, s.closed, s.wrong], [s.name, 1, []]); });
    const s = {
      name, lines: [], closed: 0, working: false, alive: true, wrong: [],
      async say(line, ms = 0) {
        if (s.closed || s.working) s.wrong.push(s.closed ? 'used after close()' : 'two turns at once');
        s.working = true;
        if (ms) await sleep(ms);
        s.working = false;
        s.lines.push(line);
        return s.lines.join(' ');
      },
      close() { if (s.working) s.wrong.push('closed while it worked'); s.closed++; },
    };
    all.push(s);
    return s;
  };
  return { all, make, open: () => all.filter((s) => !s.closed).map((s) => s.name) };
}
/** hold: works until the gate opens; ask: asks; crash: ends the session; else: says all lines so far. */
const talk = (live, g) => async (turn, { ask, done, failed }) => {
  if (turn.text === 'without') return done('without');
  const s = await turn.session(() => live.make(turn.contextId), { idleSeconds: 60 });
  if (turn.text === 'hold') {
    s.working = true;
    try { await g.hold(turn.signal); } catch (e) { s.working = false; await turn.dropSession(); throw e; }
    s.working = false;
    return done('held');
  }
  if (turn.text === 'ask') { await s.say('ask'); return ask('Sure?', s); }
  if (turn.text === 'crash') { void turn.dropSession(); return failed('It crashed.'); }
  return done(await s.say(turn.text));
};
const cancel = async (a, id) => stateOf((await a.rpc('CancelTask', { id })).result);

test('one session for each caller and conversation, however it is opened', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, talk(live, gate()), { env: TWO });
  for (const key of ['key-of-ada-1234567', 'key-of-ben-1234567']) {
    const c = a.as(key);
    assert.equal(textOf(await c.send('a', { contextId: 'c' })), 'a');
    assert.equal(textOf(await c.send('b', { contextId: 'c' })), 'a b');
    assert.equal(textOf(await c.send('a', { contextId: 'd' })), 'a');
  }
  assert.deepEqual(live.open(), ['c', 'd', 'c', 'd']);

  const more = sessions(t);
  const ways = {
    throws: () => { throw new Error('secret'); }, rejects: async () => { throw new Error('secret'); }, nothing: () => undefined,
    plain: () => more.make(), async: async () => { await sleep(10); return more.make(); },
  };
  const b = await start(t, async (turn, { done }) => {
    const both = await Promise.all([turn.session(ways[turn.text]), turn.session(ways[turn.text])]);
    return done(String(both[0] === both[1]));
  }, { env: { A2A_MAX_SESSIONS: '2' } });
  for (const text of ['throws', 'rejects', 'nothing', 'throws']) assert.equal(stateOf(await b.send(text)), 'FAILED'); // They take no place.
  for (const text of ['plain', 'async']) assert.equal(textOf(await b.send(text)), 'true');
  assert.equal(more.all.length, 2);
});

test('many conversations against the cap: the longest unused goes, and its caller is told once', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, talk(live, gate()), { env: { A2A_MAX_SESSIONS: '3' } });
  for (const c of ['c0', 'c1', 'c2', 'c0']) { await a.send('a', { contextId: c }); await sleep(3); }
  await a.send('a', { contextId: 'c3' }); // c1 is unused for the longest time, although c0 is the oldest.
  assert.deepEqual(live.open(), ['c0', 'c2', 'c3']);
  for (let i = 0; i < 30; i++) {
    await a.send('a', { contextId: `many ${i}` });
    assert.equal(live.open().length, 3);
  }
  const tasks = await Promise.all(Array.from({ length: 40 }, (_, i) => a.send('a', { contextId: `parallel ${i}` })));
  for (const task of tasks) assert.match(stateOf(task), /COMPLETED|REJECTED/);
  assert.ok(live.open().length <= 3);
  assert.equal(textOf(await a.send('b', { contextId: 'c0' })), `b${NOTE}`);
  assert.equal(textOf(await a.send('c', { contextId: 'c0' })), 'b c');
});

test('a busy session is never closed; then there is a clear refusal', options, async (t) => {
  const live = sessions(t);
  const g = gate();
  const a = await start(t, talk(live, g), { env: { A2A_MAX_SESSIONS: '2' } });
  const tasks = [await a.send('hold', { now: true, contextId: 'a' }), await a.send('hold', { now: true, contextId: 'b' })];
  await until(() => live.all.length === 2);
  for (let i = 0; i < 5; i++) {
    const refused = await a.send('x');
    assert.equal(stateOf(refused), 'REJECTED');
    assert.match(textOf(refused), /Too many conversations/);
  }
  assert.deepEqual(live.open(), ['a', 'b']);
  g.open();
  for (const { id } of tasks) await a.until(id, /COMPLETED/);
  assert.equal(stateOf(await a.send('x')), 'COMPLETED');
});

test('only an own question makes room, and one caller cannot push out another', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, talk(live, gate()), { env: { ...TWO, A2A_MAX_SESSIONS: '4' } }); // A share of 2 for each.
  const [ada, ben] = [a.as('key-of-ada-1234567'), a.as('key-of-ben-1234567')];
  await ben.send('a', { contextId: 'ben' });
  for (let i = 0; i < 10; i++) await ada.send('a', { contextId: `x${i}` });
  assert.equal(textOf(await ben.send('b', { contextId: 'ben' })), 'a b');

  const first = await ada.send('ask', { contextId: 'a' });
  const second = await ada.send('ask', { contextId: 'b' });
  const bens = [await ben.send('ask', { contextId: 'c' }), await ben.send('ask', { contextId: 'd' })];
  assert.deepEqual(live.open(), ['a', 'b', 'c', 'd']);
  const third = await ada.send('ask', { contextId: 'e' });
  assert.deepEqual(live.open(), ['b', 'c', 'd', 'e']);
  const ended = await ada.get(first.id);
  assert.equal(stateOf(ended), 'CANCELED');
  assert.match(textOf(ended), /too many/);
  for (const [c, { id }] of [[ada, second], [ada, third], [ben, bens[0]], [ben, bens[1]]]) assert.equal(textOf(await c.send('yes', { taskId: id })), 'ask yes');
});

test('the open questions of one caller take only its share of the places', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, talk(live, gate()), { env: { ...TWO, A2A_MAX_SESSIONS: '9' } }); // A share of 4 for each.
  const ada = a.as('key-of-ada-1234567');
  const asked = [];
  for (const contextId of ['a', 'b', 'c', 'd', 'e', 'f']) asked.push(await ada.send('ask', { contextId }));
  for (const { id } of asked.slice(0, 2)) assert.match(textOf(await ada.until(id, /CANCELED/)), /too many/);
  await until(() => live.open().join() === 'c,d,e,f');
  for (const { id } of asked.slice(2)) assert.equal(textOf(await ada.send('yes', { taskId: id })), 'ask yes');
});

test('the same when all are asked at once', options, async (t) => {
  const live = sessions(t);
  let asking = 0;
  let together = gate();
  const a = await start(t, async (turn, { ask, done }) => {
    await turn.session(() => live.make());
    if (turn.text !== 'ask') return done('x');
    if (++asking % 8) await together.hold(turn.signal);
    else { together.open(); together = gate(); }
    return ask('Sure?');
  }, { env: { ...TWO, A2A_MAX_SESSIONS: '8', A2A_MAX_RUNNING: '9' } }); // A share of 4 for each.
  for (let i = 0; i < 3; i++) await Promise.all(Array.from({ length: 8 }, () => a.as('key-of-ada-1234567').send('ask')));
  await until(() => live.open().length === 4);
  assert.equal(stateOf(await a.as('key-of-ben-1234567').send('x')), 'COMPLETED');
});

test('a new session waits until the old one is closed, also when the conversation itself was dropped', options, async (t) => {
  const busy = new Set();
  const wrong = [];
  for (const limit of ['A2A_KEEP_MAX', 'A2A_MAX_SESSIONS']) {
    const a = await start(t, async (turn, { done }) => {
      const id = turn.contextId;
      await turn.session(() => {
        if (busy.has(id)) wrong.push(id);
        busy.add(id);
        return { async close() { await sleep(300); busy.delete(id); } };
      });
      return done('x');
    }, { env: { [limit]: '1' } });
    for (const contextId of ['a', 'b', 'a']) await a.send('x', { contextId });
    await a.a2a.close();
    assert.deepEqual([wrong, busy.size], [[], 0]);
  }
});

test('an idle session ends, also one that waits for an answer', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, async (turn, { ask, done }) => {
    const s = await turn.session(() => live.make(turn.contextId), { idleSeconds: 0.3 });
    return turn.text === 'ask' ? ask('?', s) : done(await s.say(turn.text));
  });
  await a.send('a', { contextId: 'a' });
  const { id } = await a.send('ask', { contextId: 'b' });
  await until(() => !live.open().length);
  assert.equal(textOf(await a.until(id, /CANCELED/)), 'The question was not answered in time.');
  assert.equal(textOf(await a.send('b', { contextId: 'a' })), `b${NOTE}`);
});

test('dropSession() after a cancel or a crash; a dead session is replaced', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, talk(live, gate()));
  for (const text of ['hold', 'crash']) {
    const contextId = text;
    await a.send('a', { contextId });
    const { id } = await a.send(text, { now: true, contextId });
    if (text === 'hold') {
      await until(() => live.all.at(-1).working);
      assert.equal(await cancel(a, id), 'CANCELED');
    }
    await a.until(id, /CANCELED|FAILED/);
    assert.equal(live.all.at(-1).closed, 1);
    assert.equal(textOf(await a.send('without', { contextId })), `without${NOTE}`);
    assert.equal(textOf(await a.send('b', { contextId })), 'b');
  }
  await a.send('crash', { contextId: 'new' }); // The first message of a conversation: also lost.
  assert.equal(textOf(await a.send('b', { contextId: 'new' })), `b${NOTE}`);
  live.all.at(-1).alive = false;
  assert.equal(textOf(await a.send('c', { contextId: 'new' })), `c${NOTE}`);
  live.all.at(-1).alive = () => false;
  assert.equal(textOf(await a.send('d', { contextId: 'new' })), `d${NOTE}`);
  live.all.at(-1).alive = () => { throw new Error('broken'); }; // Else no message of this conversation would get through again.
  assert.equal(textOf(await a.send('e', { contextId: 'new' })), `e${NOTE}`);

  const more = sessions(t);
  const b = await start(t, async (turn, { done }) => { // A retry in the first turn forgets nothing.
    await turn.session(() => more.make());
    await turn.dropSession();
    return done(await (await turn.session(() => more.make())).say(turn.text));
  });
  assert.equal(textOf(await b.send('a', { contextId: 'c' })), 'a');
  assert.equal(textOf(await b.send('b', { contextId: 'c' })), `b${NOTE}`);
});

test('forgotten: the agent can say it itself, else the runtime adds it to the answer and to the stream', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, async (turn, { ask, done }) => {
    const before = turn.conversation.forgotten;
    const s = await turn.session(() => live.make());
    if (turn.text === 'stream') { turn.stream('one '); await sleep(100); turn.stream('two'); return done(); }
    if (turn.text === 'ask') return ask('Sure?', s);
    if (turn.text === 'quiet') return done('quiet');
    return done(`${before} ${turn.conversation.forgotten}`);
  });
  const contextId = 'c';
  const die = () => { live.all.at(-1).alive = false; };
  assert.equal(textOf(await a.send('a', { contextId })), 'false false');
  die();
  assert.equal(textOf(await a.send('a', { contextId })), 'false true');
  assert.equal(textOf(await a.send('a', { contextId })), 'false false');
  die();
  const { events } = await a.stream('SendStreamingMessage', { message: message('stream', { contextId }) });
  const text = events.filter((e) => e.artifactUpdate).map((e) => e.artifactUpdate.artifact.parts[0].text).join('');
  assert.equal(text, `one two${NOTE}`);
  assert.equal(textOf(events.at(-1).statusUpdate), text);
  die();
  assert.equal(textOf(await a.send('quiet', { contextId })), `quiet${NOTE}`);
  die();
  const asked = await a.send('ask', { contextId });
  assert.equal(textOf(asked), `${NOTE.trim()}\n\nSure?`); // Not after what the caller is asked to approve.
  assert.equal(await cancel(a, asked.id), 'CANCELED');
});

test('a session that waits for an answer takes no other message', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, talk(live, gate()));
  const { id } = await a.send('ask', { contextId: 'c' });
  const other = await a.send('yes', { contextId: 'c' });
  assert.equal(stateOf(other), 'REJECTED');
  assert.match(textOf(other), /still open/);
  assert.deepEqual(live.all[0].lines, ['ask']);
  assert.equal(textOf(await a.send('yes', { taskId: id })), 'ask yes');
  assert.equal(textOf(await a.send('more', { contextId: 'c' })), 'ask yes more');
});

test('a dropped question ends the session, unless its state has a close() of its own that works', options, async (t) => {
  const live = sessions(t);
  const told = [];
  const g = gate();
  const own = (fails) => ({ async close() { await sleep(30); told.push(fails); if (fails) throw new Error('only for the log'); } });
  const a = await start(t, async (turn, { ask, done }) => {
    const s = await turn.session(() => live.make(turn.contextId));
    const states = { session: s, plain: 'x', own: own(false), 'own fails': own(true) };
    if (turn.text === 'hold') await g.hold();
    return turn.text in states ? ask('?', states[turn.text]) : done(await s.say(turn.text));
  }, { env: { A2A_MAX_RUNNING: '1' } });
  for (const [text, stays] of [['session', false], ['plain', false], ['own', true], ['own fails', false]]) {
    for (const end of ['cancel', 'nobody there']) {
      const contextId = `${text} ${end}`;
      await a.send('a', { contextId });
      if (end === 'cancel') assert.equal(await cancel(a, (await a.send(text, { contextId })).id), 'CANCELED');
      else assert.equal(stateOf(await a.send(text, { contextId, metadata: QUIET })), 'FAILED');
      assert.equal(textOf(await a.send('b', { contextId })), stays ? 'a b' : `b${NOTE}`, contextId);
    }
  }
  assert.deepEqual(told, [false, false, true, true]);

  const { id } = await a.send('session', { contextId: 'queued' }); // Its answer is cancelled before handle() gets it.
  await a.send('hold', { now: true });
  await a.send('yes', { now: true, taskId: id });
  assert.equal(await cancel(a, id), 'CANCELED');
  await until(() => !live.open().includes('queued'));
  g.open();
});

test('values of a conversation are closed when it is dropped and at the end', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, (turn, { done }) => {
    const { data } = turn.conversation;
    if (!data.a) data.a = data.b = live.make(turn.contextId); // Closed once, although it is there twice.
    data.c = 'no close()';
    return done(turn.text);
  }, { env: { A2A_KEEP_MAX: '2' } });
  for (const contextId of ['a', 'b', 'c']) await a.send('x', { contextId });
  assert.deepEqual(live.open(), ['b', 'c']);
  assert.equal(textOf(await a.send('x', { contextId: 'a' })), `x${NOTE}`);
  await a.a2a.close();
  assert.deepEqual(live.open(), []);
});

test('a close() that hangs or fails holds up nobody for long', options, async (t) => {
  const closes = { hangs: () => new Promise(() => {}), fails: async () => { throw new Error('only for the log'); }, throws: () => { throw new Error('only for the log'); } };
  const a = await start(t, async (turn, { done }) => {
    await turn.session(() => ({ close: closes[turn.contextId] }));
    return done('fine');
  }, { env: { A2A_MAX_SESSIONS: '1' } });
  for (const contextId of ['hangs', 'fails', 'throws']) assert.equal(textOf(await a.send('x', { contextId })), 'fine');
  await a.a2a.close();
  const log = a.log.join('\n');
  assert.equal(log.match(/did not end within 3 seconds/g).length, 1);
  assert.equal(log.match(/close\(\) of Object failed/g).length, 2);
});

test('a session that opens too late is closed', options, async (t) => {
  const live = sessions(t);
  const g = gate();
  let opening = false;
  const a = await start(t, async (turn, { done }) => {
    const late = turn.session(async () => { opening = true; await g.hold(); return live.make('late'); });
    late.catch(() => {});
    await gate().hold(turn.signal);
    return done('x');
  });
  const { id } = await a.send('x', { now: true });
  await until(() => opening);
  assert.equal(await cancel(a, id), 'CANCELED');
  g.open();
  await until(() => live.all[0]?.closed);
});

test('a program as a session', options, async (t) => {
  const code = "require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => console.log(l.toUpperCase()))";
  const { startCommand } = (await runtime()).module;
  await assert.rejects(startCommand(['no-such-program-here']), { code: 'ENOENT' });
  const pids = new Set();
  const a = await start(t, async (turn, { done, failed }) => {
    const program = await turn.session(() => startCommand([process.execPath, '-e', code]));
    pids.add(program.pid);
    if (turn.text === 'kill') { process.kill(program.pid, 'SIGKILL'); await program.readLine(); await until(() => !program.alive); return failed('killed'); }
    program.stdin.write(`${turn.text}\n`);
    return done(await program.readLine());
  }, { env: { A2A_MAX_SESSIONS: '2' } });
  assert.equal(textOf(await a.send('a', { contextId: 'c' })), 'A');
  assert.equal(textOf(await a.send('b', { contextId: 'c' })), 'B');
  assert.equal(pids.size, 1);
  await a.send('kill', { contextId: 'c' });
  assert.equal(textOf(await a.send('a', { contextId: 'c' })), `A${NOTE}`);
  for (const contextId of ['d', 'e', 'f']) await a.send('a', { contextId });
  const alive = () => [...pids].filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  assert.equal(alive().length, 2);
  await a.a2a.close();
  assert.equal(alive().length, 0);
});

test('no program is left behind when it ends by itself or when open() fails', options, async (t) => {
  const code = `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'inherit' });
    console.log(child.pid);
    process.stdin.once('data', () => { console.log('bye'); process.exit(); });`;
  const { startCommand } = (await runtime()).module;
  const pids = [];
  const a = await start(t, async (turn, { done }) => {
    const program = await turn.session(async () => {
      const p = await startCommand([process.execPath, '-e', code]);
      pids.push(p.pid, Number(await p.readLine()));
      if (turn.text === 'fails') throw new Error('no handshake');
      return p;
    });
    program.stdin.write('x\n');
    return done(`${await program.readLine()} ${await program.readLine()}`); // The child holds the output open.
  });
  const running = () => pids.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }).length;
  assert.equal(textOf(await a.send('x')), 'bye undefined');
  await until(() => !running());
  assert.equal(stateOf(await a.send('fails')), 'FAILED');
  assert.equal(pids.length, 4);
  await until(() => !running());
});

test('eviction, cancel and new turns at the same time', options, async (t) => {
  const live = sessions(t);
  const a = await start(t, async (turn, { ask, done }) => {
    const s = await turn.session(() => live.make(turn.contextId), { idleSeconds: Math.random() < 0.5 ? 0.01 : 60 });
    await s.say(turn.text, Math.random() * 20);
    if (turn.text === 'drop' || (turn.signal.aborted && Math.random() < 0.7)) void turn.dropSession();
    return turn.text === 'ask' ? ask('?', s) : done('x');
  }, { env: { ...TWO, A2A_MAX_SESSIONS: '4', A2A_MAX_WAITING: '1000' } });
  const clients = [a.as('key-of-ada-1234567'), a.as('key-of-ben-1234567')];
  let i = 0;
  const all = [];
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (i < 400) {
      const n = i++;
      const c = clients[n % 3 ? 0 : 1];
      const task = await c.send(['a', 'ask', 'drop', 'ask', 'a'][n % 5], { now: n % 2 === 0, contextId: `c${n % 7}` });
      all.push([c, task.id]);
      assert.ok(live.all.filter((s) => s.working).length <= 4);
      if (n % 4 === 0) await c.rpc('CancelTask', { id: task.id });
      else if (stateOf(task) === 'INPUT_REQUIRED' && n % 4 === 1) await c.rpc('SendMessage', { message: message('yes', { taskId: task.id }) });
    }
  }));
  for (const [c, id] of all) await c.until(id, /COMPLETED|REJECTED|CANCELED|INPUT_REQUIRED/);
  assert.ok(live.all.length > 20);
  await until(() => live.open().length <= 4);
  for (const c of clients) assert.equal(stateOf(await c.send('a')), 'COMPLETED'); // Nobody is locked out in the end.
});
