import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { escapeTerm } from '@quack/sdk';
import { createJsonClient, listenServer, tempDirs } from '@quack/sdk/testing';
import { createCatalog, fileJournal, sessionsApi, sqliteCatalog, type Caller, type CatalogEvent, type SessionsApiDeps } from '../src/index.ts';

const T0 = Date.parse('2026-11-01T00:00:00Z');
const dirs = tempDirs();
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  dirs.cleanup();
});

const deps = { waits: {} as Record<string, { since: number; ahead: number; provider: string; error?: string }>, refuse: undefined as string | undefined, answered: [] as unknown[], sessionSays: true as Awaited<ReturnType<SessionsApiDeps['answer']>> };
let base = '';
let http: ReturnType<typeof createJsonClient>;
let catalog: ReturnType<typeof createCatalog>;
let route: ReturnType<typeof sessionsApi>;
const timers = new Set<{ fn: () => void; ms: number }>();
const fire = (ms: number) => [...timers].filter((t) => t.ms === ms).forEach((t) => (timers.delete(t), t.fn()));

const ev = (seq: number, type: string, data: unknown, id = `${type}:${seq}`) => ({ seq, id, at: T0 + seq * 1000, type, data }) as CatalogEvent;
const k = (key: string) => encodeURIComponent(key);

beforeEach(async () => {
  Object.assign(deps, { waits: {}, refuse: undefined, answered: [], sessionSays: true });
  const dir = dirs.make('quack-sessions-api-');
  const store = sqliteCatalog(join(dir, 'c.sqlite'), { currency: 'USD' });
  let n = 0;
  catalog = createCatalog({ store, journal: fileJournal(join(dir, 'journal')), now: () => T0 + 99_000, newId: () => `r${++n}`, log: () => {} });
  const api: SessionsApiDeps = {
    deleteSession: async () => (deps.refuse ? { refused: deps.refuse } : 'deleted'),
    waiting: (key) => deps.waits[key],
    answer: async (_key, _ask, r) => { deps.answered.push(r); return deps.sessionSays; },
    build: () => ({ commit: 'abc123', builtAt: '2026-11-24T00:00:00Z' }),
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.add(t); return () => void timers.delete(t); },
  };
  timers.clear();
  route = sessionsApi(catalog, api);
  const srv = await listenServer((req, res) => {
    const caller = JSON.parse(String(req.headers['x-caller'] ?? '{"kind":"person","id":"jason"}')) as Caller;
    void route(req, res, caller).then((hit) => { if (!hit) res.writeHead(418).end(); });
  });
  base = srv.url;
  http = createJsonClient(base);
  cleanups.push(async () => { route.stop(); await srv.close(); await store.close(); });
  for (const [i, key] of ['sleeper:platinum:1', 'sleeper:platinum:2', 'review:monorepo'].entries()) {
    await catalog.publish(key, [
      ev(1, 'session.created', { agent: 'quack', createdAt: T0 + i }), ev(2, 'title.set', { title: `Title ${i}` }),
      ev(3, 'spend.recorded', { cost: { currencyCode: 'USD', amountMicros: i === 1 ? 9007199254740993n : 1_250_000n }, tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }),
      ev(4, 'artifact.sealed', { kind: 'sleeper.cards', version: 1, hash: 'h', content: `body ${i}`, summary: 'Matchday lineup' }),
      ev(5, 'artifact.delivered', { kind: 'sleeper.cards', version: 1, where: 'sleeper.board', link: 'https://x/1', at: T0 + 6000 }),
    ]);
  }
  await catalog.publish('review:monorepo', [ev(6, 'run.started', { run: 1 }), ev(7, 'ask.opened', { id: 'a-1', type: 'approval', createdAt: T0 + 7000, toolCall: { tool: 'merge', args: { pr: 1 } } })]);
});

