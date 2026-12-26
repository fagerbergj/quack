import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { openSqlite, serveApp } from '@quack/sdk';
import { createAutomationsService, manifest } from '../src/index.ts';

type RunItem = {
  automationId: string;
  occurrence: string;
  status: string;
  at: string;
  sessionKey?: string;
  title?: string;
  detail?: string;
  durationMs?: number;
};

type ScheduleView = {
  id: string;
  enabled?: boolean;
  title?: string;
  cron?: string;
  input?: string;
  whenBusy?: string;
  lastRun: string | null;
  nextRun: string | null;
  missedRuns: string[];
  on?: { event: string; match?: Record<string, unknown>; when?: { maxRounds?: number; sessionExists?: boolean; roundKey?: string } };
};

const open: Array<{ stop(): void }> = [];
afterEach(() => {
  open.splice(0).forEach((s) => s.stop());
});

async function start(opts: {
  dbPath?: string;
  now?: () => Date;
  fetch?: typeof fetch;
  jobs?: Record<string, Omit<import('../src/automation.ts').Automation, 'id'>>;
} = {}) {
  const svc = createAutomationsService({
    distributorUrl: 'http://d',
    dbPath: opts.dbPath ?? ':memory:',
    now: opts.now ?? (() => new Date('2026-01-01T08:00:00Z')),
    fetch: opts.fetch ?? (async () => new Response('{}', { status: 202 })),
    jobs: opts.jobs,
  });
  const server = serveApp(svc).listen(0);
  open.push({ stop: () => { server.close(); void svc.stop(); } });
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async <T = unknown>(method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    return { status: r.status, type: r.headers.get('content-type'), allow: r.headers.get('allow'), json: (text ? JSON.parse(text) : undefined) as T };
  };
  return { svc, api };
}

test('GET /:id returns single schedule view or RFC 9457 404', async () => {
  const { api } = await start();
  const missing = await api<{ status: number; detail: string }>('GET', '/daily');
  assert.deepEqual([missing.status, missing.type, missing.json.status], [404, 'application/problem+json', 404]);

  const id = 'ops/daily-check';
  await api('PUT', `/${encodeURIComponent(id)}`, { agent: 'quack', cron: '0 9 * * *', sessionKey: 'ops:daily', input: 'check', title: 'Daily Check' });
  const found = await api<ScheduleView>('GET', `/${encodeURIComponent(id)}`);
  assert.equal(found.status, 200);
  assert.equal(found.json.id, id);
  assert.equal(found.json.title, 'Daily Check');
  assert.equal(found.json.nextRun, '2026-01-01T09:00:00.000Z');
  assert.equal(found.json.lastRun, null);
  assert.deepEqual(found.json.missedRuns, []);
});

test('PATCH /:id updates partial fields (pause/resume, title, maxRounds, null clear) and rejects invalid with 404/422', async () => {
  const { api } = await start();
  const missing = await api('PATCH', '/nope', { enabled: false });
  assert.deepEqual([missing.status, missing.type], [404, 'application/problem+json']);

  await api('PUT', '/daily', { agent: 'quack', cron: '0 9 * * *', sessionKey: 'daily', input: 'go', title: 'Morning' });
  const paused = await api<ScheduleView>('PATCH', '/daily', { enabled: false, title: 'Paused Morning' });
  assert.equal(paused.status, 200);
  assert.equal(paused.json.enabled, false);
  assert.equal(paused.json.title, 'Paused Morning');
  assert.equal(paused.json.nextRun, null);
  assert.equal(paused.json.cron, '0 9 * * *');

  const resumed = await api<ScheduleView>('PATCH', '/daily', { enabled: true, title: null });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.json.enabled, true);
  assert.equal(resumed.json.title, undefined);
  assert.equal(resumed.json.nextRun, '2026-01-01T09:00:00.000Z');

  // Event trigger supports top-level maxRounds shorthand and partial on.when merge.
  await api('PUT', '/ev', {
    agent: 'quack',
    on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' }, when: { maxRounds: 2, sessionExists: true } },
    sessionKey: '{{linkedSession}}',
    input: 'fix',
  });
  const bumped = await api<ScheduleView>('PATCH', '/ev', { maxRounds: 5 });
  assert.equal(bumped.status, 200);
  assert.deepEqual(bumped.json.on?.when, { maxRounds: 5, sessionExists: true });
  assert.deepEqual(bumped.json.on?.match, { state: 'changes_requested' });

  const cleared = await api<ScheduleView>('PATCH', '/ev', { maxRounds: null });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.json.on?.when, { sessionExists: true });

  // Invalid fields, unknown keys, or invalid values return 422 problem+json.
  for (const bad of [
    { enabled: 'yes' },
    { unknownField: 1 },
    { id: 'other' },
    { whenBusy: 'explode' },
    { cron: 'not a cron' },
  ]) {
    const res = await api<{ status: number }>('PATCH', '/daily', bad);
    assert.deepEqual([res.status, res.type], [422, 'application/problem+json'], JSON.stringify(bad));
  }
  const badRounds = await api('PATCH', '/daily', { maxRounds: 3 });
  assert.equal(badRounds.status, 422);
  const badEvRounds = await api('PATCH', '/ev', { maxRounds: 0 });
  assert.equal(badEvRounds.status, 422);
});

