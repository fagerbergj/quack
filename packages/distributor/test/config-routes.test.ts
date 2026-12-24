import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { after, test } from 'node:test';
import { inProcessFetch, type ConfigSnapshot, type ExtensionManifest, type Principal } from '@quack/sdk';
import { createConfigRoutes, type ConfigPrincipal } from '../src/config-routes.ts';
import { ConfigError, openConfigStore } from '../src/config-store.ts';

const dirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const MANIFESTS: ExtensionManifest[] = [
  {
    name: 'github',
    description: 'GitHub integration',
    configSchema: [
      { key: 'owner', label: 'Owner', kind: 'string', required: true },
      { key: 'token', label: 'GitHub Token', kind: 'secret', required: true, envVar: 'GITHUB_TOKEN' },
    ],
  },
];

const PERSON: Principal = { kind: 'person', name: 'jason' };
const JSON_HEADERS = { 'content-type': 'application/json' };

function makeClient(routes: ReturnType<typeof createConfigRoutes>, who?: ConfigPrincipal) {
  return inProcessFetch(async (req, res) => {
    const handled = await routes(req, res, who);
    if (!handled) res.writeHead(404).end('unhandled');
  });
}

async function rawDispatch(
  routes: ReturnType<typeof createConfigRoutes>,
  opts: { method?: string; url: string; headers?: Record<string, string>; body?: string; who?: ConfigPrincipal },
): Promise<{ handled: boolean; status: number; body: string }> {
  const req = Object.assign(Readable.from(opts.body ? [Buffer.from(opts.body)] : []), {
    method: opts.method ?? 'GET',
    url: opts.url,
    headers: opts.headers ?? {},
  }) as unknown as IncomingMessage;
  const chunks: Buffer[] = [];
  let status = 200;
  const res = Object.assign(new Writable({ write: (c, _e, done) => (chunks.push(Buffer.from(c)), done()) }), {
    setHeader() {},
    writeHead(code: number) { status = code; return this; },
  }) as unknown as ServerResponse;
  const handled = await routes(req, res, opts.who);
  return { handled, status, body: Buffer.concat(chunks).toString('utf8') };
}

test('config routes fail closed with 401 for unauthenticated callers and 403 for session or unknown principals', async () => {
  const dataDir = makeTempDir('quack-cfg-auth-');
  const store = openConfigStore({ dataDir, manifests: MANIFESTS, env: {} });
  const routes = createConfigRoutes({ store, getLoaded: () => new Set(['github']) });

  const anonClient = makeClient(routes, undefined);
  const sessionClient = makeClient(routes, { kind: 'session' });
  const unknownClient = makeClient(routes, { kind: 'service-bot' });

  const protectedCalls: Array<[string, RequestInit?]> = [
    ['http://x/config'],
    ['http://x/config/general', { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ defaultPermissions: 'ask' }) }],
    ['http://x/config/providers/local', { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ baseUrl: 'http://127.0.0.1:8080' }) }],
    ['http://x/config/secrets/custom/tok', { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ source: 'stored', value: 'abc1234567' }) }],
    ['http://x/config/export'],
    ['http://x/extensions/search?q=git'],
  ];

  for (const [url, init] of protectedCalls) {
    const rAnon = await anonClient(url, init);
    assert.equal(rAnon.status, 401);

    const rSess = await sessionClient(url, init);
    assert.equal(rSess.status, 403);

    const rUnknown = await unknownClient(url, init);
    assert.equal(rUnknown.status, 403);
  }

  // Protocol-relative URLs fail closed with 400 before URL parsing and never bypass auth.
  const protoRelAnon = await rawDispatch(routes, { url: '//config', who: undefined });
  assert.equal(protoRelAnon.handled, true);
  assert.equal(protoRelAnon.status, 400);
  const protoRelPerson = await rawDispatch(routes, { url: '//config', who: PERSON });
  assert.equal(protoRelPerson.handled, true);
  assert.equal(protoRelPerson.status, 400);

  // Unrelated paths fall through without 401/403 even for unauthenticated or session principals.
  const other = await sessionClient('http://x/sessions');
  assert.equal(other.status, 404);
  assert.equal(await other.text(), 'unhandled');
  const otherAnon = await anonClient('http://x/sessions');
  assert.equal(otherAnon.status, 404);
  assert.equal(await otherAnon.text(), 'unhandled');

  store.close();
});