const call = async (method: string, path: string, opts: { body?: unknown; caller?: Caller; type?: string; headers?: Record<string, string> } = {}) => {
  const hdrs: Record<string, string> = {
    ...(opts.caller && { 'x-caller': JSON.stringify(opts.caller) }),
    ...(opts.type && { 'content-type': opts.type }),
    ...opts.headers,
  };
  const r = await http.req<Record<string, unknown> & { detail?: string; code?: string }>(method, path, opts.body, hdrs);
  return {
    status: r.status,
    type: r.headers.get('content-type'),
    wwwAuthenticate: r.headers.get('www-authenticate'),
    etag: r.headers.get('etag'),
    idempotencyReplayed: r.headers.get('idempotency-replayed'),
    body: r.json,
  };
};

test('the session list is one keyset page of v8 rows: Money as a decimal string, RFC 3339 dates', async () => {
  const first = await call('GET', '/sessions?pageSize=2&orderBy=createdAt');
  assert.equal(first.status, 200);
  const rows = first.body.sessions as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map((r) => r.key), ['review:monorepo', 'sleeper:platinum:2']);
  assert.deepEqual(rows[1], {
    key: 'sleeper:platinum:2', agent: 'quack', title: 'Title 1', state: 'idle', createdAt: '2026-11-01T00:00:00.001Z', lastActivity: '2026-11-01T00:00:00.001Z',
    cost: { currencyCode: 'USD', amountMicros: '9007199254740993' }, tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, pendingAsks: 0, checkingAsks: 0, pinned: false,
  });
  const next = await call('GET', `/sessions?pageSize=2&orderBy=createdAt&pageToken=${first.body.nextPageToken as string}`);
  assert.deepEqual((next.body.sessions as Array<{ key: string }>).map((r) => r.key), ['sleeper:platinum:1']);
  const league = await call('GET', `/sessions?q=${encodeURIComponent(`key:${escapeTerm('sleeper:platinum:')}*`)}`);
  assert.deepEqual((league.body.sessions as Array<{ key: string }>).map((r) => r.key).sort(), ['sleeper:platinum:1', 'sleeper:platinum:2']);
  const exact = await call('GET', `/sessions?q=${encodeURIComponent('cost.amountMicros:9007199254740993')}`);
  assert.deepEqual((exact.body.sessions as Array<{ key: string }>).map((r) => r.key), ['sleeper:platinum:2']);
});

test('a stopped session waiting to retry its model endpoint carries that wait; a stopped one queued for a slot does not', async () => {
  const retrying = { since: 5, ahead: 0, provider: 'local', error: '502 peer proxy error' };
  deps.waits = { 'review:monorepo': retrying, 'sleeper:platinum:1': { since: 5, ahead: 1, provider: 'local' } };
  await catalog.stopped('review:monorepo');
  await catalog.stopped('sleeper:platinum:1');
  const list = (await call('GET', '/sessions')).body.sessions as Array<{ key: string; state: string; waiting?: unknown }>;
  assert.deepEqual([...list].sort((a, b) => a.key.localeCompare(b.key)).map((r) => [r.key, r.state, r.waiting]), [['review:monorepo', 'stopped', retrying], ['sleeper:platinum:1', 'stopped', undefined], ['sleeper:platinum:2', 'idle', undefined]]);
});

test('a running session queued for a model slot carries its wait; an idle one never does', async () => {
  deps.waits = { 'review:monorepo': { since: 5, ahead: 1, provider: 'local' }, 'sleeper:platinum:1': { since: 5, ahead: 0, provider: 'local' } };
  const list = (await call('GET', '/sessions')).body.sessions as Array<{ key: string; waiting?: unknown }>;
  assert.deepEqual([...list].sort((a, b) => a.key.localeCompare(b.key)).map((r) => [r.key, r.waiting]), [['review:monorepo', { since: 5, ahead: 1, provider: 'local' }], ['sleeper:platinum:1', undefined], ['sleeper:platinum:2', undefined]]);
  assert.deepEqual((await call('GET', '/sessions/review:monorepo')).body.waiting, { since: 5, ahead: 1, provider: 'local' });
});

