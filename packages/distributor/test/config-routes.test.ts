import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { after, test } from 'node:test';
import { inProcessFetch, type ConfigSnapshot, type ExtensionManifest, type Principal } from '@quack/sdk';
import { createFakeClock, createJsonClient, jsonRes, tempDirs } from '@quack/sdk/testing';
import { createConfigRoutes, type ConfigPrincipal } from '../src/config-routes.ts';
import { ConfigError, openConfigStore } from '../src/config-store.ts';

const dirs = tempDirs();
const cleanups: Array<() => void> = [];
after(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  dirs.cleanup();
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

function makeClient(routes: ReturnType<typeof createConfigRoutes>, who?: ConfigPrincipal) {
  return createJsonClient('http://x', {
    fetch: inProcessFetch(async (req, res) => {
      if (!(await routes(req, res, who))) res.writeHead(404).end('unhandled');
    }),
  });
}

function setupConfig(opts: {
  storeOpts?: Partial<Parameters<typeof openConfigStore>[0]>;
  routeOpts?: Partial<Parameters<typeof createConfigRoutes>[0]>;
  who?: ConfigPrincipal;
} = {}) {
  const dataDir = dirs.make('quack-cfg-');
  const store = openConfigStore({ dataDir, manifests: MANIFESTS, env: {}, ...opts.storeOpts });
  cleanups.push(() => store.close());
  const routes = createConfigRoutes({ store, getLoaded: () => new Set(['github']), ...opts.routeOpts });
  const api = makeClient(routes, opts.who === undefined && !('who' in opts) ? PERSON : opts.who);
  return { store, routes, api, clientFor: (who?: ConfigPrincipal) => makeClient(routes, who) };
}

async function rawDispatch(
  routes: ReturnType<typeof createConfigRoutes>,
  opts: { method?: string; url: string; headers?: Record<string, string>; body?: string; who?: ConfigPrincipal },
): Promise<{ handled: boolean; status: number; body: string }> {
  const req = Object.assign(Readable.from(opts.body ? [Buffer.from(opts.body)] : []), {
    method: opts.method ?? 'GET', url: opts.url, headers: opts.headers ?? {},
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
  const { routes, clientFor } = setupConfig();
  const anon = clientFor(undefined);
  const session = clientFor({ kind: 'session' });
  const unknown = clientFor({ kind: 'service-bot' });

  const protectedCalls: Array<[string, string, unknown?]> = [
    ['GET', '/config'],
    ['PATCH', '/config/general', { defaultPermissions: 'ask' }],
    ['PUT', '/config/providers/local', { baseUrl: 'http://127.0.0.1:8080' }],
    ['PUT', '/config/secrets/custom/tok', { source: 'stored', value: 'abc1234567' }],
    ['GET', '/config/export'],
    ['GET', '/extensions/search?q=git'],
  ];

  for (const [method, path, body] of protectedCalls) {
    assert.equal((await anon.req(method, path, body)).status, 401);
    assert.equal((await session.req(method, path, body)).status, 403);
    assert.equal((await unknown.req(method, path, body)).status, 403);
  }

  // Protocol-relative URLs fail closed with 400 before URL parsing and never bypass auth.
  for (const who of [undefined, PERSON] as const) {
    const r = await rawDispatch(routes, { url: '//config', who });
    assert.equal(r.handled, true);
    assert.equal(r.status, 400);
  }

  // Unrelated paths fall through without 401/403 even for unauthenticated or session principals.
  for (const client of [session, anon]) {
    const r = await client.get('/sessions');
    assert.equal(r.status, 404);
    assert.equal(r.text, 'unhandled');
  }
});

test('config routes handle CRUD, write-only secrets, key rotation, onboarding, export, and hooks', async () => {
  const hookEvents: string[] = [];
  const secretToken = 'ghp_super_secret_token_abcd';
  const apiKey = 'sk-provider-secret-9876';

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://llm.local/v1/models')) return jsonRes({ data: [{ id: 'qwen-72b', context_length: 131_072 }] });
    return new Response('not found', { status: 404 });
  };

  const { api } = setupConfig({
    storeOpts: { fetch: mockFetch, now: () => new Date('2026-12-23T07:00:00Z') },
    routeOpts: {
      onGeneralChange: (g) => { hookEvents.push(`general:${g.defaultPermissions}`); },
      onProviderChange: (id) => { hookEvents.push(`provider:${id}`); },
      onExtensionChange: async (name) => { hookEvents.push(`ext:${name}`); },
      fetch: mockFetch,
    },
  });

  // GET /config
  const snap = await api.get<ConfigSnapshot>('/config');
  assert.equal(snap.status, 200);
  assert.equal(snap.json.onboardingNeeded, true);
  assert.equal(snap.json.general.defaultPermissions, 'auto');

  // PATCH /config/general
  const gen = await api.patch<{ general: ConfigSnapshot['general'] }>('/config/general', { defaultModel: 'local/qwen-72b', defaultPermissions: 'ask' });
  assert.equal(gen.status, 200);
  assert.deepEqual(gen.json.general, { defaultModel: 'local/qwen-72b', defaultPermissions: 'ask' });
  assert.ok(hookEvents.includes('general:ask'));

  // PUT /config/providers/:id — response must redact apiKey.
  const putProv = await api.put('/config/providers/local', { name: 'Local LLM', baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: apiKey } });
  assert.equal(putProv.status, 200);
  assert.ok(!putProv.text.includes(apiKey), 'PUT provider response must never echo plaintext secret');
  assert.ok(putProv.text.includes('••••9876'));
  assert.ok(hookEvents.includes('provider:local'));

  // POST /config/providers/test
  const testRes = await api.post<{ ok: boolean; models: Array<{ id: string; contextWindow?: number }> }>('/config/providers/test', { id: 'local', baseUrl: 'https://llm.local/v1' });
  assert.equal(testRes.status, 200);
  assert.equal(testRes.json.ok, true);
  assert.deepEqual(testRes.json.models, [{ id: 'qwen-72b', contextWindow: 131_072 }]);

  // PATCH /config/extensions/:name — response must never echo plaintext secret.
  const extRes = await api.patch('/config/extensions/github', { values: { owner: 'fagerbergj' }, secrets: { token: { source: 'stored', value: secretToken } } });
  assert.equal(extRes.status, 200);
  assert.ok(!extRes.text.includes(secretToken), 'PATCH extension response must never echo plaintext secret');
  assert.ok(extRes.text.includes('••••abcd'));
  assert.ok(hookEvents.includes('ext:github'));

  // PUT & DELETE /config/secrets/:scope/:key — write-only response.
  const secPut = await api.put('/config/secrets/custom/webhook', { source: 'stored', value: 'whsec_1234567890' });
  assert.equal(secPut.status, 200);
  assert.ok(!secPut.text.includes('whsec_1234567890'), 'PUT secret response must never echo plaintext');
  assert.ok(secPut.text.includes('••••7890'));
  assert.equal((await api.del('/config/secrets/custom/webhook')).status, 200);
  assert.equal((await api.del('/config/secrets/custom/webhook')).status, 404);

  // POST /config/rotate-key
  const rot = await api.post<{ masterKey: { keyVersion: number } }>('/config/rotate-key', {});
  assert.equal(rot.status, 200);
  assert.equal(rot.json.masterKey.keyVersion, 2);

  // Onboarding complete & reset
  const comp = await api.post('/config/onboarding/complete');
  assert.equal(comp.status, 200);
  assert.deepEqual(comp.json, { onboardingNeeded: false });
  const reset = await api.post('/config/onboarding/reset');
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.json, { onboardingNeeded: true });

  // GET /config/export — zero plaintext secrets.
  const exp = await api.get('/config/export');
  assert.equal(exp.status, 200);
  assert.ok(!exp.text.includes(apiKey));
  assert.ok(!exp.text.includes(secretToken));

  // DELETE /config/providers/:id — blocked with 409 while referenced by defaultModel, succeeds with ?force=true.
  const delBlocked = await api.del<{ code: string }>('/config/providers/local');
  assert.equal(delBlocked.status, 409);
  assert.equal(delBlocked.json.code, 'provider_in_use');
  assert.equal((await api.del('/config/providers/local?force=true')).status, 200);
  assert.equal((await api.del('/config/providers/local')).status, 404);

  // Method not allowed & unknown route
  const wrongMethod = await api.post('/config', {});
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  assert.equal((await api.get('/config/does-not-exist')).status, 404);
});

