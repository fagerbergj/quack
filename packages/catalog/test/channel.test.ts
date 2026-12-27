import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createJsonClient, listenServer, tempDirs } from '@quack/sdk/testing';
import { createCatalog, eventsRoute, fileJournal, sqliteCatalog, type CatalogEvent, type SessionCatalogStore } from '../src/index.ts';

const dirs = tempDirs();
const cleanups: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
  dirs.cleanup();
});

const at = (s: number) => new Date(Date.parse('2026-11-06T09:00:00Z') + s * 1000).toISOString();
const created = (seq = 1, id = 'session:r1') => ({ seq, id, at: at(seq), type: 'session.created', data: { agent: 'quack', version: 3, createdAt: at(0) } });
const spend = (seq: number, micros: string) => ({ seq, id: 'spend', at: at(seq), type: 'spend.recorded', data: { cost: { currencyCode: 'USD', amountMicros: micros }, tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } });

async function channel(store?: SessionCatalogStore, onApplied?: (res: ServerResponse, events: CatalogEvent[]) => Promise<unknown>) {
  const dir = dirs.make('quack-channel-');
  const backing = store ?? sqliteCatalog(join(dir, 'c.sqlite'), { currency: 'USD' });
  const catalog = createCatalog({ store: backing, journal: fileJournal(join(dir, 'journal')), log: () => {} });
  let current: ServerResponse | undefined;
  const route = eventsRoute(catalog, onApplied && ((_key, events) => onApplied(current!, events)));
  const srv = await listenServer((req, res) => { current = res; void route(req, res, 'sleeper:platinum:2').then((hit) => { if (!hit) res.writeHead(418).end(); }); });
  cleanups.push(async () => { await srv.close(); await backing.close(); });
  const http = createJsonClient(srv.url);
  const path = `/sessions/${encodeURIComponent('sleeper:platinum:2')}/events`;
  const post = async (body: unknown, target = path) => {
    const r = await http.post<Record<string, unknown>>(target, body, { 'content-type': 'application/json' });
    return { status: r.status, body: r.json };
  };
  return { post, catalog, path };
}

test('a batch applies in seq order and answers its watermark; a retried batch applies nothing twice', async () => {
  const { post, catalog } = await channel();
  const batch = { events: [created(), spend(2, '1250000'), { seq: 3, id: 'title', at: at(3), type: 'title.set', data: { title: 'Lineup' } }] };
  assert.deepEqual(await post(batch), { status: 200, body: { acked: 3 } });
  assert.deepEqual(await post(batch), { status: 200, body: { acked: 3 } });
  const row = await catalog.getSession('sleeper:platinum:2');
  assert.deepEqual([row?.title, row?.cost.amountMicros, row?.createdAt], ['Lineup', 1_250_000n, Date.parse(at(0))]);
  assert.deepEqual(await post({ events: [spend(4, '9007199254740993')] }), { status: 200, body: { acked: 4 } });
  assert.equal((await catalog.getSession('sleeper:platinum:2'))?.cost.amountMicros, 9007199254740993n);
});

test('a batch that starts past the watermark plus one is a 409 carrying the watermark', async () => {
  const { post } = await channel();
  await post({ events: [created()] });
  const gap = await post({ events: [spend(3, '1')] });
  assert.deepEqual([gap.status, gap.body.acked, gap.body.status], [409, 1, 409]);
});

test('a foreign key is not found, never forbidden', async () => {
  const { post, path } = await channel();
  assert.equal((await post({ events: [created()] }, path.replace(encodeURIComponent('sleeper:platinum:2'), 'review%3Amonorepo'))).status, 404);
});

test('a malformed batch is a 400 that names what is wrong', async () => {
  const { post } = await channel();
  const bad: Array<[unknown, RegExp]> = [
    ['not json', /JSON/], [{ events: [] }, /non-empty/], [{ events: [{ ...created(), type: 'renamed' }] }, /event types/], [{ events: [{ ...created(), type: 'Judge.Cleared' }] }, /event types/],
    [{ events: [created(2), spend(2, '1')] }, /strictly increase/], [{ events: [{ ...created(), seq: 0 }] }, /seq/],
    [{ events: [spend(1, '1.5')] }, /Money/], [{ events: [spend(1, '99999999999999999999')] }, /Money|int64/],
    [{ events: [{ seq: 1, id: 's', at: at(1), type: 'state.changed', data: { state: 'paused' } }] }, /running, idle, stopped or archived/],
    [{ events: [{ seq: 1, id: 'a', at: 'yesterday', type: 'run.started', data: { run: 1 } }] }, /RFC 3339/],
    [{ events: [{ seq: 1, id: 'r', at: at(1), type: 'ask.resolved', data: { id: 'a', choice: 'approve', by: { kind: 'person' } } }] }, /person with an id/],
    [{ events: [{ seq: 1, id: 'run:1:turn:0:ended', at: at(1), type: 'turn.ended', data: { run: 1, index: 0 } }] }, /index must be an integer of at least 1/],
    [{ events: Array.from({ length: 501 }, (_, i) => spend(i + 1, '1')) }, /at most 500/],
  ];
  for (const [body, why] of bad) {
    const out = await post(body);
    assert.equal(out.status, 400, JSON.stringify(body).slice(0, 80));
    assert.match(String(out.body.detail), why);
  }
});