test('a bad q, pageSize, orderBy or pageToken is a 400 problem', async () => {
  const bad = await call('GET', `/sessions?q=${encodeURIComponent('key:a:b')}`);
  assert.deepEqual([bad.status, bad.type], [400, 'application/problem+json']);
  assert.match(String(bad.body.detail), /escape .* or quote/);
  for (const q of ['pageSize=0', 'pageSize=1001', 'pageSize=x', 'orderBy=sealedAt', 'pageToken=bogus', 'q=nope:1']) assert.equal((await call('GET', `/sessions?${q}`)).status, 400, q);
  const page = await call('GET', '/sessions?pageSize=1');
  assert.equal((await call('GET', `/sessions?pageSize=1&q=state:idle&pageToken=${page.body.nextPageToken as string}`)).status, 400, 'a token is bound to its q');
});

test('a session credential reaches its own key, and a cross-session list only with the grant; elsewhere it is not found', async () => {
  const own: Caller = { kind: 'session', key: 'review:monorepo', crossSession: false };
  assert.equal((await call('GET', `/sessions/${k('review:monorepo')}`, { caller: own })).status, 200);
  assert.equal((await call('GET', `/sessions/${k('review:monorepo')}/asks`, { caller: own })).status, 200);
  assert.equal((await call('GET', `/sessions/${k('sleeper:platinum:1')}`, { caller: own })).status, 404);
  for (const path of ['/sessions', '/asks', '/artifacts']) assert.equal((await call('GET', path, { caller: own })).status, 404, path);
  assert.equal((await call('GET', '/asks', { caller: { ...own, crossSession: true } })).status, 200);
  const deniedWrite = await call('PATCH', `/sessions/${k('review:monorepo')}`, { caller: own, body: { title: 'x' } });
  assert.deepEqual([deniedWrite.status, deniedWrite.wwwAuthenticate], [401, 'Bearer']);
  assert.equal((await call('GET', '/sessions/bad%20key')).status, 400);
  assert.equal((await call('GET', `/sessions/${k('nope:1')}`)).status, 404);
});

test('PATCH renames, archives and unarchives, and refuses exactly as the contract says', async () => {
  const path = `/sessions/${k('sleeper:platinum:1')}`;
  assert.equal((await call('PATCH', path, { body: { title: 'x' }, type: 'text/plain' })).status, 415);
  assert.equal((await call('PATCH', path, { body: { title: 'x'.repeat(121) } })).status, 400);
  assert.equal((await call('PATCH', path, { body: { state: 'idle' } })).status, 422);
  const renamed = await call('PATCH', path, { body: { title: '  Mine  ', state: 'archived' } });
  assert.deepEqual([renamed.status, renamed.body.title, renamed.body.state], [200, 'Mine', 'archived']);
  assert.equal((await call('PATCH', path, { body: { state: 'archived' } })).status, 200, 'a write that changes nothing is a 200 no-op');
  const restored = await call('PATCH', path, { body: { title: ' ', state: 'stopped' } });
  assert.deepEqual([restored.body.title, restored.body.state], ['Title 0', 'stopped']);
  const running = `/sessions/${k('review:monorepo')}`;
  assert.equal((await call('PATCH', running, { body: { title: 'Never', state: 'archived' } })).status, 409);
  assert.equal((await call('GET', running)).body.title, 'Title 2', 'a refused archive changes nothing');
  assert.equal((await call('PATCH', `/sessions/${k('nope:1')}`, { body: { title: 'x' } })).status, 404);
});