test('GET /extensions/search sanitizes links, caps query/body, forbids redirects, and returns generic 502', async () => {
  let mode: 'ok' | 'status' | 'throw' | 'oversized' = 'ok';
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    capturedInit = init;
    if (mode === 'throw') throw new Error('dns failure internal-host:1234');
    if (mode === 'status') return new Response('bad gateway', { status: 503 });
    if (mode === 'oversized') return new Response('x'.repeat(1024 * 1024 + 64), { status: 200 });
    return jsonRes({
      objects: [{
        package: {
          name: 'quack-ext-slack', version: '1.4.0', description: 'Slack alerts for Quack',
          author: { name: 'Ada Lovelace' }, date: '2026-12-01T00:00:00Z',
          links: { npm: 'https://www.npmjs.com/package/quack-ext-slack', homepage: 'http://slack.example.com', xss: 'javascript:alert(1)', dataUri: 'data:text/html,<script>alert(1)</script>', broken: 'not a url' },
        },
      }],
    });
  };

  const { api } = setupConfig({ storeOpts: { manifests: undefined }, routeOpts: { getLoaded: () => new Set(), fetch: mockFetch }, who: { kind: 'tailnet' } });

  const ok = await api.get<{ query: string; results: Array<{ name: string; version: string; author?: string; links?: Record<string, string> }> }>('/extensions/search?q=slack+alerts');
  assert.equal(ok.status, 200);
  assert.equal(capturedInit?.redirect, 'error');
  assert.equal(capturedUrl, 'https://registry.npmjs.org/-/v1/search?text=keywords:quack-extension+slack%20alerts&size=20');
  assert.equal(ok.json.query, 'slack alerts');
  assert.equal(ok.json.results.length, 1);
  assert.equal(ok.json.results[0]?.name, 'quack-ext-slack');
  assert.equal(ok.json.results[0]?.author, 'Ada Lovelace');
  assert.deepEqual(ok.json.results[0]?.links, { npm: 'https://www.npmjs.com/package/quack-ext-slack', homepage: 'http://slack.example.com' });

  // Oversized queries are capped to 128 chars and control chars are stripped.
  const capped = await api.get<{ query: string }>(`/extensions/search?q=${encodeURIComponent(`${'a'.repeat(160)}\x00\x07\n`)}`);
  assert.equal(capped.status, 200);
  assert.equal(capped.json.query.length, 128);
  assert.equal(capped.json.query, 'a'.repeat(128));

  mode = 'oversized';
  const tooBig = await api.get<{ detail: string }>('/extensions/search?q=slack');
  assert.equal(tooBig.status, 502);
  assert.equal(tooBig.json.detail, 'npm registry search failed');

  mode = 'status';
  assert.equal((await api.get('/extensions/search?q=slack')).status, 502);

  mode = 'throw';
  const badNet = await api.get('/extensions/search?q=slack');
  assert.equal(badNet.status, 502);
  assert.ok(!badNet.text.includes('internal-host'), '502 must not reflect raw upstream error messages');
  assert.ok(badNet.text.includes('npm registry search failed'));
});

