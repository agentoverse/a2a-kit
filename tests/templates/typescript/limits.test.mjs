// Guarantee 8 and the bounds of 5: how much runs, how long, and how much is kept.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { CARD, gate, message, options, runtime, sleep, start, stateOf, textOf } from './support.mjs';

const TWO = { A2A_API_KEYS: 'ada:key-of-ada-1234567,ben:key-of-ben-1234567' };
/** The seconds of processor time that `work` takes. Other programs on a busy computer do not count. */
const cpuSeconds = async (work) => { const before = process.cpuUsage(); await work(); const { user, system } = process.cpuUsage(before); return (user + system) / 1e6; };

test('limits: running, waiting, and a clear refusal when full', options, async (t) => {
  const order = [];
  const g = gate();
  const a = await start(t, async (turn, { done }) => { order.push(turn.text); await g.hold(turn.signal); return done('x'); }, { env: { A2A_MAX_RUNNING: '2', A2A_MAX_WAITING: '2' } });
  const m = message('refused');
  const tasks = [];
  for (const x of ['1', '2', '3', '4']) tasks.push(await a.send(x, { now: true }));
  assert.deepEqual(tasks.map(stateOf), ['WORKING', 'WORKING', 'SUBMITTED', 'SUBMITTED']);
  const refused = await a.rpc('SendMessage', { message: m });
  assert.equal(refused.error.code, -32603);
  assert.match(refused.error.message, /busy/);
  // A waiting task can be cancelled, and that makes room.
  assert.equal(stateOf((await a.rpc('CancelTask', { id: tasks[2].id })).result), 'CANCELED');
  const last = a.rpc('SendMessage', { message: m });
  g.open();
  assert.equal(stateOf((await last).result.task), 'COMPLETED');
  assert.deepEqual(order, ['1', '2', '4', 'refused']);
});

test('one caller cannot take the last place', options, async (t) => {
  const g = gate();
  const a = await start(t, async (turn, { done }) => { if (turn.text === 'hold') await g.hold(turn.signal); return done('x'); }, { env: { ...TWO, A2A_MAX_RUNNING: '4', A2A_MAX_WAITING: '4' } });
  const [ada, ben] = [a.as('key-of-ada-1234567'), a.as('key-of-ben-1234567')];
  const tasks = [];
  for (let i = 0; i < 6; i++) tasks.push(await ada.send('hold', { now: true }));
  await assert.rejects(ada.send('hold'), /busy/);
  assert.equal(stateOf(await ben.send('x')), 'COMPLETED');
  await ben.send('hold', { now: true });
  assert.equal(stateOf(await ben.send('hold', { now: true })), 'SUBMITTED');
  g.open();
  for (const { id } of tasks) await ada.until(id, /COMPLETED/);
});

test('the time limit stops the work', options, async (t) => {
  let stopped = false;
  const a = await start(t, async (turn, { done }) => { try { await gate().hold(turn.signal); } finally { stopped = true; } return done('x'); }, { env: { A2A_TASK_SECONDS: '1' } });
  const task = await a.send('x');
  assert.equal(stateOf(task), 'FAILED');
  assert.match(textOf(task), /limit of 1 seconds/);
  assert.equal(stopped, true);
});

test('the time limit fits the task transport of the card', options, async () => {
  const { createA2A } = (await runtime()).module;
  const summary = async (params, env = {}) => {
    const extensions = params ? [{ uri: 'urn:agentoverse:extensions:task-transport:v1', params }] : [];
    const a = createA2A({ card: { ...CARD, extensions }, handle: () => undefined }, { env, host: '127.0.0.1', port: 9, log: () => {} });
    await a.close();
    return a.summary;
  };
  const told = /may take 600 s\. If Agentoverse calls this agent: it gives up after (\d+) s/;
  assert.equal(told.exec(await summary())[1], '205');
  assert.doesNotMatch(await summary(undefined, { A2A_TASK_SECONDS: '200' }), /gives up/);
  assert.equal(told.exec(await summary({ stepBudgetSeconds: 300 }, { A2A_TASK_SECONDS: '600' }))[1], '300');
  for (const params of [{}, { stepBudgetSeconds: 900 }, { stepBudgetSeconds: 0.5 }]) assert.doesNotMatch(await summary(params), /gives up/);
});

test('without a setting, the work ends a little before the budget of the card', options, async (t) => {
  const extensions = [{ uri: 'urn:agentoverse:extensions:task-transport:v1', params: { stepBudgetSeconds: 1 } }];
  const a = await start(t, async (turn) => gate().hold(turn.signal), { card: { extensions } });
  assert.match(textOf(await a.send('x')), /limit of 1 seconds/);
});