test('asks: the needs-you list, one ask, and a nested resolution filled from the credential', async () => {
  const pending = await call('GET', '/asks?q=state:pending');
  assert.deepEqual((pending.body.asks as Array<Record<string, unknown>>).map((a) => [a.session, a.id, a.createdAt]), [['review:monorepo', 'a-1', '2026-11-01T00:00:07.000Z']]);
  const path = `/sessions/${k('review:monorepo')}/asks/a-1`;
  assert.equal((await call('GET', path)).body.state, 'pending');
  assert.equal((await call('PATCH', path, { body: { choice: 'approve' } })).status, 400, 'the resolution is nested');
  assert.equal((await call('PATCH', path, { body: { resolution: { choice: 'approve', by: { kind: 'person', id: 'mallory' } } } })).status, 400, 'by comes from the credential');
  deps.sessionSays = false;
  const answered = await call('PATCH', path, { body: { resolution: { choice: 'approve' } } });
  assert.deepEqual([answered.status, answered.body.detail], [409, 'the ask is already answered']);
  deps.sessionSays = true;
  const done = await call('PATCH', path, { body: { resolution: { choice: 'approve', reason: 'fine' } } });
  assert.deepEqual([done.status, done.body.state, done.body.resolution, done.body.toolCall], [200, 'resolved', { by: { kind: 'person', id: 'jason' }, choice: 'approve', reason: 'fine' }, { tool: 'merge', args: { pr: 1 } }]);
  assert.deepEqual(deps.answered.at(-1), { by: { kind: 'person', id: 'jason' }, choice: 'approve', reason: 'fine' });
  const late = await call('PATCH', path, { body: { resolution: { choice: 'reject' } } });
  assert.deepEqual([late.status, late.body.detail], [409, 'the ask is resolved']);
  assert.equal((await call('GET', `/sessions/${k('review:monorepo')}/asks/nope`)).status, 404);
});

test('an approve the session holds for its checks reads checking and waits on no one; a second answer still reaches the session', async () => {
  const path = `/sessions/${k('review:monorepo')}/asks/a-1`;
  deps.sessionSays = { held: true };
  const held = await call('PATCH', path, { body: { resolution: { choice: 'approve' } } });
  assert.deepEqual([held.status, held.body.state], [200, 'checking']);
  await catalog.publish('review:monorepo', [ev(8, 'ask.held', { id: 'a-1', held: true })]);
  const row = (await call('GET', `/sessions/${k('review:monorepo')}`)).body;
  assert.deepEqual([(await call('GET', path)).body.state, row.pendingAsks, row.checkingAsks], ['checking', 0, 1]);
  deps.sessionSays = true;
  const again = await call('PATCH', path, { body: { resolution: { choice: 'approve', reason: 'over the findings' } } });
  assert.deepEqual([again.status, again.body.state, deps.answered.length], [200, 'resolved', 2]);
});

test('a late answer to an ask the session withdrew, or the catalog cancelled, says it was withdrawn and why', async () => {
  const path = `/sessions/${k('review:monorepo')}/asks/a-1`;
  deps.sessionSays = { withdrawn: 'superseded' };
  const refused = await call('PATCH', path, { body: { resolution: { choice: 'approve' } } });
  assert.deepEqual([refused.status, refused.body.detail], [409, 'the request was withdrawn: it was superseded by a newer request']);
  assert.equal((await call('GET', path)).body.state, 'pending', 'the lifecycle, not the refusal, cancels it');
  await catalog.publish('review:monorepo', [ev(8, 'ask.cancelled', { id: 'a-1', run: 1 })]);
  const asked = deps.answered.length;
  const cancelled = await call('PATCH', path, { body: { resolution: { choice: 'approve' } } });
  assert.deepEqual([cancelled.status, cancelled.body.detail, deps.answered.length], [409, 'the request was withdrawn: the session is no longer waiting for it', asked]);
});