test('config routes enforce CSRF checks, static JSON parse errors, secret hooks, and redacted 500s', async () => {
  const hookEvents: string[] = [];
  const sanitizedLogs: string[] = [];
  let failExtHook = false;
  const leakedSecret = 'sk_live_very_secret_value_999';

  const { api } = setupConfig({
    routeOpts: {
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
    },
  });

  // CSRF: non-JSON Content-Type rejected with 415, cross-site Sec-Fetch-Site rejected with 403.
  assert.equal((await api.patch('/config/general', JSON.stringify({ defaultPermissions: 'ask' }), { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await api.post('/config/onboarding/complete', undefined, { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await api.post('/config/onboarding/complete', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await api.del('/config/secrets/custom/x', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);

  // Malformed JSON on secret PUT returns static 'invalid JSON body' without echoing secret snippet.
  const badJson = await api.put('/config/secrets/custom/x', `{"source":"stored","value":"${leakedSecret}`, { 'content-type': 'application/json' });
  assert.equal(badJson.status, 400);
  assert.ok(!badJson.text.includes(leakedSecret), '400 response must never reflect secret snippets');
  assert.ok(badJson.text.includes('invalid JSON body'));

  // Secret PUT/DELETE for ext:* and provider:* trigger lifecycle hooks.
  assert.equal((await api.put('/config/secrets/ext:github/x', { source: 'stored', value: 'ghp_ext_secret_1111' })).status, 200);
  assert.equal((await api.del('/config/secrets/ext:github/x')).status, 200);
  assert.equal((await api.put('/config/secrets/provider:local/apiKey', { source: 'stored', value: 'sk-provider-1111' })).status, 200);
  assert.equal((await api.del('/config/secrets/provider:local/apiKey')).status, 200);
  assert.deepEqual(hookEvents, ['ext:github', 'ext:github', 'provider:local', 'provider:local']);

  // Unexpected 500 error from onExtensionChange does NOT echo secret in HTTP 500 body.
  failExtHook = true;
  const boom = await api.put('/config/secrets/ext:github/x', { source: 'stored', value: 'ghp_ext_secret_2222' });
  assert.equal(boom.status, 500);
  assert.ok(!boom.text.includes(leakedSecret), '500 response must not echo secret');
  assert.ok(boom.text.includes('internal server error'));
  assert.ok(sanitizedLogs.some((m) => m.includes('[REDACTED]') && !m.includes(leakedSecret)));
});

test('config routes send Cache-Control: no-store and roll back failed PATCH /config/extensions/:name reloads', async () => {
  let shouldFail = false;
  const { store, api, clientFor } = setupConfig({
    routeOpts: { onExtensionChange: async () => { if (shouldFail) throw new Error('extension mount failed'); } },
  });
  const anonApi = clientFor(undefined);

  // All /config* responses carry Cache-Control: no-store, including 200, 401, and 404.
  for (const [res, wantStatus] of [[await api.get('/config'), 200], [await anonApi.get('/config'), 401], [await api.get('/config/nope'), 404]] as const) {
    assert.equal(res.status, wantStatus);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    if (wantStatus === 401) assert.equal(res.headers.get('www-authenticate'), 'Bearer');
  }

  // First-time PATCH fails reload -> rolled back cleanly with no lingering config or secret.
  shouldFail = true;
  const firstFail = await api.patch('/config/extensions/github', { values: { owner: 'broken-first' }, secrets: { token: { source: 'stored', value: 'ghp_first_fail_1111' } } });
  assert.equal(firstFail.status, 500);
  assert.equal(firstFail.headers.get('cache-control'), 'no-store');
  assert.equal(store.resolveSecret('ext:github', 'token'), undefined);
  assert.deepEqual(store.getSnapshot().extensions[0]?.values, {});

  // Successful PATCH persists values and secret.
  shouldFail = false;
  const okPatch = await api.patch('/config/extensions/github', { values: { owner: 'good-owner' }, secrets: { token: { source: 'stored', value: 'ghp_good_secret_1234' } } });
  assert.equal(okPatch.status, 200);
  assert.equal(okPatch.headers.get('cache-control'), 'no-store');

  // Subsequent failing PATCH rolls back both values and secret to the previous good state.
  shouldFail = true;
  const secondFail = await api.patch('/config/extensions/github', { values: { owner: 'broken-second' }, secrets: { token: { source: 'stored', value: 'ghp_broken_9999' } } });
  assert.equal(secondFail.status, 500);
  assert.equal(store.resolveSecret('ext:github', 'token'), 'ghp_good_secret_1234');
  assert.deepEqual(store.getSnapshot().extensions[0]?.values, { owner: 'good-owner' });
});

test('config routes roll back PUT and DELETE /config/secrets/:scope/:key when notifySecretScopeChange throws', async () => {
  let extErr: Error | undefined;
  let provErr: Error | undefined;
  const { store, api } = setupConfig({
    storeOpts: { env: { EXT_ENV_TOK: 'from-env' } },
    routeOpts: {
      onExtensionChange: async () => { if (extErr) throw extErr; },
      onProviderChange: async () => { if (provErr) throw provErr; },
    },
  });

  // First-time ext secret PUT failure rolls back cleanly without persisting the secret.
  extErr = new ConfigError(422, 'invalid github token');
  assert.equal((await api.put('/config/secrets/ext:github/token', { source: 'stored', value: 'ghp_bad_first_1111' })).status, 422);
  assert.equal(store.resolveSecret('ext:github', 'token'), undefined);

  // Save a valid ext secret, then verify failing overwrite PUT and failing DELETE both restore it.
  extErr = undefined;
  assert.equal((await api.put('/config/secrets/ext:github/token', { source: 'stored', value: 'ghp_good_2222' })).status, 200);

  extErr = new Error('reload crashed');
  assert.equal((await api.put('/config/secrets/ext:github/token', { source: 'stored', value: 'ghp_broken_3333' })).status, 500);
  assert.equal(store.resolveSecret('ext:github', 'token'), 'ghp_good_2222');

  const blockedDelete = await api.del<{ code: string }>('/config/secrets/ext:github/token');
  assert.equal(blockedDelete.status, 409);
  assert.equal(blockedDelete.json.code, 'secret_in_use');

  extErr = new ConfigError(422, 'cannot drop active token');
  assert.equal((await api.del('/config/secrets/ext:github/token?force=true')).status, 422);
  assert.equal(store.resolveSecret('ext:github', 'token'), 'ghp_good_2222');

  // Provider secret PUT (new + overwrite) and DELETE also roll back cleanly for stored and env sources.
  provErr = new ConfigError(422, 'provider reload rejected');
  assert.equal((await api.put('/config/secrets/provider:local/apiKey', { source: 'stored', value: 'sk-bad-1111' })).status, 422);
  assert.equal(store.resolveSecret('provider:local', 'apiKey'), undefined);

  provErr = undefined;
  assert.equal((await api.put('/config/secrets/provider:local/apiKey', { source: 'env', key: 'EXT_ENV_TOK' })).status, 200);

  provErr = new Error('provider reload boom');
  assert.equal((await api.del('/config/secrets/provider:local/apiKey')).status, 500);
  assert.equal(store.resolveSecret('provider:local', 'apiKey'), 'from-env');
  assert.equal(store.listSecrets().find((s) => s.scope === 'provider:local' && s.key === 'apiKey')?.ref.source, 'env');
});

test('config routes support ETag/If-Match 412, Idempotency-Key on rotate-key, and 409/?force=true referential integrity', async () => {
  const clock = createFakeClock(10_000);
  const { store, api } = setupConfig({ storeOpts: { now: clock.date }, routeOpts: { now: clock.now } });

  // GET /config returns a deterministic weak ETag.
  const g1 = await api.get('/config');
  assert.equal(g1.status, 200);
  const etag1 = g1.headers.get('etag')!;
  assert.ok(etag1 && etag1.startsWith('W/"'));

  // Stale If-Match returns 412 RFC 9457 Problem JSON without mutating state.
  const staleGen = await api.patch<{ code: string }>('/config/general', { defaultPermissions: 'ask' }, { 'if-match': 'W/"stale-etag"' });
  assert.equal(staleGen.status, 412);
  assert.equal(staleGen.headers.get('content-type'), 'application/problem+json');
  assert.equal(staleGen.json.code, 'precondition_failed');
  assert.equal(store.getSnapshot().general.defaultPermissions, 'auto');

  // Matching If-Match succeeds on PATCH /config/general and returns the fresh ETag directly.
  const genRes = await api.patch('/config/general', { defaultModel: 'local/qwen', defaultPermissions: 'ask' }, { 'if-match': etag1 });
  assert.equal(genRes.status, 200);
  const etag2 = genRes.headers.get('etag')!;
  assert.ok(etag2 && etag2.startsWith('W/"'));
  assert.notEqual(etag2, etag1);
  assert.equal(etag2, (await api.get('/config')).headers.get('etag'));

  // PUT /config/providers/:id rejects stale If-Match (412), accepts etag2 directly, and returns fresh etag3.
  const provBody = { baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: 'sk-local-1234' } };
  assert.equal((await api.put('/config/providers/local', provBody, { 'if-match': etag1 })).status, 412);
  assert.equal(store.getSnapshot().providers.length, 0);
  const provRes = await api.put('/config/providers/local', provBody, { 'if-match': etag2 });
  assert.equal(provRes.status, 200);
  const etag3 = provRes.headers.get('etag')!;
  assert.ok(etag3 && etag3.startsWith('W/"'));
  assert.notEqual(etag3, etag2);
  assert.equal(etag3, (await api.get('/config')).headers.get('etag'));

  // PATCH /config/extensions/:name rejects stale If-Match (412), accepts etag3 or *, and returns fresh ETag.
  assert.equal((await api.patch('/config/extensions/github', { values: { owner: 'alice' } }, { 'if-match': etag1 })).status, 412);
  const extPatchRes = await api.patch('/config/extensions/github', { values: { owner: 'alice' } }, { 'if-match': etag3 });
  assert.equal(extPatchRes.status, 200);
  const etag4 = extPatchRes.headers.get('etag')!;
  assert.ok(etag4 && etag4.startsWith('W/"'));
  assert.notEqual(etag4, etag3);
  assert.equal(etag4, (await api.get('/config')).headers.get('etag'));
  assert.equal((await api.patch('/config/extensions/github', { values: { owner: 'bob' } }, { 'if-match': '*' })).status, 200);

  // Referential integrity on active provider secret DELETE: 409 without force, 200 with ?force=true.
  const sec409 = await api.del<{ code: string }>('/config/secrets/provider:local/apiKey');
  assert.equal(sec409.status, 409);
  assert.equal(sec409.headers.get('content-type'), 'application/problem+json');
  assert.equal(sec409.json.code, 'secret_in_use');
  assert.equal((await api.del('/config/secrets/provider:local/apiKey?force=true')).status, 200);

  // POST /config/rotate-key replays identical retries with Idempotency-Replayed: true and rejects payload mismatch with 409.
  const rot1 = await api.post<{ masterKey: { keyVersion: number } }>('/config/rotate-key', {}, { 'idempotency-key': 'rot-1' });
  assert.equal(rot1.status, 200);
  assert.equal(rot1.headers.get('idempotency-replayed'), null);
  assert.equal(rot1.json.masterKey.keyVersion, 2);

  const rotReplay = await api.post<{ masterKey: { keyVersion: number } }>('/config/rotate-key', {}, { 'idempotency-key': 'rot-1' });
  assert.equal(rotReplay.status, 200);
  assert.equal(rotReplay.headers.get('idempotency-replayed'), 'true');
  assert.equal(rotReplay.json.masterKey.keyVersion, 2);

  const rotConflict = await api.post<{ code: string }>('/config/rotate-key', { newKey: 'a'.repeat(64) }, { 'idempotency-key': 'rot-1' });
  assert.equal(rotConflict.status, 409);
  assert.equal(rotConflict.headers.get('content-type'), 'application/problem+json');
  assert.equal(rotConflict.json.code, 'idempotency_conflict');

  // After TTL expires, the same key performs a fresh rotation.
  clock.advance(16 * 60_000);
  const rotAfterTtl = await api.post<{ masterKey: { keyVersion: number } }>('/config/rotate-key', {}, { 'idempotency-key': 'rot-1' });
  assert.equal(rotAfterTtl.status, 200);
  assert.equal(rotAfterTtl.headers.get('idempotency-replayed'), null);
  assert.equal(rotAfterTtl.json.masterKey.keyVersion, 3);
});
