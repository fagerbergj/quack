import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { openSqlite } from '@quack/sdk';
import { jsonRes } from '@quack/sdk/testing';
import { manifest } from '../src/index.ts';
import { collectPages, createAutomationsHarness, ev } from './helpers.ts';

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

const h = createAutomationsHarness();
afterEach(() => h.cleanup());

test('GET /:id returns single schedule view or RFC 9457 404', async () => {
  const { api } = h.start();
  const missing = await api<{ status: number; detail: string }>('GET', '/daily');
  assert.deepEqual([missing.status, missing.type, missing.json.status], [404, 'application/problem+json', 404]);

  const id = 'ops/daily-check';
  await api('PUT', `/${encodeURIComponent(id)}`, { agent: 'quack', cron: '0 9 * * *', sessionKey: 'ops:daily', input: 'check', title: 'Daily Check' });
  const found = await api<ScheduleView>('GET', `/${encodeURIComponent(id)}`);
  assert.deepEqual([found.status, found.json.id, found.json.title, found.json.nextRun, found.json.lastRun, found.json.missedRuns], [200, id, 'Daily Check', '2026-01-01T09:00:00.000Z', null, []]);
});

test('PATCH /:id updates partial fields (pause/resume, title, maxRounds, null clear) and rejects invalid with 404/422', async () => {
  const { api } = h.start();
  const missing = await api('PATCH', '/nope', { enabled: false });
  assert.deepEqual([missing.status, missing.type], [404, 'application/problem+json']);

  await api('PUT', '/daily', { agent: 'quack', cron: '0 9 * * *', sessionKey: 'daily', input: 'go', title: 'Morning' });
  const paused = await api<ScheduleView>('PATCH', '/daily', { enabled: false, title: 'Paused Morning' });
  assert.deepEqual([paused.status, paused.json.enabled, paused.json.title, paused.json.nextRun, paused.json.cron], [200, false, 'Paused Morning', null, '0 9 * * *']);

  const resumed = await api<ScheduleView>('PATCH', '/daily', { enabled: true, title: null });
  assert.deepEqual([resumed.status, resumed.json.enabled, resumed.json.title, resumed.json.nextRun], [200, true, undefined, '2026-01-01T09:00:00.000Z']);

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

  for (const [path, bad] of [
    ['/daily', { enabled: 'yes' }],
    ['/daily', { unknownField: 1 }],
    ['/daily', { id: 'other' }],
    ['/daily', { whenBusy: 'explode' }],
    ['/daily', { cron: 'not a cron' }],
    ['/daily', { maxRounds: 3 }],
    ['/ev', { maxRounds: 0 }],
  ] as const) {
    const res = await api('PATCH', path, bad);
    assert.deepEqual([res.status, res.type], [422, 'application/problem+json'], JSON.stringify(bad));
  }
});