test('artifacts: the per-session list carries content and deliveries, the cross-session list metadata; ordered by sealedAt', async () => {
  const mine = await call('GET', `/sessions/${k('sleeper:platinum:1')}/artifacts`);
  assert.deepEqual(mine.body.artifacts, [{
    session: 'sleeper:platinum:1', kind: 'sleeper.cards', version: 1, hash: 'h', content: 'body 0', sealedAt: '2026-11-01T00:00:04.000Z', summary: 'Matchday lineup',
    deliveries: [{ where: 'sleeper.board', link: 'https://x/1', at: '2026-11-01T00:00:06.000Z' }],
  }]);
  const all = await call('GET', `/artifacts?orderBy=sealedAt&q=${encodeURIComponent('kind:sleeper.cards AND lineup')}`);
  assert.equal((all.body.artifacts as unknown[]).length, 3);
  assert.ok((all.body.artifacts as Array<Record<string, unknown>>).every((a) => !('content' in a)));
  for (const order of ['createdAt', 'lastActivity', 'oldestAskAt']) {
    assert.equal((await call('GET', `/artifacts?orderBy=${order}`)).status, 400);
    assert.equal((await call('GET', `/sessions/${k('sleeper:platinum:1')}/artifacts?orderBy=${order}`)).status, 400);
  }
  assert.equal((await call('GET', '/asks?orderBy=sealedAt')).status, 400);
});

test('artifacts summary mode omits content and reports UTF-8 bytes; single-artifact routes return latest or specific version', async () => {
  const key = 'sleeper:platinum:1';
  const body2 = 'héllo world';
  await catalog.publish(key, [ev(6, 'artifact.sealed', { kind: 'sleeper.cards', version: 2, hash: 'h2', content: body2, summary: 'Updated lineup' })]);

  const bySummary = await call('GET', `/sessions/${k(key)}/artifacts?summary=true`);
  const byInclude = await call('GET', `/sessions/${k(key)}/artifacts?includeContent=false`);
  assert.equal(bySummary.status, 200);
  assert.deepEqual(bySummary.body, byInclude.body);
  const rows = bySummary.body.artifacts as Array<Record<string, unknown>>;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((a) => !('content' in a)));
  assert.deepEqual(rows.find((a) => a.version === 2), { session: key, kind: 'sleeper.cards', version: 2, hash: 'h2', bytes: Buffer.byteLength(body2, 'utf8'), sealedAt: '2026-11-01T00:00:06.000Z', summary: 'Updated lineup' });

  const full = await call('GET', `/sessions/${k(key)}/artifacts?includeContent=true`);
  assert.ok((full.body.artifacts as Array<Record<string, unknown>>).every((a) => typeof a.content === 'string'));
  for (const q of ['summary=maybe', 'includeContent=nope', 'summary=true&includeContent=true']) {
    const bad = await call('GET', `/sessions/${k(key)}/artifacts?${q}`);
    assert.deepEqual([bad.status, bad.type], [400, 'application/problem+json'], q);
  }

  const latest = await call('GET', `/sessions/${k(key)}/artifacts/sleeper.cards`);
  assert.deepEqual([latest.status, latest.body.version, latest.body.content], [200, 2, body2]);
  const v1 = await call('GET', `/sessions/${k(key)}/artifacts/sleeper.cards/1`);
  assert.deepEqual([v1.status, v1.body.version, v1.body.content], [200, 1, 'body 0']);

  for (const missing of [`/sessions/${k(key)}/artifacts/no.such`, `/sessions/${k(key)}/artifacts/sleeper.cards/99`, `/sessions/${k('nope:1')}/artifacts/sleeper.cards`]) {
    const r = await call('GET', missing);
    assert.deepEqual([r.status, r.type], [404, 'application/problem+json'], missing);
  }
  for (const invalid of [`/sessions/${k(key)}/artifacts/sleeper.cards/0`, `/sessions/${k(key)}/artifacts/sleeper.cards/abc`, `/sessions/${k(key)}/artifacts/%E0%A4%A`]) {
    const r = await call('GET', invalid);
    assert.deepEqual([r.status, r.type], [400, 'application/problem+json'], invalid);
  }
  const own: Caller = { kind: 'session', key, crossSession: false };
  assert.equal((await call('GET', `/sessions/${k(key)}/artifacts/sleeper.cards/2`, { caller: own })).status, 200);
  assert.equal((await call('GET', `/sessions/${k('sleeper:platinum:2')}/artifacts/sleeper.cards`, { caller: own })).status, 404);
});