test('a body over 1 MiB is a 413 and a down store is a 503', async () => {
  const { post } = await channel();
  assert.equal((await post({ events: [created(), { seq: 2, id: 'artifact:k:1', at: at(2), type: 'artifact.sealed', data: { kind: 'k', version: 1, hash: 'h', content: 'x'.repeat(1024 * 1024) } }] })).status, 413);
  const down = { migrate: async () => { throw new Error('connection refused'); }, close: async () => {} } as unknown as SessionCatalogStore;
  assert.equal((await (await channel(down)).post({ events: [created()] })).status, 503);
});

test('v9 events: deliveries append, and echoes and extension events only move the watermark', async () => {
  const { post, catalog } = await channel();
  const key = 'sleeper:platinum:2';
  await post({ events: [created(), { seq: 2, id: 'artifact:k:1', at: at(2), type: 'artifact.sealed', data: { kind: 'k', version: 1, hash: 'h', content: 'c', summary: 'S' } }] });
  const delivery = { seq: 3, id: 'delivered:k:1', at: at(3), type: 'artifact.delivered', data: { kind: 'k', version: 1, where: 'github', link: 'https://x/1', at: at(3) } };
  const before = await catalog.getSession(key);
  assert.deepEqual(await post({ events: [delivery, { seq: 4, id: 'judge:1', at: at(4), type: 'judge.cleared', data: { kind: 'k', version: 1 } }, { seq: 5, id: 'state:echo', at: at(5), type: 'state.changed', data: { state: 'stopped' } }] }), { status: 200, body: { acked: 5 } });
  assert.deepEqual(await post({ events: [{ ...delivery, seq: 6 }] }), { status: 200, body: { acked: 6 } });
  assert.deepEqual(await catalog.getSession(key), before);
  const [row] = (await catalog.listArtifacts({ session: key })).rows;
  assert.deepEqual(row?.deliveries, [{ where: 'github', link: 'https://x/1', at: Date.parse(at(3)) }]);
  await post({ events: [{ seq: 7, id: 'run:1:ended', at: at(7), type: 'run.ended', data: { run: 1, outcome: 'denied', failedSteps: [] } }] });
  assert.equal((await catalog.getSession(key))?.lastRun?.outcome, 'denied');
});

test('v10 turn.ended: a session mid-run with two ended turns shows lastActivity at the second turn\'s at', async () => {
  const { post, catalog } = await channel();
  const key = 'sleeper:platinum:2';
  const turn = (seq: number, index: number) => ({ seq, id: `run:1:turn:${index}:ended`, at: at(seq * 10), type: 'turn.ended', data: { run: 1, index } });
  assert.deepEqual(await post({ events: [created(), { seq: 2, id: 'run:1:started', at: at(2), type: 'run.started', data: { run: 1 } }, turn(3, 1), turn(4, 2)] }), { status: 200, body: { acked: 4 } });
  const row = await catalog.getSession(key);
  assert.deepEqual([row?.state, row?.lastActivity, row?.lastRun], ['running', Date.parse(at(40)), undefined]);
  assert.deepEqual(await post({ events: [turn(3, 1)] }), { status: 200, body: { acked: 4 } });
  assert.equal((await catalog.getSession(key))?.lastActivity, Date.parse(at(40)));
});

