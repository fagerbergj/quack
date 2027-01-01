import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { AgentError, createDistributor, credentialBroker, processDriver } from '../src/index.ts';
import { initSentry, parseDsn, scrubSentryEvent, sentryRoutes } from '../src/sentry.ts';
import { PERSON, PROXY_SECRET } from './fixtures/proxy.ts';

const WEB_DSN = 'https://pub123key@glitchtip.hs.internal/7';
const ENVELOPE_URL = 'https://glitchtip.hs.internal/api/7/envelope/';

const cleanups: Array<() => Promise<unknown> | void> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'quack-sentry-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function bindLoopback(srv: Server, registerClose = true): Promise<string> {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  if (registerClose) cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

async function listenRoute(handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>) {
  const srv = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled && !res.writableEnded) res.writeHead(404).end('unhandled');
    });
  });
  return bindLoopback(srv);
}

function makeEnvelope(header: unknown, payload = '{"type":"event"}\n{"message":"boom"}'): string {
  return `${JSON.stringify(header)}\n${payload}`;
}

test('parseDsn parses valid http/https DSNs and rejects malformed ones', () => {
  assert.deepEqual(parseDsn(WEB_DSN), {
    origin: 'https://glitchtip.hs.internal',
    publicKey: 'pub123key',
    projectId: '7',
    envelopeUrl: ENVELOPE_URL,
  });

  assert.deepEqual(parseDsn('http://key_1@100.64.0.6:8000/42/'), {
    origin: 'http://100.64.0.6:8000',
    publicKey: 'key_1',
    projectId: '42',
    envelopeUrl: 'http://100.64.0.6:8000/api/42/envelope/',
  });

  const invalid = [
    '',
    '   ',
    'not-a-url',
    'ftp://pub@glitchtip.hs.internal/1',
    'javascript:alert(1)',
    'https://glitchtip.hs.internal/1',
    'https://pub@glitchtip.hs.internal/',
    'https://pub@glitchtip.hs.internal/abc',
    'https://pub@glitchtip.hs.internal/12abc',
    'https://pub@glitchtip.hs.internal/prefix/7',
  ];
  for (const raw of invalid) {
    assert.equal(parseDsn(raw), undefined, `expected undefined for ${JSON.stringify(raw)}`);
  }
});