test('config routes handle CRUD, write-only secrets, key rotation, onboarding, export, and hooks', async () => {
  const dataDir = makeTempDir('quack-cfg-routes-');
  const hookEvents: string[] = [];
  const secretToken = 'ghp_super_secret_token_abcd';
  const apiKey = 'sk-provider-secret-9876';

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://llm.local/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'qwen-72b', context_length: 131_072 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const store = openConfigStore({
    dataDir,
    manifests: MANIFESTS,
    env: {},
    fetch: mockFetch,
    now: () => new Date('2026-12-23T07:00:00Z'),
  });
  const routes = createConfigRoutes({
    store,
    getLoaded: () => new Set(['github']),
    onGeneralChange: (g) => { hookEvents.push(`general:${g.defaultPermissions}`); },
    onProviderChange: (id) => { hookEvents.push(`provider:${id}`); },
    onExtensionChange: async (name) => { hookEvents.push(`ext:${name}`); },
    fetch: mockFetch,
  });

  const api = makeClient(routes, PERSON);

  // GET /config
  const snapRes = await api('http://x/config');
  assert.equal(snapRes.status, 200);
  const snap = (await snapRes.json()) as ConfigSnapshot;
  assert.equal(snap.onboardingNeeded, true);
  assert.equal(snap.general.defaultPermissions, 'auto');

  // PATCH /config/general
  const genRes = await api('http://x/config/general', {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ defaultModel: 'local/qwen-72b', defaultPermissions: 'ask' }),
  });
  assert.equal(genRes.status, 200);
  assert.deepEqual((await genRes.json() as { general: ConfigSnapshot['general'] }).general, {
    defaultModel: 'local/qwen-72b',
    defaultPermissions: 'ask',
  });
  assert.ok(hookEvents.includes('general:ask'));

  // PUT /config/providers/:id — response must redact apiKey.
  const putProv = await api('http://x/config/providers/local', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      name: 'Local LLM',
      baseUrl: 'https://llm.local/v1',
      apiKey: { source: 'stored', value: apiKey },
    }),
  });
  assert.equal(putProv.status, 200);
  const putProvText = await putProv.text();
  assert.ok(!putProvText.includes(apiKey), 'PUT provider response must never echo plaintext secret');
  assert.ok(putProvText.includes('••••9876'));
  assert.ok(hookEvents.includes('provider:local'));

  // POST /config/providers/test
  const testRes = await api('http://x/config/providers/test', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ id: 'local', baseUrl: 'https://llm.local/v1' }),
  });
  assert.equal(testRes.status, 200);
  const testBody = (await testRes.json()) as { ok: boolean; models: Array<{ id: string; contextWindow?: number }> };
  assert.equal(testBody.ok, true);
  assert.deepEqual(testBody.models, [{ id: 'qwen-72b', contextWindow: 131_072 }]);

  // PATCH /config/extensions/:name — response must never echo plaintext secret.
  const extRes = await api('http://x/config/extensions/github', {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      values: { owner: 'fagerbergj' },
      secrets: { token: { source: 'stored', value: secretToken } },
    }),
  });
  assert.equal(extRes.status, 200);
  const extText = await extRes.text();
  assert.ok(!extText.includes(secretToken), 'PATCH extension response must never echo plaintext secret');
  assert.ok(extText.includes('••••abcd'));
  assert.ok(hookEvents.includes('ext:github'));

  // PUT & DELETE /config/secrets/:scope/:key — write-only response.
  const secPut = await api('http://x/config/secrets/custom/webhook', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source: 'stored', value: 'whsec_1234567890' }),
  });
  assert.equal(secPut.status, 200);
  const secText = await secPut.text();
  assert.ok(!secText.includes('whsec_1234567890'), 'PUT secret response must never echo plaintext');
  assert.ok(secText.includes('••••7890'));

  const secDel1 = await api('http://x/config/secrets/custom/webhook', { method: 'DELETE' });
  assert.equal(secDel1.status, 200);
  const secDel2 = await api('http://x/config/secrets/custom/webhook', { method: 'DELETE' });
  assert.equal(secDel2.status, 404);

  // POST /config/rotate-key
  const rotRes = await api('http://x/config/rotate-key', { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  assert.equal(rotRes.status, 200);
  assert.equal(((await rotRes.json()) as { masterKey: { keyVersion: number } }).masterKey.keyVersion, 2);

  // Onboarding complete & reset
  const compRes = await api('http://x/config/onboarding/complete', { method: 'POST' });
  assert.equal(compRes.status, 200);
  assert.deepEqual(await compRes.json(), { onboardingNeeded: false });

  const resetRes = await api('http://x/config/onboarding/reset', { method: 'POST' });
  assert.equal(resetRes.status, 200);
  assert.deepEqual(await resetRes.json(), { onboardingNeeded: true });

  // GET /config/export — zero plaintext secrets.
  const expRes = await api('http://x/config/export');
  assert.equal(expRes.status, 200);
  const expText = await expRes.text();
  assert.ok(!expText.includes(apiKey));
  assert.ok(!expText.includes(secretToken));

  // DELETE /config/providers/:id — blocked with 409 while referenced by defaultModel, succeeds with ?force=true.
  const delBlocked = await api('http://x/config/providers/local', { method: 'DELETE' });
  assert.equal(delBlocked.status, 409);
  assert.equal(((await delBlocked.json()) as { code: string }).code, 'provider_in_use');
  const del1 = await api('http://x/config/providers/local?force=true', { method: 'DELETE' });
  assert.equal(del1.status, 200);
  const del2 = await api('http://x/config/providers/local', { method: 'DELETE' });
  assert.equal(del2.status, 404);

  // Method not allowed & unknown route
  const wrongMethod = await api('http://x/config', { method: 'POST', headers: JSON_HEADERS, body: '{}' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');

  const unknown = await api('http://x/config/does-not-exist');
  assert.equal(unknown.status, 404);

  store.close();
});

test('GET /extensions/search sanitizes links, caps query/body, forbids redirects, and returns generic 502', async () => {
  const dataDir = makeTempDir('quack-cfg-search-');
  const store = openConfigStore({ dataDir, env: {} });
  let mode: 'ok' | 'status' | 'throw' | 'oversized' = 'ok';
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    capturedInit = init;
    if (mode === 'throw') throw new Error('dns failure internal-host:1234');
    if (mode === 'status') return new Response('bad gateway', { status: 503 });
    if (mode === 'oversized') return new Response('x'.repeat(1024 * 1024 + 64), { status: 200 });
    return new Response(JSON.stringify({
      objects: [
        {
          package: {
            name: 'quack-ext-slack',
            version: '1.4.0',
            description: 'Slack alerts for Quack',
            author: { name: 'Ada Lovelace' },
            date: '2026-12-01T00:00:00Z',
            links: {
              npm: 'https://www.npmjs.com/package/quack-ext-slack',
              homepage: 'http://slack.example.com',
              xss: 'javascript:alert(1)',
              dataUri: 'data:text/html,<script>alert(1)</script>',
              broken: 'not a url',
            },
          },
        },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const routes = createConfigRoutes({ store, getLoaded: () => new Set(), fetch: mockFetch });
  const api = makeClient(routes, { kind: 'tailnet' });

  const okRes = await api('http://x/extensions/search?q=slack+alerts');
  assert.equal(okRes.status, 200);
  assert.equal(capturedInit?.redirect, 'error');
  assert.equal(
    capturedUrl,
    'https://registry.npmjs.org/-/v1/search?text=keywords:quack-extension+slack%20alerts&size=20',
  );
  const okBody = (await okRes.json()) as {
    query: string;
    results: Array<{ name: string; version: string; author?: string; links?: Record<string, string> }>;
  };
  assert.equal(okBody.query, 'slack alerts');
  assert.equal(okBody.results.length, 1);
  assert.equal(okBody.results[0]?.name, 'quack-ext-slack');
  assert.equal(okBody.results[0]?.author, 'Ada Lovelace');
  assert.deepEqual(okBody.results[0]?.links, {
    npm: 'https://www.npmjs.com/package/quack-ext-slack',
    homepage: 'http://slack.example.com',
  });

  // Oversized queries are capped to 128 chars and control chars are stripped.
  const longQuery = `${'a'.repeat(160)}\x00\x07\n`;
  const cappedRes = await api(`http://x/extensions/search?q=${encodeURIComponent(longQuery)}`);
  assert.equal(cappedRes.status, 200);
  const cappedBody = (await cappedRes.json()) as { query: string };
  assert.equal(cappedBody.query.length, 128);
  assert.equal(cappedBody.query, 'a'.repeat(128));

  mode = 'oversized';
  const tooBig = await api('http://x/extensions/search?q=slack');
  assert.equal(tooBig.status, 502);
  assert.equal(((await tooBig.json()) as { detail: string }).detail, 'npm registry search failed');

  mode = 'status';
  const badStatus = await api('http://x/extensions/search?q=slack');
  assert.equal(badStatus.status, 502);

  mode = 'throw';
  const badNet = await api('http://x/extensions/search?q=slack');
  assert.equal(badNet.status, 502);
  const badNetText = await badNet.text();
  assert.ok(!badNetText.includes('internal-host'), '502 must not reflect raw upstream error messages');
  assert.ok(badNetText.includes('npm registry search failed'));

  store.close();
});

test('config routes enforce CSRF checks, static JSON parse errors, secret hooks, and redacted 500s', async () => {
  const dataDir = makeTempDir('quack-cfg-sec-');
  const store = openConfigStore({ dataDir, manifests: MANIFESTS, env: {} });
  const hookEvents: string[] = [];
  const sanitizedLogs: string[] = [];
  let failExtHook = false;
  const leakedSecret = 'sk_live_very_secret_value_999';

  const routes = createConfigRoutes({
    store,
    getLoaded: () => new Set(['github']),
    onProviderChange: (id) => { hookEvents.push(`provider:${id}`); },
    onExtensionChange: async (name) => {
      if (failExtHook) throw new Error(`reload failed using ${leakedSecret}`);
      hookEvents.push(`ext:${name}`);
    },
    sanitizeError: (msg) => {
      const redacted = msg.replaceAll(leakedSecret, '[REDACTED]');
      sanitizedLogs.push(redacted);
      return redacted;
    },
  });
  const api = makeClient(routes, PERSON);

  // CSRF: non-JSON Content-Type rejected with 415, cross-site Sec-Fetch-Site rejected with 403.
  const textPlain = await api('http://x/config/general', {
    method: 'PATCH',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ defaultPermissions: 'ask' }),
  });
  assert.equal(textPlain.status, 415);

  const formBody = await api('http://x/config/onboarding/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(formBody.status, 415);

  const crossSite = await api('http://x/config/onboarding/complete', {
    method: 'POST',
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  const crossSiteDel = await api('http://x/config/secrets/custom/x', {
    method: 'DELETE',
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossSiteDel.status, 403);

  // Malformed JSON on secret PUT returns static 'invalid JSON body' without echoing secret snippet.
  const badJson = await api('http://x/config/secrets/custom/x', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: `{"source":"stored","value":"${leakedSecret}`,
  });
  assert.equal(badJson.status, 400);
  const badJsonText = await badJson.text();
  assert.ok(!badJsonText.includes(leakedSecret), '400 response must never reflect secret snippets');
  assert.ok(badJsonText.includes('invalid JSON body'));

  // Secret PUT/DELETE for ext:* and provider:* trigger lifecycle hooks.
  const extSecPut = await api('http://x/config/secrets/ext:github/x', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source: 'stored', value: 'ghp_ext_secret_1111' }),
  });
  assert.equal(extSecPut.status, 200);
  const extSecDel = await api('http://x/config/secrets/ext:github/x', { method: 'DELETE' });
  assert.equal(extSecDel.status, 200);

  const provSecPut = await api('http://x/config/secrets/provider:local/apiKey', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source: 'stored', value: 'sk-provider-1111' }),
  });
  assert.equal(provSecPut.status, 200);
  const provSecDel = await api('http://x/config/secrets/provider:local/apiKey', { method: 'DELETE' });
  assert.equal(provSecDel.status, 200);
  assert.deepEqual(hookEvents, ['ext:github', 'ext:github', 'provider:local', 'provider:local']);

  // Unexpected 500 error from onExtensionChange does NOT echo secret in HTTP 500 body.
  failExtHook = true;
  const boom = await api('http://x/config/secrets/ext:github/x', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source: 'stored', value: 'ghp_ext_secret_2222' }),
  });
  assert.equal(boom.status, 500);
  const boomText = await boom.text();
  assert.ok(!boomText.includes(leakedSecret), '500 response must not echo secret');
  assert.ok(boomText.includes('internal server error'));
  assert.ok(sanitizedLogs.some((m) => m.includes('[REDACTED]') && !m.includes(leakedSecret)));

  store.close();
});