test('stores are bounded per caller and never drop what is unfinished', options, async (t) => {
  const a = await start(t, async (turn, { ask, done }) => {
    if (turn.text === 'slow') await gate().hold(turn.signal);
    const { isNew, data } = turn.conversation;
    data.x = 1;
    return turn.text === 'ask' ? ask('?') : done(isNew ? 'new' : 'known');
  }, { env: { ...TWO, A2A_KEEP_MAX: '5' } });
  const [ada, ben] = [a.as('key-of-ada-1234567'), a.as('key-of-ben-1234567')];
  const bens = await ben.send('x', { contextId: 'b' });
  const slow = await ada.send('slow', { now: true });
  const m = message('x', { contextId: 'old' });
  const { task: first } = (await ada.rpc('SendMessage', { message: m })).result;
  const parked = await ada.send('ask');
  for (let i = 0; i < 10; i++) await ada.send('x');
  assert.equal((await ada.rpc('ListTasks', {})).result.totalSize, 5);
  assert.equal(stateOf(await ada.get(slow.id)), 'WORKING');
  assert.equal(stateOf(await ada.get(parked.id)), 'INPUT_REQUIRED');
  assert.equal((await ada.rpc('GetTask', { id: first.id })).error.code, -32001);
  assert.equal(stateOf(await ben.get(bens.id)), 'COMPLETED');
  // The messageId is still known although its task is gone: the work is not done again.
  assert.match((await ada.rpc('SendMessage', { message: m })).error.message, /handled before/);
  assert.match(textOf(await ada.send('x', { contextId: 'old' })), /^new/);
  assert.equal(textOf(await ben.send('x', { contextId: 'b' })), 'known');
  // Only questions left: the oldest one is given up.
  for (let i = 0; i < 6; i++) await ada.send('ask');
  assert.equal((await ada.rpc('GetTask', { id: parked.id })).error.code, -32001);
  assert.equal(stateOf(await ada.get(slow.id)), 'WORKING');
});

test('the size of what is kept is bounded, and the newest task stays', options, async (t) => {
  const a = await start(t, (_turn, { done }) => done('x'));
  let last;
  for (let i = 0; i < 80; i++) last = await a.send('x'.repeat(1_000_000));
  const { totalSize } = (await a.rpc('ListTasks', { pageSize: 1 })).result;
  assert.ok(totalSize > 40 && totalSize < 70, String(totalSize));
  assert.equal(stateOf(await a.get(last.id)), 'COMPLETED');
});

test('many progress messages keep the history short and the agent fast', options, async (t) => {
  const a = await start(t, async (turn, { done }) => {
    for (let i = 0; i < 2000; i++) { turn.progress(`step ${i}`); if (i % 50 === 0) await sleep(1); }
    return done('ready');
  });
  let history;
  assert.ok(await cpuSeconds(async () => { ({ history } = await a.send('the request')); }) < 10);
  assert.ok(history.length <= 101, String(history.length));
  assert.equal(history[0].parts[0].text, 'the request');
  assert.equal(history.at(-1).parts[0].text, 'ready');
});

test('old state expires', options, async (t) => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  t.after(() => mock.timers.reset());
  let runs = 0;
  const a = await start(t, (turn, { ask, done }) => {
    runs++;
    const { isNew, data } = turn.conversation;
    data.x = 1;
    return turn.text === 'ask' ? ask('?') : done(isNew ? 'new' : 'known');
  });
  const params = { message: message('x', { contextId: 'c' }) };
  const { task } = (await a.rpc('SendMessage', params)).result;
  const parked = await a.send('ask');
  mock.timers.tick(23 * 3600 * 1000);
  assert.equal(textOf(await a.send('x', { contextId: 'c' })), 'known');
  assert.equal((await a.rpc('SendMessage', params)).result.task.id, task.id);
  mock.timers.tick(2 * 3600 * 1000);
  assert.equal((await a.rpc('GetTask', { id: task.id })).error.code, -32001);
  assert.equal((await a.rpc('GetTask', { id: parked.id })).error.code, -32001);
  const before = runs;
  await a.rpc('SendMessage', params);
  assert.equal(runs, before + 1);
});

test('ten thousand messageIds are remembered, and not more', options, async (t) => {
  const a = await start(t, (_turn, { done }) => done('x'), { env: { A2A_KEEP_MAX: '100000' } });
  const first = { message: message('x') };
  const { id } = (await a.rpc('SendMessage', first)).result.task;
  for (let i = 0; i < 9_999; i += 33) await Promise.all(Array.from({ length: 33 }, () => a.rpc('SendMessage', { message: message('x') })));
  assert.equal((await a.rpc('SendMessage', first)).result.task.id, id);
  await a.send('x');
  assert.notEqual((await a.rpc('SendMessage', first)).result.task.id, id);
});

test('a long streamed answer stays fast', options, async (t) => {
  const a = await start(t, async (turn, { done }) => {
    for (let i = 0; i < 40_000; i++) { turn.stream('word '); if (i % 100 === 0) await sleep(1); }
    return done();
  });
  let events;
  const seconds = await cpuSeconds(async () => { ({ events } = await a.stream('SendStreamingMessage', { message: message('x') })); });
  assert.equal(events.at(-1).statusUpdate.status.message.parts[0].text.length, 200_000);
  assert.ok(seconds < 10, String(seconds));
});
