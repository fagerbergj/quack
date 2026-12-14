import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appEndpoint, HttpError, inProcessFetch, invocationRequest, methodNotAllowed, openSqlite, primeSessionEndpoint, resolveWorkflowBundle, safeDecode, safeEqual, sendError, sendProblem, serviceHttp, submitToSession, workflowBundles, type ExtensionManifest } from '../src/index.ts';

async function serve(opts: Parameters<typeof serviceHttp>[0]) {
  const http = serviceHttp(opts);
  const server = createServer((req, res) => {
    if (!http.authorized(req)) { http.send(res, 401, { error: 'unauthorized' }); return; }
    http.json(req).then((b) => http.send(res, 200, { b }), (e) => http.send(res, 400, { error: (e as Error).message }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test('serviceHttp checks the bearer, parses JSON and refuses an oversize body', async () => {
  const s = await serve({ token: 't', maxBody: 8 });
  try {
    assert.equal((await fetch(s.url, { method: 'POST', body: '{}' })).status, 401);
    const ok = await fetch(s.url, { method: 'POST', headers: { authorization: 'Bearer t' }, body: '{"a":1}' });
    assert.deepEqual(await ok.json(), { b: { a: 1 } });
    const big = await fetch(s.url, { method: 'POST', headers: { authorization: 'Bearer t' }, body: '{"a":"xxxxxxxx"}' });
    assert.deepEqual(await big.json(), { error: 'body too large' });
  } finally {
    s.close();
  }
});

test('an oversize body leaves the kept-alive connection usable for the next request', async () => {
  const s = await serve({ token: 't', maxBody: 8 });
  // One socket, so the second request must reuse the one that carried the oversize body.
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const post = (body: string) => new Promise<{ status?: number; text: string; socket: unknown }>((resolve, reject) => {
    const req = request(s.url, { method: 'POST', agent, headers: { authorization: 'Bearer t' } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c)).on('end', () => resolve({ status: res.statusCode, text, socket: req.socket }));
    }).on('error', reject);
    req.end(body);
  });
  try {
    const big = await post(`"${'x'.repeat(4 << 20)}"`);
    const next = await post('{"a":1}');
    assert.deepEqual([big.status, next.status, next.text, next.socket === big.socket], [400, 200, '{"b":{"a":1}}', true]);
  } finally {
    agent.destroy();
    s.close();
  }
});

test('a large reply is gzipped for a client that accepts it and left plain for one that does not', async () => {
  const s = await serve({ token: 't' });
  const body = JSON.stringify({ x: 'a'.repeat(5000) });
  const get = (encoding: string) => new Promise<{ encoding?: string | string[]; bytes: number }>((resolve, reject) => {
    request(s.url, { method: 'POST', headers: { 'accept-encoding': encoding, authorization: 'Bearer t' } }, (res) => {
      let bytes = 0;
      res.on('data', (c: Buffer) => (bytes += c.length)).on('end', () => resolve({ encoding: res.headers['content-encoding'], bytes }));
    }).on('error', reject).end(body);
  });
  try {
    const zipped = await get('gzip, br');
    assert.equal(zipped.encoding, 'gzip');
    assert.ok(zipped.bytes < 500);
    assert.equal((await get('identity')).encoding, undefined);
    assert.deepEqual(await (await fetch(s.url, { method: 'POST', headers: { authorization: 'Bearer t' }, body })).json(), { b: { x: 'a'.repeat(5000) } });
  } finally {
    s.close();
  }
});

test('safeEqual is false for different lengths and values', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'ab'), false);
});

test('submitToSession encodes the key and agent and sends only the given fields', async () => {
  const seen: Array<{ url: string; body: unknown }> = [];
  const fake = (async (url: string, init: RequestInit) => (seen.push({ url, body: JSON.parse(init.body as string) }), new Response('{}'))) as unknown as typeof fetch;
  await submitToSession('http://d', { key: 'a b:1/2', agent: 'x y', input: 'hi', requestId: 'r', whenBusy: 'followUp' }, fake);
  assert.deepEqual(seen, [{ url: 'http://d/sessions/a%20b%3A1%2F2/invocations?agent=x%20y', body: { input: 'hi', requestId: 'r', whenBusy: 'followUp' } }]);
  assert.equal(invocationRequest('http://d', { key: 'k', agent: 'a', input: 'i', requestId: 'r', wait: true }).body, '{"input":"i","requestId":"r","wait":true}');
  const wf = invocationRequest('http://d', { key: 'sleeper:L1:9:lineup', workflow: 'sleeper.lineup', input: '{}', requestId: 'r1' });
  assert.equal(wf.url, 'http://d/sessions/sleeper%3AL1%3A9%3Alineup/invocations?workflow=sleeper.lineup');
  assert.equal(wf.body, '{"input":"{}","requestId":"r1"}');
  assert.throws(() => invocationRequest('http://d', { key: 'k', input: 'i', requestId: 'r' }), /requires agent or workflow/);
});

test('workflowBundles synthesizes session definitions from manifests and resolves canonical names and aliases', () => {
  const manifests: ExtensionManifest[] = [{
    name: 'sleeper',
    workflows: {
      'sleeper.lineup': {
        build: () => ({}),
        env: ['QUACK_EXA_API_KEY'],
        spec: {
          prompt: 'Decide starters.',
          description: 'Weekly lineup.',
          retention: { idleDays: 30 },
          aliases: ['sleeper-lineup'],
          extensions: { judge: { maxRevisions: 1 }, workflows: { decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } }, memory: {} },
        },
      },
      'sleeper.nospec': { build: () => ({}), env: [] },
    },
  }];
  const bundles = workflowBundles(manifests);
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0]!.name, 'sleeper.lineup');
  assert.equal(bundles[0]!.prompt, 'Decide starters.');
  assert.deepEqual(bundles[0]!.definition.extensions, {
    judge: { maxRevisions: 1 },
    workflows: { workflow: 'sleeper.lineup', decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } },
    memory: {},
  });
  assert.equal(resolveWorkflowBundle(bundles, 'sleeper.lineup')?.name, 'sleeper.lineup');
  assert.equal(resolveWorkflowBundle(bundles, 'sleeper-lineup')?.name, 'sleeper.lineup');
  assert.equal(resolveWorkflowBundle(bundles, 'unknown'), undefined);
});