test('config routes send Cache-Control: no-store and roll back failed PATCH /config/extensions/:name reloads', async () => {
  const dataDir = makeTempDir('quack-cfg-rollback-');
  const store = openConfigStore({ dataDir, manifests: MANIFESTS, env: {} });
  let shouldFail = false;
  const routes = createConfigRoutes({
    store,
    getLoaded: () => new Set(['github']),
    onExtensionChange: async () => {
      if (shouldFail) throw new Error('extension mount failed');
    },
  });
  const api = makeClient(routes, PERSON);
  const anonApi = makeClient(routes, undefined);

  // All /config* responses carry Cache-Control: no-store, including 200, 401, and 404.
  const snapRes = await api('http://x/config');
  assert.equal(snapRes.status, 200);
  assert.equal(snapRes.headers.get('cache-control'), 'no-store');

  const unauthRes = await anonApi('http://x/config');
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.headers.get('cache-control'), 'no-store');
  assert.equal(unauthRes.headers.get('www-authenticate'), 'Bearer');

  const notFoundRes = await api('http://x/config/nope');
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFoundRes.headers.get('cache-control'), 'no-store');

  // First-time PATCH fails reload -> rolled back cleanly with no lingering config or secret.
  shouldFail = true;
  const firstFail = await api('http://x/config/extensions/github', {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      values: { owner: 'broken-first' },
      secrets: { token: { source: 'stored', value: 'ghp_first_fail_1111' } },
    }),
  });
  assert.equal(firstFail.status, 500);
  assert.equal(firstFail.headers.get('cache-control'), 'no-store');
  assert.equal(store.resolveSecret('ext:github', 'token'), undefined);
  assert.deepEqual(store.getSnapshot().extensions[0]?.values, {});

  // Successful PATCH persists values and secret.
  shouldFail = false;
  const okPatch = await api('http://x/config/extensions/github', {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      values: { owner: 'good-owner' },
      secrets: { token: { source: 'stored', value: 'ghp_good_secret_1234' } },
    }),
  });
  assert.equal(okPatch.status, 200);
  assert.equal(okPatch.headers.get('cache-control'), 'no-store');

  // Subsequent failing PATCH rolls back both values and secret to the previous good state.
  shouldFail = true;
  const secondFail = await api('http://x/config/extensions/github', {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      values: { owner: 'broken-second' },
      secrets: { token: { source: 'stored', value: 'ghp_broken_9999' } },
    }),
  });
  assert.equal(secondFail.status, 500);
  assert.equal(store.resolveSecret('ext:github', 'token'), 'ghp_good_secret_1234');
  assert.deepEqual(store.getSnapshot().extensions[0]?.values, { owner: 'good-owner' });

  store.close();
});