test('DELETE removes the session once its directory is gone, and is refused while it works', async () => {
  const path = `/sessions/${k('sleeper:platinum:2')}`;
  deps.refuse = 'is running';
  assert.equal((await call('DELETE', path)).status, 409);
  deps.refuse = undefined;
  const del = await call('DELETE', path);
  assert.deepEqual([del.status, del.body], [200, { key: 'sleeper:platinum:2' }]);
  assert.equal((await call('GET', path)).status, 404);
  assert.equal((await call('DELETE', path)).status, 404);
});

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, want: RegExp) {
  let text = '';
  while (!want.test(text)) text += new TextDecoder().decode((await reader.read()).value);
  return text;
}

test('the change stream says hello with the build, then sends a burst of writes as one event of their keys', async () => {
  const res = await fetch(`${base}/sessions:watch`);
  assert.deepEqual([res.status, res.headers.get('content-type'), res.headers.get('cache-control')], [200, 'text/event-stream', 'no-cache, no-transform']);
  const reader = res.body!.getReader();
  assert.equal(await readUntil(reader, /\n\n$/), `event: hello\ndata: ${JSON.stringify({ commit: 'abc123', builtAt: '2026-11-24T00:00:00Z' })}\n\n`);
  await call('PATCH', `/sessions/${k('sleeper:platinum:1')}`, { body: { title: 'One' } });
  await call('PATCH', `/sessions/${k('sleeper:platinum:1')}`, { body: { state: 'archived' } });
  await call('PATCH', `/sessions/${k('review:monorepo')}/asks/a-1`, { body: { resolution: { choice: 'approve' } } });
  assert.equal([...timers].filter((t) => t.ms === 250).length, 1, 'one flush for the burst');
  fire(250);
  assert.equal(await readUntil(reader, /\n\n$/), `event: changed\ndata: ${JSON.stringify({ keys: ['sleeper:platinum:1', 'review:monorepo'] })}\n\n`);
  fire(15_000);
  assert.equal(await readUntil(reader, /\n\n$/), ': keepalive\n\n');
  route.stop();
  assert.deepEqual([(await reader.read()).done, timers.size], [true, 0]);
});

test('the change stream reads as the session list: a session credential needs the cross-session grant', async () => {
  const own: Caller = { kind: 'session', key: 'review:monorepo', crossSession: false };
  assert.equal((await call('GET', '/sessions:watch', { caller: own })).status, 404);
  const res = await fetch(`${base}/sessions:watch`, { headers: { 'x-caller': JSON.stringify({ ...own, crossSession: true }) } });
  assert.equal(res.status, 200);
  await res.body!.cancel();
});

test('GET /sessions/:key emits ETag and PATCH /sessions/:key enforces optional If-Match with 412', async () => {
  const path = `/sessions/${k('sleeper:platinum:1')}`;
  const get1 = await call('GET', path);
  assert.equal(get1.status, 200);
  assert.ok(get1.etag && get1.etag.startsWith('W/"'));

  const stale = await call('PATCH', path, { body: { title: 'Should Not Apply' }, headers: { 'if-match': 'W/"outdated"' } });
  assert.deepEqual([stale.status, stale.type, stale.body.code, (await call('GET', path)).body.title], [412, 'application/problem+json', 'precondition_failed', 'Title 0']);

  const ok = await call('PATCH', path, { body: { title: 'Updated' }, headers: { 'if-match': get1.etag } });
  assert.deepEqual([ok.status, ok.body.title], [200, 'Updated']);
  assert.ok(ok.etag && ok.etag !== get1.etag);

  assert.equal((await call('PATCH', path, { body: { title: 'Stale Again' }, headers: { 'if-match': get1.etag } })).status, 412);
  const wild = await call('PATCH', path, { body: { title: 'Wildcard' }, headers: { 'if-match': '*' } });
  assert.deepEqual([wild.status, wild.body.title], [200, 'Wildcard']);
});