test('problem answers RFC 9457 JSON that still carries error', async () => {
  const server = createServer((_req, res) => serviceHttp().problem(res, 413, 'body too large'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    assert.equal(res.headers.get('content-type'), 'application/problem+json');
    assert.deepEqual(await res.json(), { type: 'about:blank', title: 'Payload Too Large', status: 413, detail: 'body too large', error: 'body too large' });
  } finally {
    server.close();
  }
});

test('inProcessFetch rejects an aborted call while the handler still holds it', async () => {
  const held = inProcessFetch(() => new Promise(() => {}));
  const ctl = new AbortController();
  const call = held('http://app/wait', { method: 'POST', body: '{}', signal: ctl.signal });
  ctl.abort();
  await assert.rejects(call, { name: 'AbortError' });
  await assert.rejects(held('http://app/wait', { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('a handler that answers after the abort neither resolves the call nor throws', async () => {
  let reply!: () => void;
  const send = new Promise<void>((r) => (reply = r));
  let ended!: () => void;
  const done = new Promise<void>((r) => (ended = r));
  const late = inProcessFetch((_req, res) => void send.then(() => (res.writeHead(200), res.end('{}'), ended())));
  const ctl = new AbortController();
  const call = late('http://app/wait', { signal: ctl.signal });
  ctl.abort();
  await assert.rejects(call, { name: 'AbortError' });
  reply();
  await done;
});

test('appEndpoint serves the primed pair, an explicit env as-is, and names the launch variables when unprimed', () => {
  primeSessionEndpoint({ url: 'http://d/', token: 't' });
  assert.deepEqual(appEndpoint('sleeper'), { url: 'http://d/apps/sleeper', token: 't' });
  assert.deepEqual(appEndpoint('sleeper', { QUACK_INDEX_URL: 'http://e', QUACK_INDEX_TOKEN: 'u' }), { url: 'http://e/apps/sleeper', token: 'u' });
  primeSessionEndpoint(undefined);
  assert.throws(() => appEndpoint('sleeper'), /QUACK_SESSION_LISTENER_URL and QUACK_LAUNCH_TOKEN_FILE/);
});

test('sendProblem writes extension members after the standard ones and never lets them replace those', async () => {
  const fetchOf = (extra?: Record<string, unknown>) => inProcessFetch((_req, res) => sendProblem(res, 404, 'unknown ids', extra));
  const plain = await fetchOf()('http://x/');
  assert.deepEqual(await plain.json(), { type: 'about:blank', title: 'Not Found', status: 404, detail: 'unknown ids', error: 'unknown ids' });
  const res = await fetchOf({ ids: ['a'], type: 't', title: 'T', status: 200, detail: 'd', error: 'e' })('http://x/');
  assert.equal(res.headers.get('content-type'), 'application/problem+json');
  assert.deepEqual(await res.json(), { type: 'about:blank', title: 'Not Found', status: 404, detail: 'unknown ids', error: 'unknown ids', ids: ['a'] });
});

test('methodNotAllowed sets Allow and answers 405 problem+json', async () => {
  const res = await inProcessFetch((_req, r) => methodNotAllowed(r, 'GET, PUT'))('http://x/');
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, PUT');
  assert.equal(res.headers.get('content-type'), 'application/problem+json');
  assert.deepEqual(await res.json(), { type: 'about:blank', title: 'Method Not Allowed', status: 405, detail: 'method not allowed', error: 'method not allowed' });
});

test('safeDecode decodes valid percent-encoding and returns undefined on malformed input', () => {
  assert.equal(safeDecode('a%20b%3A1'), 'a b:1');
  assert.equal(safeDecode('%E0%A4%A'), undefined);
});

test('sendError maps HttpError, body too large, SyntaxError, and generic errors to RFC 9457 problems', async () => {
  const call = (err: unknown) => inProcessFetch((_req, res) => sendError(res, err))('http://x/');
  const custom = await call(new HttpError(405, 'method not allowed', { hint: 'use POST' }, { allow: 'POST' }));
  assert.equal(custom.status, 405);
  assert.equal(custom.headers.get('allow'), 'POST');
  assert.equal((await custom.json()).hint, 'use POST');
  assert.equal((await call(new Error('body too large'))).status, 413);
  assert.equal((await call(new SyntaxError('bad json'))).status, 400);
  assert.equal((await call(new Error('boom'))).status, 500);
});

test('openSqlite creates parent dir and sets WAL + busy_timeout on disk, and skips pragmas for :memory:', () => {
  const mem = openSqlite(':memory:', 'CREATE TABLE t (id INTEGER PRIMARY KEY)');
  mem.prepare('INSERT INTO t VALUES (1)').run();
  mem.close();

  const dir = mkdtempSync(join(tmpdir(), 'quack-sqlite-'));
  try {
    const db = openSqlite(join(dir, 'nested', 'store.sqlite'), 'CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const mode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
    const timeout = (db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout;
    assert.equal(mode.toLowerCase(), 'wal');
    assert.equal(timeout, 5000);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