test('config routes roll back PUT and DELETE /config/secrets/:scope/:key when notifySecretScopeChange throws', async () => {
  const dataDir = makeTempDir('quack-cfg-secret-rollback-');
  const store = openConfigStore({ dataDir, manifests: MANIFESTS, env: { EXT_ENV_TOK: 'from-env' } });
  let extErr: Error | undefined;
  let provErr: Error | undefined;
  const routes = createConfigRoutes({
    store,
    getLoaded: () => new Set(['github']),
    onExtensionChange: async () => { if (extErr) throw extErr; },
    onProviderChange: async () => { if (provErr) throw provErr; },
  });
  const api = makeClient(routes, PERSON);

  // First-time ext secret PUT failure rolls back cleanly without persisting the secret.
  extErr = new ConfigError(422, 'invalid github token');
  const firstPut = await api('http://x/config/secrets/ext:github/token', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source: 'stored', value: 'ghp_bad_first_1111' }),
  });
  assert.equal(firstPut.status, 422);
  assert.equal(store.resolveSecret('ext:github', 'token'), undefined);

  // Save a valid ext secret, then verify failing overwrite PUT and failing DELETE both restore it.
  extErr = undefined;
  assert.equal((await api('http://x/config/secrets/ext:github/token', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source: 'stored', value: 'ghp_good_2222' }),
  })).status, 200);

  extErr = new Error('reload crashed');
  const badOverwrite = await api('http://x/config/secrets/ext:github/token', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source: 'stored', value: 'ghp_broken_3333' }),
  });
  assert.equal(badOverwrite.status, 500);
  assert.equal(store.resolveSecret('ext:github', 'token'), 'ghp_good_2222');

  const blockedDelete = await api('http://x/config/secrets/ext:github/token', { method: 'DELETE' });
  assert.equal(blockedDelete.status, 409);
  assert.equal(((await blockedDelete.json()) as { code: string }).code, 'secret_in_use');

  extErr = new ConfigError(422, 'cannot drop active token');
  const badDelete = await api('http://x/config/secrets/ext:github/token?force=true', { method: 'DELETE' });
  assert.equal(badDelete.status, 422);
  assert.equal(store.resolveSecret('ext:github', 'token'), 'ghp_good_2222');

  // Provider secret PUT (new + overwrite) and DELETE also roll back cleanly for stored and env sources.
  provErr = new ConfigError(422, 'provider reload rejected');
  const badProvNew = await api('http://x/config/secrets/provider:local/apiKey', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source: 'stored', value: 'sk-bad-1111' }),
  });
  assert.equal(badProvNew.status, 422);
  assert.equal(store.resolveSecret('provider:local', 'apiKey'), undefined);

  provErr = undefined;
  assert.equal((await api('http://x/config/secrets/provider:local/apiKey', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source: 'env', key: 'EXT_ENV_TOK' }),
  })).status, 200);

  provErr = new Error('provider reload boom');
  const badProvDel = await api('http://x/config/secrets/provider:local/apiKey', { method: 'DELETE' });
  assert.equal(badProvDel.status, 500);
  assert.equal(store.resolveSecret('provider:local', 'apiKey'), 'from-env');
  const envEntry = store.listSecrets().find((s) => s.scope === 'provider:local' && s.key === 'apiKey');
  assert.equal(envEntry?.ref.source, 'env');

  store.close();
});