test('PATCH /sessions/:key/asks/:id supports Idempotency-Key replay and 409 conflict on payload mismatch', async () => {
  const path = `/sessions/${k('review:monorepo')}/asks/a-1`;
  const first = await call('PATCH', path, { body: { resolution: { choice: 'approve', reason: 'ship it' } }, headers: { 'idempotency-key': 'ask-retry-1' } });
  assert.deepEqual([first.status, first.idempotencyReplayed, first.body.state, deps.answered.length], [200, null, 'resolved', 1]);

  const replay = await call('PATCH', path, { body: { resolution: { reason: 'ship it', choice: 'approve' } }, headers: { 'idempotency-key': 'ask-retry-1' } });
  assert.deepEqual([replay.status, replay.idempotencyReplayed, replay.body, deps.answered.length], [200, 'true', first.body, 1]);

  const conflict = await call('PATCH', path, { body: { resolution: { choice: 'reject' } }, headers: { 'idempotency-key': 'ask-retry-1' } });
  assert.deepEqual([conflict.status, conflict.type, conflict.body.code], [409, 'application/problem+json', 'idempotency_conflict']);
});

test('PATCH /sessions/:key updates and clears thread metadata, validates inputs, updates ETag, and queries match', async () => {
  const path = `/sessions/${k('sleeper:platinum:1')}`;
  const before = await call('GET', path);
  assert.equal(before.body.pinned, false);

  const patched = await call('PATCH', path, {
    headers: { 'if-match': before.etag! },
    body: {
      group: '  Web UI  ',
      pinned: true,
      snoozedUntil: '2026-12-01T10:00:00.000Z',
      ticket: { ref: 'github.issue:acme/app#7', url: 'https://github.com/acme/app/issues/7' },
      expectedDeliverables: ['github.pr', { kind: 'review.report', deliveredAt: '2026-11-01T01:00:00.000Z' }],
    },
  });
  assert.equal(patched.status, 200);
  assert.ok(patched.etag && patched.etag !== before.etag);
  assert.equal(patched.body.group, 'Web UI');
  assert.equal(patched.body.pinned, true);
  assert.equal(patched.body.snoozedUntil, '2026-12-01T10:00:00.000Z');
  assert.deepEqual(patched.body.ticket, { ref: 'github.issue:acme/app#7', url: 'https://github.com/acme/app/issues/7' });
  assert.deepEqual(patched.body.expectedDeliverables, [
    { kind: 'github.pr' },
    { kind: 'review.report', deliveredAt: '2026-11-01T01:00:00.000Z' },
  ]);

  // Querying by new fields via HTTP works end to end.
  for (const q of ['group:"Web UI"', 'pinned:true', 'snoozedUntil:>0', 'ticket.ref:"github.issue:acme/app#7"', String.raw`ticket.ref:github.issue\:*`]) {
    const r = await call('GET', `/sessions?q=${encodeURIComponent(q)}`);
    assert.deepEqual((r.body.sessions as Array<{ key: string }>).map((s) => s.key), ['sleeper:platinum:1'], q);
  }

  // Clearing metadata fields with null / empty string.
  const cleared = await call('PATCH', path, {
    headers: { 'if-match': patched.etag! },
    body: { group: '', pinned: false, snoozedUntil: null, ticket: null, expectedDeliverables: null },
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual([cleared.body.group, cleared.body.pinned, cleared.body.snoozedUntil, cleared.body.ticket, cleared.body.expectedDeliverables], [undefined, false, undefined, undefined, undefined]);

  // Validation rejects bad metadata payloads with 400.
  for (const bad of [
    { group: 'x'.repeat(61) },
    { group: 123 },
    { pinned: 'yes' },
    { snoozedUntil: 'not-a-date' },
    { snoozedUntil: '2026-12-01T10:00:00' },
    { ticket: { ref: '' } },
    { ticket: { ref: 'x'.repeat(161) } },
    { ticket: { ref: 'ok', url: 'x'.repeat(501) } },
    { expectedDeliverables: 'github.pr' },
    { expectedDeliverables: [''] },
    { expectedDeliverables: ['x'.repeat(81)] },
    { expectedDeliverables: Array.from({ length: 21 }, (_, i) => `k${i}`) },
    { expectedDeliverables: [{ kind: 'a', deliveredAt: 'nope' }] },
    { expectedDeliverables: [{ kind: 'github.pr', url: 'javascript:alert(1)' }] },
    { expectedDeliverables: [{ kind: 'github.pr', url: 'ftp://example.com/pr/1' }] },
    { expectedDeliverables: [{ kind: 'github.pr', status: 'invalid' }] },
    { expectedDeliverables: [{ kind: 'github.pr', ref: 'x'.repeat(161) }] },
    { labels: 'quack/prs' },
    { labels: ['bad label with spaces'] },
    { labels: ['bad!char'] },
    { labels: ['x'.repeat(81)] },
    { labels: ['///'] },
    { labels: Array.from({ length: 21 }, (_, i) => `lbl/${i}`) },
    { labels: [{ path: 'quack/prs', source: 'bot' }] },
    { labelSuggestions: Array.from({ length: 6 }, (_, i) => ({ path: `s/${i}`, reason: 'ok' })) },
    { labelSuggestions: [{ path: 'quack/prs', reason: '' }] },
    { labelSuggestions: [{ path: 'bad path!', reason: 'ok' }] },
    { dismissedLabels: ['bad path!'] },
  ]) {
    assert.equal((await call('PATCH', path, { body: bad })).status, 400, JSON.stringify(bad));
  }
});

test('PATCH /sessions/:key handles labels, labelSuggestions, dismissedLabels, widened deliverables, and label: hierarchy queries', async () => {
  const p1 = `/sessions/${k('sleeper:platinum:1')}`;
  const p2 = `/sessions/${k('sleeper:platinum:2')}`;
  const p3 = `/sessions/${k('review:monorepo')}`;

  const r1 = await call('PATCH', p1, {
    body: {
      labels: ['  Quack//PRs/ ', { path: 'Home-Server/Ops', source: 'rule', rule: 'key' }],
      labelSuggestions: [{ path: 'Quack/Docs', reason: 'edits markdown files' }],
      dismissedLabels: ['Old/Label'],
      expectedDeliverables: [
        'review.report',
        { kind: 'github.pr', ref: 'acme/quack#12', url: 'https://github.com/acme/quack/pull/12', status: 'open' },
      ],
    },
  });
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.body.labels, [
    { path: 'quack/prs', source: 'user', locked: true },
    { path: 'home-server/ops', source: 'rule', rule: 'key' },
  ]);
  assert.deepEqual(r1.body.labelSuggestions, [{ path: 'quack/docs', reason: 'edits markdown files' }]);
  assert.deepEqual(r1.body.dismissedLabels, ['old/label']);
  assert.deepEqual(r1.body.expectedDeliverables, [
    { kind: 'review.report' },
    { kind: 'github.pr', ref: 'acme/quack#12', url: 'https://github.com/acme/quack/pull/12', status: 'open' },
  ]);

  assert.equal((await call('PATCH', p2, { body: { labels: ['quack'] } })).status, 200);
  assert.equal((await call('PATCH', p3, { body: { labels: ['quack2/prs'] } })).status, 200);

  const qQuack = await call('GET', `/sessions?q=${encodeURIComponent('label:quack')}`);
  assert.deepEqual((qQuack.body.sessions as Array<{ key: string }>).map((s) => s.key).sort(), ['sleeper:platinum:1', 'sleeper:platinum:2']);

  const qPrs = await call('GET', `/sessions?q=${encodeURIComponent('label:quack/prs')}`);
  assert.deepEqual((qPrs.body.sessions as Array<{ key: string }>).map((s) => s.key), ['sleeper:platinum:1']);

  const cleared = await call('PATCH', p1, { body: { labels: null, labelSuggestions: null, dismissedLabels: null } });
  assert.equal(cleared.status, 200);
  assert.deepEqual([cleared.body.labels, cleared.body.labelSuggestions, cleared.body.dismissedLabels], [undefined, undefined, undefined]);
});