test('GET /sentry/config reports disabled when unconfigured or invalid, and enabled config when valid', async () => {
  const disabledBase = await listenRoute(sentryRoutes({}));
  const disabledRes = await fetch(`${disabledBase}/sentry/config`);
  assert.equal(disabledRes.status, 200);
  assert.deepEqual(await disabledRes.json(), { enabled: false });

  const invalidBase = await listenRoute(sentryRoutes({ webDsn: 'not-a-dsn' }));
  const invalidRes = await fetch(`${invalidBase}/sentry/config`);
  assert.equal(invalidRes.status, 200);
  assert.deepEqual(await invalidRes.json(), { enabled: false });

  const enabledBase = await listenRoute(sentryRoutes({ webDsn: WEB_DSN, release: 'sha-abc', environment: 'staging' }));
  const enabledRes = await fetch(`${enabledBase}/sentry/config`);
  assert.equal(enabledRes.status, 200);
  assert.deepEqual(await enabledRes.json(), {
    enabled: true,
    dsn: WEB_DSN,
    tunnel: './sentry/tunnel',
    release: 'sha-abc',
    environment: 'staging',
  });

  const defaultsBase = await listenRoute(sentryRoutes({ webDsn: WEB_DSN }));
  const defaultsRes = await fetch(`${defaultsBase}/sentry/config`);
  assert.deepEqual(await defaultsRes.json(), {
    enabled: true,
    dsn: WEB_DSN,
    tunnel: './sentry/tunnel',
    release: null,
    environment: 'production',
  });

  const wrongMethod = await fetch(`${enabledBase}/sentry/config`, { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
});

test('POST /sentry/tunnel returns 404 when disabled and enforces method and envelope validation', async () => {
  const disabledBase = await listenRoute(sentryRoutes({}));
  const disabledRes = await fetch(`${disabledBase}/sentry/tunnel`, {
    method: 'POST',
    body: makeEnvelope({ dsn: WEB_DSN }),
  });
  assert.equal(disabledRes.status, 404);

  let forwarded = 0;
  const base = await listenRoute(sentryRoutes({
    webDsn: WEB_DSN,
    fetch: async () => {
      forwarded++;
      return new Response('{}', { status: 200 });
    },
  }));

  const wrongMethod = await fetch(`${base}/sentry/tunnel`, { method: 'GET' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');

  for (const badBody of ['', 'not-json\n{}', '[]\n{}', '{"event_id":"1"}\n{}', '{"dsn":123}\n{}']) {
    const res = await fetch(`${base}/sentry/tunnel`, { method: 'POST', body: badBody });
    assert.equal(res.status, 400, `expected 400 for body ${JSON.stringify(badBody)}`);
  }
  assert.equal(forwarded, 0);
});

test('POST /sentry/tunnel rejects DSN mismatches with 403 SSRF guard without calling upstream', async () => {
  let forwarded = 0;
  const base = await listenRoute(sentryRoutes({
    webDsn: WEB_DSN,
    fetch: async () => {
      forwarded++;
      return new Response('{}', { status: 200 });
    },
  }));

  const mismatched = [
    'https://pub123key@evil.example.com/7',
    'http://pub123key@glitchtip.hs.internal/7',
    'https://pub123key@glitchtip.hs.internal:8443/7',
    'https://wrongkey@glitchtip.hs.internal/7',
    'https://pub123key@glitchtip.hs.internal/8',
    'not-even-a-dsn',
  ];
  for (const dsn of mismatched) {
    const res = await fetch(`${base}/sentry/tunnel`, {
      method: 'POST',
      body: makeEnvelope({ dsn }),
    });
    assert.equal(res.status, 403, `expected 403 for mismatched DSN ${dsn}`);
  }
  assert.equal(forwarded, 0);
});

test('POST /sentry/tunnel rejects oversized envelopes with 413 for both declared and chunked bodies', async () => {
  let forwarded = 0;
  const base = await listenRoute(sentryRoutes({
    webDsn: WEB_DSN,
    maxBytes: 128,
    fetch: async () => {
      forwarded++;
      return new Response('{}', { status: 200 });
    },
  }));

  const huge = makeEnvelope({ dsn: WEB_DSN }, 'x'.repeat(256));
  const declaredRes = await fetch(`${base}/sentry/tunnel`, { method: 'POST', body: huge });
  assert.equal(declaredRes.status, 413);

  // Chunked transfer without content-length exercises the streaming size guard.
  const chunkedStatus = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(`${base}/sentry/tunnel`, { method: 'POST', headers: { 'transfer-encoding': 'chunked' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.write(Buffer.from(huge.slice(0, 64)));
    req.write(Buffer.from(huge.slice(64)));
    req.end();
  });
  assert.equal(chunkedStatus, 413);
  assert.equal(forwarded, 0);
});

test('POST /sentry/tunnel forwards raw envelope bytes with Sentry headers and relays upstream response or 502', async () => {
  let seenUrl = '';
  let seenMethod = '';
  let seenContentType = '';
  let seenAuth = '';
  let seenBody = '';
  const base = await listenRoute(sentryRoutes({
    webDsn: WEB_DSN,
    fetch: async (input, init) => {
      seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seenMethod = init?.method ?? '';
      const headers = new Headers(init?.headers);
      seenContentType = headers.get('content-type') ?? '';
      seenAuth = headers.get('x-sentry-auth') ?? '';
      seenBody = Buffer.from(init?.body as Uint8Array).toString('utf8');
      return new Response('{"id":"evt-1"}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  }));

  const rawEnvelope = makeEnvelope({ event_id: 'evt-1', dsn: WEB_DSN }, '{"type":"event"}\n{"exception":{"values":[{"value":"kaboom"}]}}');
  const okRes = await fetch(`${base}/sentry/tunnel`, { method: 'POST', body: rawEnvelope });
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), '{"id":"evt-1"}');
  assert.equal(seenUrl, ENVELOPE_URL);
  assert.equal(seenMethod, 'POST');
  assert.equal(seenContentType, 'application/x-sentry-envelope');
  assert.equal(seenAuth, 'Sentry sentry_version=7, sentry_key=pub123key');
  assert.equal(seenBody, rawEnvelope);

  const downBase = await listenRoute(sentryRoutes({
    webDsn: WEB_DSN,
    fetch: async () => { throw new Error('ECONNREFUSED'); },
  }));
  const downRes = await fetch(`${downBase}/sentry/tunnel`, { method: 'POST', body: rawEnvelope });
  assert.equal(downRes.status, 502);
});

test('distributor gates /sentry/* behind auth, excludes it from serveWeb, and invokes onError only for 5xx', async () => {
  const dataDir = await tempDir();
  const webDir = await tempDir();
  await writeFile(join(webDir, 'index.html'), '<html>SPA</html>');

  const reported: Array<{ err: unknown; context: { method: string; path: string; status: number } }> = [];
  const sentryApi = sentryRoutes({ webDsn: WEB_DSN, release: 'rel-1' });
  const broker = credentialBroker();
  const sessToken = broker.mint('s:1');
  const driver = processDriver({ command: [], dataDir });

  const server = createDistributor(driver, {
    proxySecret: PROXY_SECRET,
    webDir,
    sessions: { sessionOf: broker.sessionOf, crossSession: async () => false },
    routes: async (req, res, who) => {
      if (who && (await sentryApi(req, res))) return true;
      if (req.url === '/boom-500') throw new Error('unexpected crash');
      if (req.url === '/boom-400') throw new AgentError(400, 'bad client input');
      if (req.url === '/boom-post') throw new Error('post handler crash');
      return false;
    },
    onError: (err, context) => { reported.push({ err, context }); },
    setTimer: () => () => {},
    now: () => 0,
  });
  const base = await bindLoopback(server);
  const sessionBase = await bindLoopback(server.sessions, false);

  // Forged identity without proxy secret is rejected.
  const forged = await fetch(`${base}/sentry/config`, { headers: { 'x-authentik-username': 'jason' } });
  assert.equal(forged.status, 401);

  // Session listener cannot reach /sentry/config.
  const fromSession = await fetch(`${sessionBase}/sentry/config`, { headers: { authorization: `Bearer ${sessToken}` } });
  assert.equal(fromSession.status, 403);

  // Authenticated caller reaches /sentry/config, not SPA index.html.
  const cfg = await fetch(`${base}/sentry/config`, { headers: PERSON });
  assert.equal(cfg.status, 200);
  assert.equal((await cfg.json()).enabled, true);

  // Unknown /sentry/* path returns 404 instead of falling through to serveWeb.
  const unknownSentry = await fetch(`${base}/sentry/other`, { headers: PERSON });
  assert.equal(unknownSentry.status, 404);

  // 4xx errors do NOT trigger onError.
  assert.equal((await fetch(`${base}/boom-400`, { headers: PERSON })).status, 400);
  assert.equal((await fetch(`${base}/sessions/missing/approvals`, { headers: PERSON })).status, 404);
  assert.equal(reported.length, 0);

  // 5xx errors DO trigger onError with method, path, and status.
  assert.equal((await fetch(`${base}/boom-500`, { headers: PERSON })).status, 502);
  assert.equal((await fetch(`${base}/boom-post`, { method: 'POST', headers: PERSON })).status, 502);
  assert.equal(reported.length, 2);
  assert.deepEqual(reported.map((r) => r.context), [
    { method: 'GET', path: '/boom-500', status: 502 },
    { method: 'POST', path: '/boom-post', status: 502 },
  ]);
  assert.match((reported[0]!.err as Error).message, /unexpected crash/);
});

test('initSentry returns a handle-free no-op when dsn is unset or blank and scrubSentryEvent redacts headers and secrets', async () => {
  for (const dsn of [undefined, '', '   ']) {
    const handle = initSentry({ dsn });
    assert.equal(handle.enabled, false);
    assert.doesNotThrow(() => handle.captureException(new Error('ignored'), { phase: 'test' }));
    assert.equal(await handle.flush(100), true);
    assert.equal(await handle.close(100), true);
  }

  const event = {
    message: 'failed with token=sk-secret-123',
    request: {
      headers: {
        Authorization: 'Bearer top-secret',
        cookie: 'session=abc',
        'X-Quack-Proxy-Secret': 'proxy-secret',
        'x-authentik-username': 'jason',
        'user-agent': 'quack-test',
      },
    },
    exception: {
      values: [{ value: 'db error sk-secret-123' }],
    },
  };
  const scrubbed = scrubSentryEvent(event, (s) => s.replaceAll('sk-secret-123', '[REDACTED]'));
  assert.equal(scrubbed.message, 'failed with token=[REDACTED]');
  assert.equal(scrubbed.exception?.values?.[0]?.value, 'db error [REDACTED]');
  assert.deepEqual(scrubbed.request?.headers, { 'user-agent': 'quack-test' });
});