test('time-based schedules honor whenBusy: queue, steer, and drop on busy 409 responses', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  let mode: 'busy' | 'ok' | 'perm409' = 'busy';
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    sent.push({ url, body });
    if (body.whenBusy === 'steer') return new Response('{}', { status: 202 });
    if (mode === 'busy') return new Response(JSON.stringify({ detail: 'session is mid-run' }), { status: 409 });
    if (mode === 'perm409') return new Response(JSON.stringify({ detail: 'agent mismatch' }), { status: 409 });
    return new Response('{}', { status: 202 });
  }) as typeof fetch;

  const { svc, api } = await start({ now: () => clock, fetch: fakeFetch });
  await api('PUT', '/q-cron', { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:q', input: 'queued job', whenBusy: 'queue' });
  await api('PUT', '/d-cron', { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:d', input: 'dropped job', whenBusy: 'drop' });
  await api('PUT', '/s-cron', { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:s', input: 'steered job', whenBusy: 'steer' });
  await api('PUT', '/t-once', { agent: 'quack', times: ['2026-01-01T09:00:00Z'], sessionKey: 's:t', input: 'one-shot drop', whenBusy: 'drop' });

  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();

  // Steer sent whenBusy: 'steer' and succeeded immediately.
  const steerCall = sent.find((c) => c.url.includes('s%3As'));
  assert.equal(steerCall?.body.whenBusy, 'steer');

  // Inspect runs via GET /runs right after tick 1.
  const afterTick1 = await api<{ runs: RunItem[] }>('GET', '/runs');
  assert.equal(afterTick1.status, 200);
  const byId = new Map(afterTick1.json.runs.map((r) => [r.automationId, r]));
  assert.equal(byId.get('s-cron')?.status, 'fired');
  assert.equal(byId.get('q-cron')?.status, 'queued');
  assert.equal(byId.get('q-cron')?.sessionKey, 's:q');
  assert.equal(byId.get('d-cron')?.status, 'dropped');
  assert.equal(byId.get('d-cron')?.detail, 'session busy');
  assert.equal(byId.get('t-once')?.status, 'dropped');

  // Queued cron was NOT double-submitted in the same tick.
  assert.equal(sent.filter((c) => c.url.includes('s%3Aq')).length, 1);

  // When session s:q ends its run, queued time-based job drains and transitions to fired!
  mode = 'ok';
  clock = new Date('2026-01-01T09:05:00Z');
  await svc.dispatchEvent('s:q', { seq: 1, id: 'end-1', at: +clock, type: 'run.ended', data: { outcome: 'ok' } });
  assert.equal(sent.filter((c) => c.url.includes('s%3Aq')).length, 2);

  const qRuns = await api<{ runs: RunItem[] }>('GET', '/runs?automationId=q-cron');
  assert.equal(qRuns.json.runs.length, 1);
  assert.equal(qRuns.json.runs[0]?.status, 'fired');
  assert.equal(qRuns.json.runs[0]?.sessionKey, 's:q');

  // Dropped cron was not retried on next tick.
  await svc.tick();
  assert.equal(sent.filter((c) => c.url.includes('s%3Ad')).length, 1);

  // Non-busy 409 (agent mismatch) is NOT queued or dropped as busy.
  mode = 'perm409';
  await api('PUT', '/p-cron', { agent: 'quack', cron: '0 10 * * *', sessionKey: 's:p', input: 'perm', whenBusy: 'drop' });
  clock = new Date('2026-01-01T10:00:00Z');
  await svc.tick();
  const pRuns = await api<{ runs: RunItem[] }>('GET', '/runs?automationId=p-cron');
  assert.equal(pRuns.json.runs.length, 0);
});

test('PATCH /:id handles non-object bodies with 400 and persists override across config re-seed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sched-patch-'));
  const dbPath = join(dir, 's.db');
  const jobs = { daily: { agent: 'quack', cron: '0 9 * * *', sessionKey: 'daily', input: 'go' } };
  const first = await start({ dbPath, jobs });
  assert.equal((await first.api('PATCH', '/daily', [1, 2])).status, 400);
  const paused = await first.api<ScheduleView>('PATCH', '/daily', { enabled: false });
  assert.equal(paused.status, 200);
  assert.equal(paused.json.enabled, false);
  open.pop()!.stop();

  const second = await start({ dbPath, jobs });
  const got = await second.api<ScheduleView>('GET', '/daily');
  assert.equal(got.status, 200);
  assert.equal(got.json.enabled, false);
});

test('GET /runs supports filtering by automationId and status, limit bounds, cursor/pageToken pagination, and legacy DB migration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sched-runs-'));
  const dbPath = join(dir, 'legacy.db');
  // Seed a legacy runs table without session_key/detail/duration_ms columns to verify migration.
  const legacy = openSqlite(dbPath, `
    CREATE TABLE schedules (id TEXT PRIMARY KEY, source TEXT NOT NULL, def TEXT NOT NULL, created TEXT NOT NULL);
    CREATE TABLE runs (schedule TEXT NOT NULL, occurrence TEXT NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (schedule, occurrence));
  `);
  legacy.prepare('INSERT INTO runs (schedule, occurrence, status, at) VALUES (?, ?, ?, ?)').run('legacy-job', '2025-12-31T09:00:00.000Z', 'fired', '2025-12-31T09:00:01.000Z');
  legacy.close();

  let clock = new Date('2026-01-01T08:00:00Z');
  const { svc, api } = await start({ dbPath, now: () => clock });
  await api('PUT', '/a', { agent: 'quack', cron: '0 9 * * *', sessionKey: 'sess:a', input: 'run a' });
  await api('PUT', '/b', { agent: 'quack', cron: '0 10 * * *', sessionKey: 'sess:b', input: 'run b' });

  // Jump 3 days to generate both fired and missed runs.
  clock = new Date('2026-01-03T11:00:00Z');
  await svc.tick();

  // Page through all runs with limit=2 using both pageToken and cursor query params.
  const seen: RunItem[] = [];
  let token: string | undefined;
  let pages = 0;
  do {
    const param = pages % 2 === 0 ? 'pageToken' : 'cursor';
    const q = token ? `?limit=2&${param}=${encodeURIComponent(token)}` : '?limit=2';
    const res = await api<{ runs: RunItem[]; nextPageToken?: string }>('GET', `/runs${q}`);
    assert.equal(res.status, 200);
    seen.push(...res.json.runs);
    token = res.json.nextPageToken;
    pages++;
  } while (token);

  assert.equal(seen.length, 7); // 3 for a, 3 for b, 1 legacy
  assert.equal(seen.at(-1)?.automationId, 'legacy-job');

  // Filter by status=fired and automationId=a.
  const firedOnly = await api<{ runs: RunItem[] }>('GET', '/runs?status=fired');
  assert.equal(firedOnly.status, 200);
  assert.ok(firedOnly.json.runs.every((r) => r.status === 'fired'));
  assert.equal(firedOnly.json.runs.length, 3);

  const aMissed = await api<{ runs: RunItem[] }>('GET', '/runs?automationId=a&status=missed');
  assert.equal(aMissed.json.runs.length, 2);
  assert.ok(aMissed.json.runs.every((r) => r.automationId === 'a' && r.status === 'missed'));

  // Reject invalid limit and invalid cursor/pageToken with 400 problem+json.
  for (const q of ['limit=0', 'limit=201', 'limit=abc', 'pageToken=bad', 'cursor=bad']) {
    const bad = await api('GET', `/runs?${q}`);
    assert.deepEqual([bad.status, bad.type], [400, 'application/problem+json'], q);
  }
  const wrongMethod = await api('POST', '/runs', {});
  assert.deepEqual([wrongMethod.status, wrongMethod.allow], [405, 'GET']);
});