test('time-based schedules honor whenBusy: queue, steer, and drop on busy 409 responses', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  let mode: 'busy' | 'ok' | 'perm409' = 'busy';
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
      sent.push({ url, body });
      if (body.whenBusy === 'steer' || mode === 'ok') return jsonRes({}, 202);
      return jsonRes({ detail: mode === 'busy' ? 'session is mid-run' : 'agent mismatch' }, 409);
    }) as typeof fetch,
  });

  await api('PUT', '/q-cron', { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:q', input: 'queued job', whenBusy: 'queue' });
  await api('PUT', '/d-cron', { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:d', input: 'dropped job', whenBusy: 'drop' });
  await api('PUT', '/s-cron', { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:s', input: 'steered job', whenBusy: 'steer' });
  await api('PUT', '/t-once', { agent: 'quack', times: ['2026-01-01T09:00:00Z'], sessionKey: 's:t', input: 'one-shot drop', whenBusy: 'drop' });

  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();

  assert.equal(sent.find((c) => c.url.includes('s%3As'))?.body.whenBusy, 'steer');

  const afterTick1 = await api<{ runs: RunItem[] }>('GET', '/runs');
  assert.equal(afterTick1.status, 200);
  const byId = new Map(afterTick1.json.runs.map((r) => [r.automationId, r]));
  assert.deepEqual(
    [byId.get('s-cron')?.status, byId.get('q-cron')?.status, byId.get('q-cron')?.sessionKey, byId.get('d-cron')?.status, byId.get('d-cron')?.detail, byId.get('t-once')?.status],
    ['fired', 'queued', 's:q', 'dropped', 'session busy', 'dropped'],
  );
  assert.equal(sent.filter((c) => c.url.includes('s%3Aq')).length, 1);

  mode = 'ok';
  clock = new Date('2026-01-01T09:05:00Z');
  await svc.dispatchEvent('s:q', ev('run.ended', { outcome: 'ok' }, { id: 'end-1', at: +clock }));
  assert.equal(sent.filter((c) => c.url.includes('s%3Aq')).length, 2);

  const qRuns = await api<{ runs: RunItem[] }>('GET', '/runs?automationId=q-cron');
  assert.deepEqual([qRuns.json.runs.length, qRuns.json.runs[0]?.status, qRuns.json.runs[0]?.sessionKey], [1, 'fired', 's:q']);

  await svc.tick();
  assert.equal(sent.filter((c) => c.url.includes('s%3Ad')).length, 1);

  mode = 'perm409';
  await api('PUT', '/p-cron', { agent: 'quack', cron: '0 10 * * *', sessionKey: 's:p', input: 'perm', whenBusy: 'drop' });
  clock = new Date('2026-01-01T10:00:00Z');
  await svc.tick();
  assert.equal((await api<{ runs: RunItem[] }>('GET', '/runs?automationId=p-cron')).json.runs.length, 0);
});

test('PATCH /:id handles non-object bodies with 400 and persists override across config re-seed', async () => {
  const dbPath = h.dbFile('sched-patch-');
  const jobs = { daily: { agent: 'quack', cron: '0 9 * * *', sessionKey: 'daily', input: 'go' } };
  const first = h.start({ dbPath, jobs });
  assert.equal((await first.api('PATCH', '/daily', [1, 2])).status, 400);
  const paused = await first.api<ScheduleView>('PATCH', '/daily', { enabled: false });
  assert.deepEqual([paused.status, paused.json.enabled], [200, false]);
  await first.stop();

  const second = h.start({ dbPath, jobs });
  const got = await second.api<ScheduleView>('GET', '/daily');
  assert.deepEqual([got.status, got.json.enabled], [200, false]);
});

test('GET /runs supports filtering by automationId and status, limit bounds, cursor/pageToken pagination, and legacy DB migration', async () => {
  const dbPath = h.dbFile('sched-runs-');
  const legacy = openSqlite(dbPath, `
    CREATE TABLE schedules (id TEXT PRIMARY KEY, source TEXT NOT NULL, def TEXT NOT NULL, created TEXT NOT NULL);
    CREATE TABLE runs (schedule TEXT NOT NULL, occurrence TEXT NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (schedule, occurrence));
  `);
  legacy.prepare('INSERT INTO runs (schedule, occurrence, status, at) VALUES (?, ?, ?, ?)').run('legacy-job', '2025-12-31T09:00:00.000Z', 'fired', '2025-12-31T09:00:01.000Z');
  legacy.close();

  let clock = new Date('2026-01-01T08:00:00Z');
  const { svc, api } = h.start({ dbPath, now: () => clock });
  await api('PUT', '/a', { agent: 'quack', cron: '0 9 * * *', sessionKey: 'sess:a', input: 'run a' });
  await api('PUT', '/b', { agent: 'quack', cron: '0 10 * * *', sessionKey: 'sess:b', input: 'run b' });

  clock = new Date('2026-01-03T11:00:00Z');
  await svc.tick();

  const { items: seen } = await collectPages<RunItem>(api, '/runs', 'runs', {
    cursorField: 'nextPageToken',
    paramForPage: (p) => (p % 2 === 0 ? 'pageToken' : 'cursor'),
  });
  assert.deepEqual([seen.length, seen.at(-1)?.automationId], [7, 'legacy-job']);

  const firedOnly = await api<{ runs: RunItem[] }>('GET', '/runs?status=fired');
  assert.equal(firedOnly.status, 200);
  assert.ok(firedOnly.json.runs.every((r) => r.status === 'fired'));
  assert.equal(firedOnly.json.runs.length, 3);

  const aMissed = await api<{ runs: RunItem[] }>('GET', '/runs?automationId=a&status=missed');
  assert.equal(aMissed.json.runs.length, 2);
  assert.ok(aMissed.json.runs.every((r) => r.automationId === 'a' && r.status === 'missed'));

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
  for (const [m, p, want] of [
    ['GET', '/runs', true], ['GET', '/pending', true], ['DELETE', '/pending/x', true],
    ['GET', '/state', true], ['POST', '/pause', true], ['POST', '/resume', true],
    ['GET', '/daily', true], ['PATCH', '/daily', true],
    ['POST', '/sdlc%2Fweekly-test-audit/run', true], ['POST', '/daily/run', true],
    ['GET', '/mcp', false], ['GET', '/events', false], ['PATCH', '/mcp', false], ['POST', '/events', false],
    ['POST', '/mcp/run', false], ['POST', '/events/run', false],
  ] as const) {
    assert.equal(allows(m, p), want, `${m} ${p}`);
  }
});

test('PATCH /:id merges direct on.when partial updates, preserves sibling when fields, and clears maxRounds via on.when', async () => {
  const { api } = h.start();
  await api('PUT', '/ev-when', {
    agent: 'quack',
    on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' }, when: { maxRounds: 2, sessionExists: true, roundKey: 'pr:{{pr}}' } },
    sessionKey: '{{linkedSession}}',
    input: 'fix',
  });

  const updated = await api<ScheduleView>('PATCH', '/ev-when', { on: { when: { maxRounds: 6 } } });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.json.on, {
    event: 'github.pr.review_submitted',
    match: { state: 'changes_requested' },
    when: { maxRounds: 6, sessionExists: true, roundKey: 'pr:{{pr}}' },
  });

  const clearedMax = await api<ScheduleView>('PATCH', '/ev-when', { on: { when: { maxRounds: null } } });
  assert.equal(clearedMax.status, 200);
  assert.deepEqual(clearedMax.json.on?.when, { sessionExists: true, roundKey: 'pr:{{pr}}' });

  const clearedAll = await api<ScheduleView>('PATCH', '/ev-when', { on: { when: { sessionExists: null, roundKey: null } } });
  assert.deepEqual([clearedAll.status, clearedAll.json.on?.when], [200, undefined]);

  const noopClear = await api<ScheduleView>('PATCH', '/ev-when', { on: { when: { maxRounds: null } } });
  assert.deepEqual([noopClear.status, noopClear.json.on?.when], [200, undefined]);
});

test('GET /links and GET /rounds support optional cursor pagination and preserve full lists when omitted', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const { svc, api } = h.start({ now: () => clock });

  await api('PUT', `/links/${encodeURIComponent('pr:a/b#1')}`, { sessionKey: 's:1' });
  clock = new Date('2026-01-01T08:01:00Z');
  await api('PUT', `/links/${encodeURIComponent('pr:a/b#2')}`, { sessionKey: 's:2' });
  await api('PUT', `/links/${encodeURIComponent('pr:a/b#3')}`, { sessionKey: 's:3' });
  clock = new Date('2026-01-01T08:02:00Z');
  await api('PUT', `/links/${encodeURIComponent('pr:a/b#4')}`, { sessionKey: 's:4' });

  const fullLinks = await api<{ links: Array<{ linkKey: string }>; nextCursor?: string }>('GET', '/links');
  assert.deepEqual([fullLinks.status, fullLinks.json.links.length, fullLinks.json.nextCursor], [200, 4, undefined]);

  const pagedLinks = await collectPages<{ linkKey: string }>(api, '/links', 'links');
  assert.equal(pagedLinks.pages, 2);
  assert.deepEqual(pagedLinks.items.map((l) => l.linkKey), ['pr:a/b#4', 'pr:a/b#2', 'pr:a/b#3', 'pr:a/b#1']);

  await api('PUT', '/t1', { agent: 'quack', on: { event: 'demo.ev', when: { maxRounds: 5, roundKey: '{{data.rk}}' } }, sessionKey: 's:{{data.rk}}', input: 'go' });
  await api('PUT', '/t2', { agent: 'quack', on: { event: 'demo.ev', when: { maxRounds: 5, roundKey: '{{data.rk}}' } }, sessionKey: 's:{{data.rk}}', input: 'go' });
  clock = new Date('2026-01-01T09:00:00Z');
  await svc.dispatchEvent('src', ev('demo.ev', { rk: 'r1' }, { id: 'e1', at: +clock }));
  clock = new Date('2026-01-01T09:01:00Z');
  await svc.dispatchEvent('src', ev('demo.ev', { rk: 'r2' }, { seq: 2, id: 'e2', at: +clock }));

  const fullRounds = await api<{ rounds: Array<{ triggerId: string; roundKey: string }>; nextCursor?: string }>('GET', '/rounds');
  assert.deepEqual([fullRounds.status, fullRounds.json.rounds.length, fullRounds.json.nextCursor], [200, 4, undefined]);

  const pagedRounds = await collectPages<{ triggerId: string; roundKey: string }>(api, '/rounds', 'rounds');
  assert.equal(pagedRounds.pages, 2);
  assert.deepEqual(pagedRounds.items.map((r) => `${r.triggerId}:${r.roundKey}`), ['t1:r2', 't2:r2', 't1:r1', 't2:r1']);

  for (const path of ['/links', '/rounds']) {
    for (const q of ['limit=0', 'limit=201', 'cursor=bad', 'cursor=']) {
      const bad = await api('GET', `${path}?${q}`);
      assert.deepEqual([bad.status, bad.type], [400, 'application/problem+json'], `${path} ${q}`);
    }
  }
});

test('event trigger runs persist their rendered title so history never leaks raw templates', async () => {
  const { svc, api } = h.start();
  await api('PUT', `/${encodeURIComponent('sdlc/pr-review')}`, {
    agent: 'quack',
    on: { event: 'github.pr.labeled', match: { label: 'quack:review' } },
    sessionKey: 'github:{{fullRepo}}#{{number}}',
    title: 'Review {{fullRepo}}#{{number}}: {{title}}',
    input: 'Review PR #{{number}}',
  });
  await svc.dispatchEvent('', ev('github.pr.labeled', { label: 'quack:review', fullRepo: 'fagerbergj/quack', number: 2816, title: 'Move design lint' }, { id: 'gh-1', at: Date.parse('2026-01-01T08:05:00Z') }));
  const res = await api<{ runs: RunItem[] }>('GET', '/runs');
  assert.deepEqual([res.status, res.json.runs[0]?.title], [200, 'Review fagerbergj/quack#2816: Move design lint']);
});

type PendingView = {
  id: string;
  triggerId: string;
  sessionKey: string;
  kind: 'action' | 'session';
  title: string;
  detail: string;
  at: string;
  expiresAt: string | null;
};

test('GET /pending lists queued triggers with pendingCount on GET / and DELETE /pending/:id drops them and updates run history', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const { svc, api } = h.start({ now: () => clock });

  await api('PUT', `/${encodeURIComponent('sdlc/pr-review')}`, {
    agent: 'quack',
    on: { event: 'github.pr.labeled', match: { label: 'quack:review' } },
    sessionKey: 'github:{{fullRepo}}#{{number}}',
    title: 'Review {{fullRepo}}#{{number}}',
    input: 'Review PR',
  });
  await api('PUT', `/${encodeURIComponent('sdlc/auto-merge')}`, {
    action: 'github.merge_pull_request',
    on: { event: 'github.pr.approved' },
    title: 'Auto-merge PR',
    params: { pr: '{{data.pr}}' },
  });
  await api('PUT', `/${encodeURIComponent('sdlc/templated-action')}`, {
    action: 'github.add_label',
    on: { event: 'github.pr.approved' },
    title: 'Label PR #{{data.pr}}',
    params: { pr: '{{data.pr}}' },
  });

  const before = await api<{ pendingCount: number }>('GET', '/');
  assert.deepEqual([before.status, before.json.pendingCount], [200, 0]);

  await api('POST', '/pause');
  clock = new Date('2026-01-01T09:00:00Z');
  await svc.dispatchEvent('src', ev('github.pr.labeled', { label: 'quack:review', fullRepo: 'acme/app', number: 42 }, { id: 'ev-sess', at: +clock }));
  clock = new Date('2026-01-01T09:05:00Z');
  await svc.dispatchEvent('src', ev('github.pr.approved', { pr: 42 }, { seq: 2, id: 'ev-act', at: +clock }));

  const listed = await api<{ pendingCount: number }>('GET', '/');
  assert.deepEqual([listed.status, listed.json.pendingCount], [200, 3]);

  const pending = await api<{ pending: PendingView[] }>('GET', '/pending');
  assert.equal(pending.status, 200);
  assert.deepEqual(pending.json.pending, [
    {
      id: 'sdlc/pr-review:ev-sess',
      triggerId: 'sdlc/pr-review',
      sessionKey: 'github:acme/app#42',
      kind: 'session',
      title: 'Review acme/app#42',
      detail: 'quack',
      at: '2026-01-01T09:00:00.000Z',
      expiresAt: '2026-01-01T15:00:00.000Z',
    },
    {
      id: 'sdlc/auto-merge:ev-act',
      triggerId: 'sdlc/auto-merge',
      sessionKey: '',
      kind: 'action',
      title: 'Auto-merge PR',
      detail: 'github.merge_pull_request (github.pr.approved)',
      at: '2026-01-01T09:05:00.000Z',
      expiresAt: '2026-01-01T15:05:00.000Z',
    },
    {
      id: 'sdlc/templated-action:ev-act',
      triggerId: 'sdlc/templated-action',
      sessionKey: '',
      kind: 'action',
      title: 'github.add_label',
      detail: 'github.add_label (github.pr.approved)',
      at: '2026-01-01T09:05:00.000Z',
      expiresAt: '2026-01-01T15:05:00.000Z',
    },
  ]);

  const badMethodList = await api('POST', '/pending', {});
  assert.deepEqual([badMethodList.status, badMethodList.allow], [405, 'GET']);
  const badMethodItem = await api('GET', `/pending/${encodeURIComponent('sdlc/pr-review:ev-sess')}`);
  assert.deepEqual([badMethodItem.status, badMethodItem.allow], [405, 'DELETE']);
  const missing = await api('DELETE', '/pending/nope');
  assert.deepEqual([missing.status, missing.type], [404, 'application/problem+json']);

  clock = new Date('2026-01-01T09:10:00Z');
  const del = await api('DELETE', `/pending/${encodeURIComponent('sdlc/pr-review:ev-sess')}`);
  assert.equal(del.status, 204);

  const afterList = await api<{ pendingCount: number }>('GET', '/');
  assert.equal(afterList.json.pendingCount, 2);
  const afterPending = await api<{ pending: PendingView[] }>('GET', '/pending');
  assert.deepEqual(afterPending.json.pending.map((p) => p.id), ['sdlc/auto-merge:ev-act', 'sdlc/templated-action:ev-act']);

  const droppedRuns = await api<{ runs: RunItem[] }>('GET', '/runs?status=dropped');
  assert.equal(droppedRuns.json.runs.length, 1);
  assert.deepEqual(
    [droppedRuns.json.runs[0]?.automationId, droppedRuns.json.runs[0]?.occurrence, droppedRuns.json.runs[0]?.detail, droppedRuns.json.runs[0]?.sessionKey, droppedRuns.json.runs[0]?.title],
    ['sdlc/pr-review', 'ev-sess', 'dropped by user', 'github:acme/app#42', 'Review acme/app#42'],
  );

  // Dropping a queued action trigger returns 204 and records its run row as dropped by user.
  clock = new Date('2026-01-01T09:11:00Z');
  const delAction = await api('DELETE', `/pending/${encodeURIComponent('sdlc/auto-merge:ev-act')}`);
  assert.equal(delAction.status, 204);
  const droppedAfterAction = await api<{ runs: RunItem[] }>('GET', '/runs?status=dropped');
  const droppedAction = droppedAfterAction.json.runs.find((r) => r.automationId === 'sdlc/auto-merge');
  assert.deepEqual(
    [droppedAction?.automationId, droppedAction?.occurrence, droppedAction?.status, droppedAction?.detail],
    ['sdlc/auto-merge', 'ev-act', 'dropped', 'dropped by user'],
  );

  // Deleting the same id again returns 404.
  const delAgain = await api('DELETE', `/pending/${encodeURIComponent('sdlc/pr-review:ev-sess')}`);
  assert.equal(delAgain.status, 404);
});

test('automations validate, patch, expose via MCP, and forward first-class skills on cron, event, and manual runs', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const { svc, api } = h.start({
    now: () => clock,
    knownSkills: new Set(['pr-review', 'daily-briefing', 'doctor']),
    fetch: (async (url: string, init?: RequestInit) => {
      if (url.includes('/invocations')) {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
        sent.push({ url, body });
      }
      return jsonRes({}, 202);
    }) as typeof fetch,
  });

  // Validation rejects skills with action, empty array, blank/non-string items, and unknown skills.
  for (const bad of [
    { action: 'github.merge_pull_request', cron: '0 9 * * *', skills: ['pr-review'] },
    { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:1', input: 'hi', skills: [] },
    { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:1', input: 'hi', skills: [''] },
    { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:1', input: 'hi', skills: [123] },
    { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:1', input: 'hi', skills: ['nonexistent'] },
  ]) {
    const res = await api('PUT', '/bad-skills', bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }

  // Cron schedule with skills forwards skills on tick() and runNow(), and PATCH updates or clears skills.
  const created = await api<ScheduleView & { skills?: string[] }>('PUT', '/morning', {
    agent: 'quack',
    cron: '0 9 * * *',
    sessionKey: 'briefing:morning',
    input: 'Build the morning briefing.',
    skills: ['daily-briefing'],
  });
  assert.deepEqual([created.status, created.json.skills], [201, ['daily-briefing']]);

  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();
  assert.deepEqual(sent.at(-1)?.body.skills, ['daily-briefing']);

  const manual = await api('POST', '/morning/run', {});
  assert.equal(manual.status, 200);
  assert.deepEqual(sent.at(-1)?.body.skills, ['daily-briefing']);

  // PATCH updates skills, rejects invalid skills with 422, and clears with null.
  const patched = await api<ScheduleView & { skills?: string[] }>('PATCH', '/morning', { skills: ['daily-briefing', 'doctor'] });
  assert.deepEqual([patched.status, patched.json.skills], [200, ['daily-briefing', 'doctor']]);
  assert.equal((await api('PATCH', '/morning', { skills: ['nope'] })).status, 422);
  const cleared = await api<ScheduleView & { skills?: string[] }>('PATCH', '/morning', { skills: null });
  assert.deepEqual([cleared.status, cleared.json.skills], [200, undefined]);

  // Event trigger forwards skills in buildTriggerSubmission.
  const evAuto = await api('PUT', '/pr-ev', {
    agent: 'quack',
    on: { event: 'github.pr.labeled' },
    sessionKey: 'github:{{data.repo}}#{{data.number}}',
    input: 'Review pull request {{data.repo}}#{{data.number}}.',
    skills: ['pr-review'],
  });
  assert.equal(evAuto.status, 201);
  await svc.dispatchEvent('', ev('github.pr.labeled', { repo: 'acme/app', number: 12 }, { id: 'ev-pr-1' }));
  assert.deepEqual(sent.at(-1)?.body.skills, ['pr-review']);
  assert.equal(sent.at(-1)?.body.input, 'Review pull request acme/app#12.');

  // MCP automations_upsert persists skills and automations_list includes them.
  const upsert = await api<{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }>('POST', '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'automations_upsert',
      arguments: { id: 'mcp-skill-job', agent: 'quack', cron: '0 10 * * *', sessionKey: 'ops:doc', input: 'Run check.', skills: ['doctor'] },
    },
  });
  assert.equal(upsert.status, 200);
  assert.ok(!upsert.json.result?.isError, JSON.stringify(upsert.json));
  const fetched = await api<{ skills?: string[] }>('GET', '/mcp-skill-job');
  assert.deepEqual(fetched.json.skills, ['doctor']);
});