test('config routes support ETag/If-Match 412, Idempotency-Key on rotate-key, and 409/?force=true referential integrity', async () => {
  const dataDir = makeTempDir('quack-cfg-precond-');
  let nowMs = 10_000;
  const store = openConfigStore({ dataDir, manifests: MANIFESTS, env: {}, now: () => new Date(nowMs) });
  const routes = createConfigRoutes({ store, getLoaded: () => new Set(['github']), now: () => nowMs });
  const api = makeClient(routes, PERSON);

  // GET /config returns a deterministic weak ETag.
  const g1 = await api('http://x/config');
  assert.equal(g1.status, 200);
  const etag1 = g1.headers.get('etag');
  assert.ok(etag1 && etag1.startsWith('W/"'));

  // Stale If-Match returns 412 RFC 9457 Problem JSON without mutating state.
  const staleGen = await api('http://x/config/general', {
    method: 'PATCH',
    headers: { ...JSON_HEADERS, 'if-match': 'W/"stale-etag"' },
    body: JSON.stringify({ defaultPermissions: 'ask' }),
  });
  assert.equal(staleGen.status, 412);
  assert.equal(staleGen.headers.get('content-type'), 'application/problem+json');
  assert.equal(((await staleGen.json()) as { code: string }).code, 'precondition_failed');
  assert.equal(store.getSnapshot().general.defaultPermissions, 'auto');

  // Matching If-Match succeeds on PATCH /config/general and changes the ETag.
  const okGen = await api('http://x/config/general', {
    method: 'PATCH',
    headers: { ...JSON_HEADERS, 'if-match': etag1 },
    body: JSON.stringify({ defaultModel: 'local/qwen', defaultPermissions: 'ask' }),
  });
  assert.equal(okGen.status, 200);
  const etag2 = (await api('http://x/config')).headers.get('etag')!;
  assert.notEqual(etag2, etag1);

  // PUT /config/providers/:id rejects stale If-Match (412) and accepts current ETag.
  const staleProv = await api('http://x/config/providers/local', {
    method: 'PUT',
    headers: { ...JSON_HEADERS, 'if-match': etag1 },
    body: JSON.stringify({ baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: 'sk-local-1234' } }),
  });
  assert.equal(staleProv.status, 412);
  assert.equal(store.getSnapshot().providers.length, 0);

  const okProv = await api('http://x/config/providers/local', {
    method: 'PUT',
    headers: { ...JSON_HEADERS, 'if-match': etag2 },
    body: JSON.stringify({ baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: 'sk-local-1234' } }),
  });
  assert.equal(okProv.status, 200);
  const etag3 = (await api('http://x/config')).headers.get('etag')!;

  // PATCH /config/extensions/:name rejects stale If-Match (412) and accepts wildcard *.
  const staleExt = await api('http://x/config/extensions/github', {
    method: 'PATCH',
    headers: { ...JSON_HEADERS, 'if-match': etag1 },
    body: JSON.stringify({ values: { owner: 'alice' } }),
  });
  assert.equal(staleExt.status, 412);
  const okExt = await api('http://x/config/extensions/github', {
    method: 'PATCH',
    headers: { ...JSON_HEADERS, 'if-match': '*' },
    body: JSON.stringify({ values: { owner: 'alice' } }),
  });
  assert.equal(okExt.status, 200);
  assert.notEqual((await api('http://x/config')).headers.get('etag'), etag3);

  // Referential integrity on active provider secret DELETE: 409 without force, 200 with ?force=true.
  const sec409 = await api('http://x/config/secrets/provider:local/apiKey', { method: 'DELETE' });
  assert.equal(sec409.status, 409);
  assert.equal(sec409.headers.get('content-type'), 'application/problem+json');
  assert.equal(((await sec409.json()) as { code: string }).code, 'secret_in_use');
  assert.equal((await api('http://x/config/secrets/provider:local/apiKey?force=true', { method: 'DELETE' })).status, 200);

  // POST /config/rotate-key replays identical retries with Idempotency-Replayed: true and rejects payload mismatch with 409.
  const rot1 = await api('http://x/config/rotate-key', {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'idempotency-key': 'rot-1' },
    body: '{}',
  });
  assert.equal(rot1.status, 200);
  assert.equal(rot1.headers.get('idempotency-replayed'), null);
  assert.equal(((await rot1.json()) as { masterKey: { keyVersion: number } }).masterKey.keyVersion, 2);

  const rotReplay = await api('http://x/config/rotate-key', {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'idempotency-key': 'rot-1' },
    body: '{}',
  });
  assert.equal(rotReplay.status, 200);
  assert.equal(rotReplay.headers.get('idempotency-replayed'), 'true');
  assert.equal(((await rotReplay.json()) as { masterKey: { keyVersion: number } }).masterKey.keyVersion, 2);

  const rotConflict = await api('http://x/config/rotate-key', {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'idempotency-key': 'rot-1' },
    body: JSON.stringify({ newKey: 'a'.repeat(64) }),
  });
  assert.equal(rotConflict.status, 409);
  assert.equal(rotConflict.headers.get('content-type'), 'application/problem+json');
  assert.equal(((await rotConflict.json()) as { code: string }).code, 'idempotency_conflict');

  // After TTL expires, the same key performs a fresh rotation.
  nowMs += 16 * 60_000;
  const rotAfterTtl = await api('http://x/config/rotate-key', {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'idempotency-key': 'rot-1' },
    body: '{}',
  });
  assert.equal(rotAfterTtl.status, 200);
  assert.equal(rotAfterTtl.headers.get('idempotency-replayed'), null);
  assert.equal(((await rotAfterTtl.json()) as { masterKey: { keyVersion: number } }).masterKey.keyVersion, 3);

  store.close();
});