test('manifest pages allowlist exposes GET /runs, GET /state, POST /pause, POST /resume, GET /:id, and PATCH /:id while keeping /mcp and /events non-page', () => {
  const allows = (method: string, path: string) =>
    Boolean(manifest.pages?.some((r) => r.method === method && (typeof r.path === 'string' ? r.path === path : r.path.test(path))));
  assert.equal(allows('GET', '/runs'), true);
  assert.equal(allows('GET', '/state'), true);
  assert.equal(allows('POST', '/pause'), true);
  assert.equal(allows('POST', '/resume'), true);
  assert.equal(allows('GET', '/daily'), true);
  assert.equal(allows('PATCH', '/daily'), true);
  assert.equal(allows('GET', '/mcp'), false);
  assert.equal(allows('GET', '/events'), false);
  assert.equal(allows('PATCH', '/mcp'), false);
  assert.equal(allows('POST', '/events'), false);
});

test('PATCH /:id merges direct on.when partial updates, preserves sibling when fields, and clears maxRounds via on.when', async () => {
  const { api } = await start();
  await api('PUT', '/ev-when', {
    agent: 'quack',
    on: {
      event: 'github.pr.review_submitted',
      match: { state: 'changes_requested' },
      when: { maxRounds: 2, sessionExists: true, roundKey: 'pr:{{pr}}' },
    },
    sessionKey: '{{linkedSession}}',
    input: 'fix',
  });

  // Partial update on on.when preserves sibling sessionExists, roundKey, event, and match.
  const updated = await api<ScheduleView>('PATCH', '/ev-when', { on: { when: { maxRounds: 6 } } });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.json.on, {
    event: 'github.pr.review_submitted',
    match: { state: 'changes_requested' },
    when: { maxRounds: 6, sessionExists: true, roundKey: 'pr:{{pr}}' },
  });

  // Clearing maxRounds: null via on.when drops only maxRounds and keeps sibling when fields intact.
  const clearedMax = await api<ScheduleView>('PATCH', '/ev-when', { on: { when: { maxRounds: null } } });
  assert.equal(clearedMax.status, 200);
  assert.deepEqual(clearedMax.json.on?.when, { sessionExists: true, roundKey: 'pr:{{pr}}' });

  // Clearing remaining when fields removes on.when cleanly.
  const clearedAll = await api<ScheduleView>('PATCH', '/ev-when', { on: { when: { sessionExists: null, roundKey: null } } });
  assert.equal(clearedAll.status, 200);
  assert.equal(clearedAll.json.on?.when, undefined);

  // Clearing maxRounds: null via on.when on a trigger without an existing when object is a safe no-op.
  const noopClear = await api<ScheduleView>('PATCH', '/ev-when', { on: { when: { maxRounds: null } } });
  assert.equal(noopClear.status, 200);
  assert.equal(noopClear.json.on?.when, undefined);
});

