// Security schemes in the card (card.security, card.auth-scheme), the auth scheme word, and the key on every call.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startAgent } from './helpers/fake-agent.mjs';
import { atMost, verifyPlatform as verify, scenarioDoc, tmpDir, writeJson, failing } from './helpers/harness.mjs';
import { platformSchemeWord } from '../skills/add-a2a/scripts/verify.mjs';

const dir = tmpDir();
const scen = () => writeJson(dir, `s${Math.random()}.json`, scenarioDoc());
const FULL = ['--allow-side-effects'];
const TOKEN_PART = 'tok-5d1e9a7c3b8f0a2e';
const AUTH = ['--header-env', 'Authorization=TEST_TOKEN'];
const env = (word = 'Bearer') => ({ TEST_TOKEN: `${word} ${TOKEN_PART}` });
const check = (r, id) => r.report.checks.find((c) => c.id === id);
const everything = (r) => r.stdout + '\n' + r.stderr + '\n' + (r.reportText || '');

// Schemes the platform's card.auth-scheme rejects, with the platform's detail text.
const UNUSABLE = {
  'the SDK internal $case form': [{
    securitySchemes: { bearer: { scheme: { $case: 'httpAuthSecurityScheme', value: { description: '', scheme: 'bearer', bearerFormat: '' } } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  }, 'bearer: not in the A2A 1.0 JSON form'],
  'a value wrapper with no scheme key': [{ securitySchemes: { key: { value: { location: 'header', name: 'X-Api-Key' } } } }, 'key: not in the A2A 1.0 JSON form'],
  'the OpenAPI or 0.3 shape': [{ securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, 'bearer: not in the A2A 1.0 JSON form'],
  'an API key in the query': [{ securitySchemes: { key: { apiKeySecurityScheme: { location: 'query', name: 'key' } } } }, 'key: apiKey in a query string'],
  'an API key in a cookie': [{ securitySchemes: { key: { apiKeySecurityScheme: { location: 'cookie', name: 'key' } } } }, 'key: apiKey in a cookie'],
  'an API key in a header with no name': [{ securitySchemes: { key: { apiKeySecurityScheme: { location: 'header' } } } }, 'key: apiKey without a header location'],
  'mutual TLS': [{ securitySchemes: { cert: { mtlsSecurityScheme: {} } } }, 'cert: mutualTls'],
  'OpenID Connect': [{ securitySchemes: { oidc: { openIdConnectSecurityScheme: { openIdConnectUrl: 'https://auth.example.test/.well-known/openid-configuration' } } } }, 'oidc: openIdConnect'],
};

// Problems no platform check reports, which the tester reports under card.security.
const FORM_PROBLEMS = {
  'a $case wrapper inside oauth2 flows': {
    securitySchemes: { oa: { oauth2SecurityScheme: { flows: { flow: { $case: 'clientCredentials', value: { tokenUrl: 'https://auth.example.test/token' } } } } } },
  },
  'a $case anywhere else in the card': {
    provider: { organization: 'Example', url: { $case: 'text', value: 'https://example.test' } },
  },
  'a scheme name with "agentoverse"': {
    // The platform name is built here, so that the repository scan for that name stays strict.
    securitySchemes: { [['agent', 'overse', 'Key'].join('')]: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
  },
  'a scheme name with "internal"': {
    securitySchemes: { myInternal: { apiKeySecurityScheme: { location: 'header', name: 'X-Api-Key' } } },
  },
  'two kinds in one scheme': {
    securitySchemes: { both: { httpAuthSecurityScheme: { scheme: 'Bearer' }, apiKeySecurityScheme: { location: 'header', name: 'X-Api-Key' } } },
  },
};

describe('card.auth-scheme: the platform\'s rule for schemes that can carry a user\'s key', { concurrency: atMost(8) }, () => {
  for (const [name, [cardSecurity, detail]] of Object.entries(UNUSABLE)) {
    test(`${name} fails card.auth-scheme with "${detail}", escalated to required, exit 1`, async () => {
      const a = await startAgent({ cardSecurity });
      try {
        const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
        assert.deepEqual(failing(r).filter((x) => x !== 'kit.auth-required'), ['card.auth-scheme'], r.stdout);
        assert.equal(r.code, 1, r.stdout);
        const c = check(r, 'card.auth-scheme');
        assert.equal(c.severity, 'warning');
        assert.equal(c.required, true);
        assert.match(c.escalated, /every real run fail/);
        assert.ok(c.message.startsWith(`unusable_scheme: ${detail}.`), c.message);
        assert.match(c.message, /Users cannot store a key/);
        assert.match(c.hint, /^Declare the scheme in the A2A 1\.0 JSON form/);
        assert.equal(r.states['card.security'], 'pass', 'no double report under card.security');
        assert.match(r.stdout, /^FAIL\s+card\.auth-scheme/m);
      } finally { await a.close(); }
    });
  }

  test('the detail lists at most 5 schemes in card order, joined by "; ", and skips the platform\'s own names', async () => {
    const securitySchemes = {
      q: { apiKeySecurityScheme: { location: 'query', name: 'k' } },
      myInternalKey: { mtlsSecurityScheme: {} },
      c: { apiKeySecurityScheme: { location: 'cookie', name: 'k' } },
      m: { mtlsSecurityScheme: {} },
      o: { openIdConnectSecurityScheme: { openIdConnectUrl: 'https://auth.example.test/x' } },
      u: { type: 'http' },
      z: { mtlsSecurityScheme: {} },
    };
    const a = await startAgent({ cardSecurity: { securitySchemes } });
    try {
      const r = await verify(['--url', a.url]);
      const m = check(r, 'card.auth-scheme').message;
      assert.ok(m.startsWith('unusable_scheme: q: apiKey in a query string; c: apiKey in a cookie; m: mutualTls; o: openIdConnect; u: not in the A2A 1.0 JSON form.'), m);
    } finally { await a.close(); }
  });

  test('http, oauth2 and an API key in a header pass, and a card without schemes passes', async () => {
    const cardSecurity = {
      securitySchemes: {
        bearer: { httpAuthSecurityScheme: { scheme: 'bearer' } },
        key: { apiKeySecurityScheme: { location: 'header', name: 'X-Api-Key' } },
        oa: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: 'https://auth.example.test/token', scopes: {} } } } },
      },
      securityRequirements: [{ schemes: { bearer: {} } }],
    };
    const a = await startAgent({ cardSecurity });
    const b = await startAgent();
    try {
      const r = await verify(['--url', a.url]);
      assert.equal(r.states['card.security'], 'pass', r.stdout);
      assert.equal(r.states['card.auth-scheme'], 'pass', r.stdout);
      assert.match(check(r, 'card.auth-scheme').message, /every scheme can carry a user's key/);
      const rb = await verify(['--url', b.url]);
      assert.equal(rb.states['card.auth-scheme'], 'pass');
      assert.match(check(rb, 'card.auth-scheme').message, /declares no security scheme/);
    } finally { await a.close(); await b.close(); }
  });
});

describe('card.security: problems the platform reports nowhere', { concurrency: atMost(8) }, () => {
  for (const [name, cardSecurity] of Object.entries(FORM_PROBLEMS)) {
    test(`${name} is a required failure, exit 1`, async () => {
      const a = await startAgent({ cardSecurity });
      try {
        const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
        assert.deepEqual(failing(r), ['card.security'], r.stdout);
        assert.equal(r.code, 1, r.stdout);
        const c = check(r, 'card.security');
        assert.equal(c.severity, 'warning');
        assert.equal(c.required, true);
        assert.match(c.escalated, /every real run fail/);
        assert.match(c.message, /cannot be stored or sent/);
        assert.match(c.hint, /A2A 1\.0 JSON form/);
        assert.match(r.stdout, /Required checks failed/);
      } finally { await a.close(); }
    });
  }

  test('the $case message names where the wrapper is', async () => {
    const a = await startAgent({ cardSecurity: FORM_PROBLEMS['a $case wrapper inside oauth2 flows'] });
    try {
      const r = await verify(['--url', a.url]);
      assert.match(check(r, 'card.security').message, /securitySchemes\.oa\.oauth2SecurityScheme\.flows\.flow/);
    } finally { await a.close(); }
  });

  test('a skill requirement that names an undeclared scheme is the platform\'s warning, not a required failure', async () => {
    const cardSecurity = { securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } } };
    const a = await startAgent({ cardSecurity });
    try {
      a.set('cardSecurity', { ...cardSecurity, skills: [{ id: 'notes', name: 'Notes', description: 'Add, count and find notes', tags: ['notes'], securityRequirements: [{ schemes: { other: { list: [] } } }] }] });
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(r.states['card.security'], 'fail');
      assert.equal(check(r, 'card.security').required, false);
      assert.match(check(r, 'card.security').message, /skill number 1 names "other"/);
      assert.match(r.stdout, /^WARN\s+card\.security/m);
    } finally { await a.close(); }
  });
});