test('artifact.approved and artifact.changes_requested advance watermark and reject malformed payloads', async () => {
  const { post } = await channel();
  assert.deepEqual(await post({
    events: [
      created(),
      { seq: 2, id: 'artifact:approved:a1', at: at(2), type: 'artifact.approved', data: { kind: 'implementation.plan', version: 1, approvalId: 'a1', note: 'LGTM', by: { kind: 'person', id: 'jason' } } },
      { seq: 3, id: 'artifact:changes:a2', at: at(3), type: 'artifact.changes_requested', data: { kind: 'implementation.plan', version: 2, approvalId: 'a2', by: { kind: 'tailnet' } } },
    ],
  }), { status: 200, body: { acked: 3 } });

  for (const [data, why] of [
    [{ kind: 'implementation.plan', version: 1, approvalId: 'a3' }, /by/],
    [{ kind: 'implementation.plan', version: 1.5, approvalId: 'a3', by: { kind: 'tailnet' } }, /version/],
    [{ kind: 'implementation.plan', version: 1, approvalId: 'a3', note: null, by: { kind: 'tailnet' } }, /note/],
  ] as Array<[Record<string, unknown>, RegExp]>) {
    const res = await post({ events: [{ seq: 4, id: 'bad', at: at(4), type: 'artifact.approved', data }] });
    assert.equal(res.status, 400);
    assert.match(String(res.body.detail), why);
  }
});

test('a new run clears the last run\'s failure while it waits on an approval, and its own end replaces it', async () => {
  const { post, catalog } = await channel();
  const key = 'sleeper:platinum:2';
  const run = (seq: number, n: number) => ({ seq, id: `run:${n}:started`, at: at(seq), type: 'run.started', data: { run: n } });
  const end = (seq: number, n: number, outcome: string, failedSteps: unknown[] = []) => ({ seq, id: `run:${n}:ended`, at: at(seq), type: 'run.ended', data: { run: n, outcome, failedSteps } });
  await post({ events: [created(), run(2, 1), end(3, 1, 'failed', [{ step: 'model', error: 'the engine stopped' }]), { seq: 4, id: 'state:4', at: at(4), type: 'state.changed', data: { state: 'idle' } }] });
  assert.equal((await catalog.getSession(key))?.lastRun?.outcome, 'failed');
  await post({ events: [run(5, 2), { seq: 6, id: 'ask:open:a1', at: at(6), type: 'ask.opened', data: { id: 'a1', type: 'approval', createdAt: at(6), toolCall: { tool: 'push', args: {} } } }] });
  const waiting = await catalog.getSession(key);
  assert.deepEqual([waiting?.pendingAsks, waiting?.lastRun], [1, undefined]);
  await post({ events: [end(7, 2, 'succeeded')] });
  assert.equal((await catalog.getSession(key))?.lastRun?.outcome, 'succeeded');
});

test('the applied hook runs before the ack, so a crash between them redelivers the batch to it; its failure still acks', async () => {
  const replied: boolean[] = [];
  const { post } = await channel(undefined, async (res) => { replied.push(res.writableEnded); throw new Error('listener down'); });
  assert.deepEqual(await post({ events: [created()] }), { status: 200, body: { acked: 1 } });
  assert.deepEqual(replied, [false]);
});

test('artifact.delivered preserves structured meta for downstream subscribers and rejects non-object meta', async () => {
  const forwarded: CatalogEvent[] = [];
  const { post, catalog } = await channel(undefined, async (_res, events) => { forwarded.push(...events); });
  const key = 'sleeper:platinum:2';
  const meta = { owner: 'acme', repo: 'widgets', fullRepo: 'acme/widgets', number: 42, headSha: 'sha1', title: 'feat: TTL' };
  await post({ events: [created(), { seq: 2, id: 'artifact:github.pr:1', at: at(2), type: 'artifact.sealed', data: { kind: 'github.pr', version: 1, hash: 'h', content: '{}' } }] });
  assert.deepEqual(await post({ events: [{ seq: 3, id: 'delivered:github.pr:1', at: at(3), type: 'artifact.delivered', data: { kind: 'github.pr', version: 1, where: 'Opened', link: 'https://github.com/acme/widgets/pull/42', at: at(3), meta } }] }), { status: 200, body: { acked: 3 } });
  assert.deepEqual((forwarded.find((e) => e.type === 'artifact.delivered')?.data as { meta?: unknown })?.meta, meta);
  const [row] = (await catalog.listArtifacts({ session: key })).rows;
  assert.deepEqual(row?.deliveries, [{ where: 'Opened', link: 'https://github.com/acme/widgets/pull/42', at: Date.parse(at(3)) }]);

  const bad = await post({ events: [{ seq: 4, id: 'delivered:bad', at: at(4), type: 'artifact.delivered', data: { kind: 'github.pr', version: 1, where: 'Opened', link: 'https://x/1', at: at(4), meta: 'not-an-object' } }] });
  assert.equal(bad.status, 400);
  assert.match(String(bad.body.detail), /meta/);
});