test('GET /links and GET /rounds support optional cursor pagination and preserve full lists when omitted', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const { svc, api } = await start({ now: () => clock });

  // Seed 4 links (two sharing the same updated timestamp to verify deterministic tie-breaking).
  await api('PUT', `/links/${encodeURIComponent('pr:a/b#1')}`, { sessionKey: 's:1' });
  clock = new Date('2026-01-01T08:01:00Z');
  await api('PUT', `/links/${encodeURIComponent('pr:a/b#2')}`, { sessionKey: 's:2' });
  await api('PUT', `/links/${encodeURIComponent('pr:a/b#3')}`, { sessionKey: 's:3' });
  clock = new Date('2026-01-01T08:02:00Z');
  await api('PUT', `/links/${encodeURIComponent('pr:a/b#4')}`, { sessionKey: 's:4' });

  const fullLinks = await api<{ links: Array<{ linkKey: string }>; nextCursor?: string }>('GET', '/links');
  assert.equal(fullLinks.status, 200);
  assert.equal(fullLinks.json.links.length, 4);
  assert.equal(fullLinks.json.nextCursor, undefined);

  const pagedLinks: string[] = [];
  let linkCur: string | undefined;
  let linkPages = 0;
  do {
    const q = linkCur ? `?limit=2&cursor=${encodeURIComponent(linkCur)}` : '?limit=2';
    const res = await api<{ links: Array<{ linkKey: string }>; nextCursor?: string }>('GET', `/links${q}`);
    assert.equal(res.status, 200);
    pagedLinks.push(...res.json.links.map((l) => l.linkKey));
    linkCur = res.json.nextCursor;
    linkPages++;
  } while (linkCur);
  assert.equal(linkPages, 2);
  assert.deepEqual(pagedLinks, ['pr:a/b#4', 'pr:a/b#2', 'pr:a/b#3', 'pr:a/b#1']);

  for (const q of ['limit=0', 'limit=201', 'cursor=bad', 'cursor=']) {
    const bad = await api('GET', `/links?${q}`);
    assert.deepEqual([bad.status, bad.type], [400, 'application/problem+json'], `links ${q}`);
  }

  // Seed 4 round counters across triggers via event dispatch (including tied updated timestamps).
  await api('PUT', '/t1', { agent: 'quack', on: { event: 'demo.ev', when: { maxRounds: 5, roundKey: '{{data.rk}}' } }, sessionKey: 's:{{data.rk}}', input: 'go' });
  await api('PUT', '/t2', { agent: 'quack', on: { event: 'demo.ev', when: { maxRounds: 5, roundKey: '{{data.rk}}' } }, sessionKey: 's:{{data.rk}}', input: 'go' });
  clock = new Date('2026-01-01T09:00:00Z');
  await svc.dispatchEvent('src', { seq: 1, id: 'e1', at: +clock, type: 'demo.ev', data: { rk: 'r1' } });
  clock = new Date('2026-01-01T09:01:00Z');
  await svc.dispatchEvent('src', { seq: 2, id: 'e2', at: +clock, type: 'demo.ev', data: { rk: 'r2' } });

  const fullRounds = await api<{ rounds: Array<{ triggerId: string; roundKey: string }>; nextCursor?: string }>('GET', '/rounds');
  assert.equal(fullRounds.status, 200);
  assert.equal(fullRounds.json.rounds.length, 4);
  assert.equal(fullRounds.json.nextCursor, undefined);

  const pagedRounds: string[] = [];
  let roundCur: string | undefined;
  let roundPages = 0;
  do {
    const q = roundCur ? `?limit=2&cursor=${encodeURIComponent(roundCur)}` : '?limit=2';
    const res = await api<{ rounds: Array<{ triggerId: string; roundKey: string }>; nextCursor?: string }>('GET', `/rounds${q}`);
    assert.equal(res.status, 200);
    pagedRounds.push(...res.json.rounds.map((r) => `${r.triggerId}:${r.roundKey}`));
    roundCur = res.json.nextCursor;
    roundPages++;
  } while (roundCur);
  assert.equal(roundPages, 2);
  assert.deepEqual(pagedRounds, ['t1:r2', 't2:r2', 't1:r1', 't2:r1']);

  for (const q of ['limit=0', 'limit=201', 'cursor=bad', 'cursor=']) {
    const bad = await api('GET', `/rounds?${q}`);
    assert.deepEqual([bad.status, bad.type], [400, 'application/problem+json'], `rounds ${q}`);
  }
});

test('event trigger runs persist their rendered title so history never leaks raw templates', async () => {
  const { svc, api } = await start();
  await api('PUT', `/${encodeURIComponent('sdlc/pr-review')}`, {
    agent: 'quack',
    on: { event: 'github.pr.labeled', match: { label: 'quack:review' } },
    sessionKey: 'github:{{fullRepo}}#{{number}}',
    title: 'Review {{fullRepo}}#{{number}}: {{title}}',
    input: 'Review PR #{{number}}',
  });
  await svc.dispatchEvent('', {
    seq: 1,
    id: 'gh-1',
    at: Date.parse('2026-01-01T08:05:00Z'),
    type: 'github.pr.labeled',
    data: { label: 'quack:review', fullRepo: 'fagerbergj/quack', number: 2816, title: 'Move design lint' },
  });
  const res = await api<{ runs: RunItem[] }>('GET', '/runs');
  assert.equal(res.status, 200);
  assert.equal(res.json.runs[0]?.title, 'Review fagerbergj/quack#2816: Move design lint');
});