describe('auth.scheme-case: the word Agentoverse sends, and the word in other cases', { concurrency: atMost(8) }, () => {
  test('Agentoverse\'s word: Bearer and Basic in canonical case, any other word as the card writes it', () => {
    assert.equal(platformSchemeWord(''), 'Bearer');
    assert.equal(platformSchemeWord('bearer'), 'Bearer');
    assert.equal(platformSchemeWord('BEARER'), 'Bearer');
    assert.equal(platformSchemeWord('Bearer'), 'Bearer');
    assert.equal(platformSchemeWord('basic'), 'Basic');
    assert.equal(platformSchemeWord('Digest'), 'Digest');
    assert.equal(platformSchemeWord('token'), 'token');
  });

  test('an agent that accepts only "Bearer" passes with a warning when the card says "bearer", exit 0, key not printed', async () => {
    const a = await startAgent({ bearer: { word: 'bearer', token: TOKEN_PART, caseSensitive: true } });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, ...AUTH], { env: env() });
      assert.equal(r.code, 0, r.stdout);
      const c = check(r, 'auth.scheme-case');
      assert.equal(c.state, 'pass');
      assert.match(c.message, /accepted the scheme word "Bearer", which is what Agentoverse sends; it refused "bearer" \(HTTP 401\)/);
      assert.match(c.warnings[0], /Agentoverse sends "Bearer", so this does not stop Agentoverse/);
      assert.match(c.warnings[0], /RFC 7235/);
      assert.match(r.stdout, /^\s+WARN: the agent refused the scheme word "bearer"/m);
      assert.deepEqual(r.report.warnings.map((w) => w.split(':')[0]), ['auth.scheme-case']);
      assert.equal(r.report.summary.warnings, 1);
      assert.ok(!everything(r).includes(TOKEN_PART));
      assert.ok(a.log.some((l) => l.headers.authorization === `bearer ${TOKEN_PART}`), 'the card\'s own word was tried');
    } finally { await a.close(); }
  });

  test('an agent that refuses "Bearer" fails as required, exit 1: that is what Agentoverse sends', async () => {
    const a = await startAgent({ bearer: { word: 'bearer', token: TOKEN_PART, onlyWord: 'bearer' } });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, ...AUTH], { env: env('bearer') });
      assert.deepEqual(failing(r), ['auth.scheme-case'], r.stdout);
      assert.equal(r.code, 1);
      const c = check(r, 'auth.scheme-case');
      assert.equal(c.required, true);
      assert.match(c.message, /"Authorization: Bearer <key>" the agent answered HTTP 401\. For the card's scheme word "bearer" Agentoverse sends "Bearer"/);
      assert.match(c.hint, /RFC 7235/);
      assert.ok(a.log.some((l) => l.headers.authorization === `Bearer ${TOKEN_PART}`));
    } finally { await a.close(); }
  });

  test('an agent that compares the word without regard to case passes without a warning', async () => {
    const a = await startAgent({ bearer: { word: 'bearer', token: TOKEN_PART } });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, ...AUTH], { env: env() });
      assert.equal(r.code, 0, r.stdout);
      const c = check(r, 'auth.scheme-case');
      assert.equal(c.state, 'pass');
      assert.equal(c.warnings, undefined);
      assert.match(c.message, /accepted the scheme word "Bearer" and "bearer"/);
      assert.deepEqual(r.report.warnings, []);
    } finally { await a.close(); }
  });

  test('a custom word is sent as the card writes it', async () => {
    const a = await startAgent({ bearer: { word: 'Token', token: TOKEN_PART, onlyWord: 'Token' } });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, ...AUTH], { env: env('Token') });
      const c = check(r, 'auth.scheme-case');
      assert.equal(c.state, 'pass', r.stdout);
      assert.match(c.warnings[0], /refused the scheme word "token"/);
      assert.ok(!a.log.some((l) => l.headers.authorization === `Bearer ${TOKEN_PART}`));
    } finally { await a.close(); }
  });

  test('not applicable when the card has no http scheme', async () => {
    const a = await startAgent({ requireHeader: { name: 'X-Api-Key', value: 'k9f3a7c1d5e8b2a64c0d1e2f' } });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, '--header-env', 'X-Api-Key=K'], { env: { K: 'k9f3a7c1d5e8b2a64c0d1e2f' } });
      assert.equal(r.states['auth.scheme-case'], 'not_applicable', r.stdout);
      assert.equal(r.code, 0);
    } finally { await a.close(); }
  });

  test('not run, exit 2, when the card has an http scheme and no Authorization header was given', async () => {
    const cardSecurity = { securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } } };
    const a = await startAgent({ cardSecurity });
    try {
      const optional = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(optional.states['auth.scheme-case'], 'not_applicable', 'nothing requires the scheme');
      a.set('cardSecurity', { ...cardSecurity, securityRequirements: [{ schemes: { bearer: { list: [] } } }] });
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL]);
      assert.equal(r.states['auth.scheme-case'], 'not_run', r.stdout);
      assert.match(check(r, 'auth.scheme-case').message, /--header-env "Authorization=ENV_NAME"/);
      assert.deepEqual(failing(r), ['kit.auth-required'], 'and the agent lets everybody in');
      assert.equal(r.code, 1);
    } finally { await a.close(); }
  });
});

describe('the key goes on every call, CancelTask and GetTask included', { concurrency: atMost(8) }, () => {
  test('an agent that requires the key on every method passes; only the checks for a missing and a wrong key leave it out', async () => {
    const a = await startAgent({ bearer: { word: 'Bearer', token: TOKEN_PART } });
    try {
      const r = await verify(['--url', a.url, '--scenarios', scen(), ...FULL, ...AUTH], { env: env() });
      assert.equal(r.code, 0, r.stdout);
      const c = check(r, 'kit.cancel');
      assert.equal(c.state, 'pass_limited');
      assert.equal(c.warnings, undefined);
      assert.deepEqual(r.report.warnings, []);
      const posts = a.log.filter((l) => l.method === 'POST' && l.body);
      assert.ok(posts.some((p) => p.body.method === 'CancelTask'));
      assert.ok(posts.some((p) => p.body.method === 'GetTask'));
      // SendMessage, GetTask and CancelTask of kit.auth-required, and the first send of the duplicate scenario.
      assert.deepEqual(posts.filter((p) => p.headers.authorization === undefined).map((p) => p.body.method), ['SendMessage', 'GetTask', 'CancelTask', 'SendMessage']);
    } finally { await a.close(); }
  });
});
