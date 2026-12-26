// --connect-to: a container started with a placeholder https PUBLIC_URL can be tested through a local address.
// Requests for the --url origin go to the local address; the card checks and the credential rule use the URLs as written.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startAgent, startDecoy } from './helpers/fake-agent.mjs';
import { atMost, verifyPlatform as verify, scenarioDoc, tmpDir, writeJson, failing } from './helpers/harness.mjs';
import { parseArgs } from '../skills/add-a2a/scripts/verify.mjs';

const dir = tmpDir();
const scen = (doc = scenarioDoc()) => writeJson(dir, `s${Math.random()}.json`, doc);
const FULL = ['--allow-side-effects'];
const KEY = 'k9f3a7c1d5e8b2a64c0d1e2f';
const CRED_ARGS = ['--header-env', 'X-Api-Key=TEST_KEY'];
const ENV = { TEST_KEY: KEY };
const PUBLIC = 'https://agent.example.invalid';

describe('--connect-to', { concurrency: atMost(8) }, () => {
  test('the option is read once, with a value', () => {
    assert.equal(parseArgs(['--url', PUBLIC, '--connect-to', 'http://127.0.0.1:27001']).connectTo, 'http://127.0.0.1:27001');
    assert.equal(parseArgs(['--url', PUBLIC, '--connect-to=http://127.0.0.1:27001']).connectTo, 'http://127.0.0.1:27001');
    assert.throws(() => parseArgs(['--url', PUBLIC, '--connect-to']), /needs a value/);
    assert.throws(() => parseArgs(['--connect-to', 'http://127.0.0.1:1', '--connect-to', 'http://127.0.0.1:2']), /once/);
  });

  test('a card with a placeholder https address passes through the local address, and the report says so', async () => {
    const a = await startAgent({ publicOrigin: PUBLIC, requireHeader: { name: 'X-Api-Key', value: KEY } });
    try {
      const r = await verify(['--url', PUBLIC, '--connect-to', a.url, '--scenarios', scen(), ...FULL, ...CRED_ARGS], { env: ENV });
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.states['card.interface-origin'], 'pass');
      assert.match(r.stdout, new RegExp(`Connection: connected to ${a.origin} for ${PUBLIC} \\(--connect-to\\)`));
      const iface = r.report.checks.find((c) => c.id === 'card.interface').message;
      assert.equal(iface, `using the JSONRPC interface at ${PUBLIC} (connected to ${a.origin} for the card's ${PUBLIC}/a2a)`);
      assert.equal(r.report.target.origin, PUBLIC);
      assert.equal(r.report.target.connectedTo, a.origin);
      assert.equal(r.report.target.connection, `connected to ${a.origin} for ${PUBLIC}`);
      assert.ok(r.report.limitations.some((l) => l.includes(`went to ${a.origin} (--connect-to)`) && /TLS certificate/.test(l)));
      assert.match(r.report.nextSteps[0], new RegExp(`run the tester against ${PUBLIC} itself, without --connect-to`));
      // The credential went with every call to the --url origin (through the local address), never with the card read.
      const gets = a.log.filter((l) => l.method === 'GET');
      const posts = a.log.filter((l) => l.method === 'POST');
      assert.ok(gets.length >= 1 && posts.length > 10);
      for (const g of gets) assert.equal(g.headers['x-api-key'], undefined);
      assert.ok(posts.filter((p) => p.headers['x-api-key'] === KEY).length > posts.length - 10, 'all calls but those that test a missing or wrong key');
      assert.ok(!r.stdout.includes(KEY) && !r.reportText.includes(KEY));
    } finally { await a.close(); }
  });

  test('without it, a local run against such a card does not call the agent and names --connect-to', async () => {
    const a = await startAgent({ publicOrigin: PUBLIC, requireHeader: { name: 'X-Api-Key', value: KEY } });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, ...CRED_ARGS], { env: ENV });
      assert.equal(r.code, 2);
      assert.equal(r.states['card.interface-origin'], 'fail');
      assert.equal(r.states['call.send'], 'not_run');
      assert.ok(a.log.every((l) => l.method === 'GET'), 'no call reached the agent');
      const msg = r.report.checks.find((c) => c.id === 'call.version').message;
      assert.match(msg, new RegExp(`--url ${PUBLIC} --connect-to ${a.origin}`));
      assert.equal(r.report.target.connectedTo, null);
    } finally { await a.close(); }
  });

  test('only an address on this computer is accepted, as an origin without a path', async () => {
    for (const bad of ['https://example.com', 'https://10.0.0.5:8443', 'http://192.168.1.10:8080', 'http://127.0.0.1:27001/a2a', 'ftp://127.0.0.1:21', 'http://user:pw@127.0.0.1:27001']) {
      const r = await verify(['--url', PUBLIC, '--connect-to', bad], { report: false });
      assert.equal(r.code, 3, bad);
      assert.match(r.stderr, /--connect-to/, bad);
    }
    for (const ok of ['http://localhost:27001', 'http://[::1]:27001', 'https://127.0.0.1:27443']) {
      const r = await verify(['--url', PUBLIC, '--connect-to', ok, '--timeout-seconds', '1'], { report: false });
      assert.notEqual(r.code, 3, ok);
    }
  });

  test('an interface on a third origin gets nothing: the mapping covers only the --url origin', async () => {
    const decoy = await startDecoy();
    const a = await startAgent({ defect: 'interface-other-origin', otherOrigin: decoy.origin });
    try {
      const r = await verify(['--url', PUBLIC, '--connect-to', a.url, '--scenarios', scen(), ...FULL, ...CRED_ARGS], { env: ENV });
      assert.equal(decoy.log.length, 0);
      assert.equal(r.states['card.interface-origin'], 'fail');
      assert.equal(r.states['call.send'], 'not_run');
      assert.ok(a.log.every((l) => l.method === 'GET' && l.headers['x-api-key'] === undefined));
      assert.equal(r.code, 2);
    } finally { await a.close(); await decoy.close(); }
  });

  test('with --allow-origin, that origin is called directly with the credential, not through the local address', async () => {
    const allowed = await startAgent({ requireHeader: { name: 'X-Api-Key', value: KEY } });
    const a = await startAgent({ defect: 'interface-other-origin', otherOrigin: allowed.origin });
    try {
      const r = await verify(['--url', PUBLIC, '--connect-to', a.url, '--scenarios', scen(), ...FULL, ...CRED_ARGS, '--allow-origin', allowed.origin], { env: ENV });
      assert.deepEqual(failing(r), ['card.interface-origin']);
      assert.ok(a.log.every((l) => l.method === 'GET'), 'the mapped address got only the card read');
      const posts = allowed.log.filter((l) => l.method === 'POST');
      assert.ok(posts.length > 10 && posts.filter((l) => l.headers['x-api-key'] === KEY).length > posts.length - 10);
    } finally { await a.close(); await allowed.close(); }
  });

  test('origins are judged by the URL as written: a card redirect to the local address itself is another origin', async () => {
    const a = await startAgent({ publicOrigin: PUBLIC, cardMode: 'redirect-other' });
    a.set('otherOrigin', a.origin);
    try {
      const r = await verify(['--url', PUBLIC, '--connect-to', a.url, ...CRED_ARGS], { env: ENV });
      assert.equal(r.states['card.fetch'], 'fail');
      assert.match(r.report.checks.find((c) => c.id === 'card.fetch').message, /redirected to another origin/);
      assert.equal(a.log.length, 1, 'the redirect was not followed');
    } finally { await a.close(); }
  });

  test('a same-origin card redirect is followed through the local address', async () => {
    const a = await startAgent({ publicOrigin: PUBLIC, cardMode: 'redirect-same' });
    try {
      const r = await verify(['--url', PUBLIC, '--connect-to', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(r.states['card.fetch'], 'pass');
      assert.ok(a.log.some((l) => l.url === '/card-moved'));
    } finally { await a.close(); }
  });
});
