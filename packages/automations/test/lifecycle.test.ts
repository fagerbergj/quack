import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { jsonRes } from '@quack/sdk/testing';
import { manifest } from '../src/manifest.ts';
import { sweepAutoArchive } from '../src/http-routes.ts';
import { settingsProblems } from '../src/settings.ts';
import { createAutomationsHarness, ev } from './helpers.ts';

type MockSession = {
  key: string;
  state: 'running' | 'idle' | 'stopped' | 'archived';
  pinned?: boolean;
  group?: string;
  pendingAsks?: number;
  lastActivity: string;
  ticket?: { ref: string; url?: string };
  expectedDeliverables?: Array<{ kind: string; deliveredAt?: string }>;
};

const h = createAutomationsHarness();
afterEach(() => h.cleanup());

function makeMockDistributor(initial: MockSession[]) {
  const map = new Map(initial.map((s) => [s.key, structuredClone(s)]));
  const patches: Array<{ key: string; body: Record<string, unknown> }> = [];
  const queries: string[] = [];

  const doFetch = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    if (u.pathname === '/sessions') {
      const q = u.searchParams.get('q') ?? '';
      queries.push(q);
      let rows = [...map.values()];
      const ticketMatch = /ticket\.ref:"([^"]+)"/.exec(q);
      if (ticketMatch) rows = rows.filter((r) => r.ticket?.ref === ticketMatch[1]);
      if (q.includes('NOT state:archived') || q.includes('-state:archived')) rows = rows.filter((r) => r.state !== 'archived');
      else if (q.includes('state:archived')) rows = rows.filter((r) => r.state === 'archived');
      if (q.includes('-state:running')) rows = rows.filter((r) => r.state !== 'running');
      if (q.includes('pendingAsks:0')) rows = rows.filter((r) => (r.pendingAsks ?? 0) === 0);
      if (q.includes('pinned:false')) rows = rows.filter((r) => r.pinned !== true);
      return jsonRes({ sessions: rows });
    }
    const m = /^\/sessions\/([^/]+)(\/invocations)?$/.exec(u.pathname);
    if (m) {
      const key = decodeURIComponent(m[1]!);
      if (m[2] === '/invocations' && method === 'POST') {
        const existing = map.get(key);
        if (existing?.state === 'running') return jsonRes({ detail: 'session is busy' }, 409);
        if (!existing) map.set(key, { key, state: 'running', pinned: false, pendingAsks: 0, lastActivity: '2026-12-12T00:00:00.000Z' });
        return jsonRes({}, 202);
      }
      const row = map.get(key);
      if (method === 'GET') return row ? jsonRes(row, 200) : jsonRes({ detail: 'no such session' }, 404);
      if (method === 'PATCH') {
        if (!row) return jsonRes({ detail: 'no such session' }, 404);
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
        patches.push({ key, body });
        if (body.state === 'archived' || body.state === 'stopped') row.state = body.state;
        if ('ticket' in body) row.ticket = (body.ticket as MockSession['ticket']) ?? undefined;
        return jsonRes(row, 200);
      }
    }
    return jsonRes({ detail: 'not found' }, 404);
  }) as typeof fetch;

  return { map, patches, queries, doFetch };
}

test('automations.archive_session action archives eligible sessions and refuses running, pinned, or pending-ask sessions', async () => {
  assert.ok(manifest.triggerActions?.some((a) => a.name === 'archive_session' && a.params?.includes('sessionKey')));
  const mock = makeMockDistributor([
    { key: 'idle:1', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
    { key: 'arch:1', state: 'archived', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
    { key: 'run:1', state: 'running', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
    { key: 'pin:1', state: 'idle', pinned: true, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
    { key: 'ask:1', state: 'stopped', pinned: false, pendingAsks: 1, lastActivity: '2026-12-10T00:00:00Z' },
  ]);
  const { svc } = h.start({ fetch: mock.doFetch });

  assert.equal((await svc.invokeAction!('archive_session', { sessionKey: 'idle:1' }, { trust: 'private' })).ok, true);
  assert.equal(mock.map.get('idle:1')?.state, 'archived');

  const already = await svc.invokeAction!('archive_session', { sessionKey: 'arch:1' }, { trust: 'private' });
  assert.deepEqual([already.ok, already.status], [true, 200]);

  for (const [key, status] of [['run:1', 409], ['pin:1', 409], ['ask:1', 409], ['missing:1', 404], ['bad key', 400]] as const) {
    const res = await svc.invokeAction!('archive_session', { sessionKey: key }, { trust: 'private' });
    assert.deepEqual([res.ok, res.status], [false, status], key);
  }
  assert.equal((await svc.invokeAction!('no_such_action', {}, { trust: 'private' })).status, 404);
});

test('github.issue.closed archives ticket-linked and legacy impl sessions, and github.pr.closed archives ONLY the 1:1 github: review session', async () => {
  const mock = makeMockDistributor([
    { key: 'github:acme/app#42', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
    { key: 'github:acme/app#43', state: 'idle', pinned: true, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
    { key: 'github:acme/app#44', state: 'idle', pinned: false, group: 'Release', pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
    { key: 'work:42', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z', ticket: { ref: 'github.issue:acme/app#42' } },
    { key: 'impl:acme/app#42', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
    { key: 'pinned:42', state: 'idle', pinned: true, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z', ticket: { ref: 'github.issue:acme/app#42' } },
    { key: 'running:42', state: 'running', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z', ticket: { ref: 'github.issue:acme/app#42' } },
    { key: 'asking:42', state: 'idle', pinned: false, pendingAsks: 2, lastActivity: '2026-12-10T00:00:00Z', ticket: { ref: 'github.issue:acme/app#42' } },
    { key: 'test-audit:acme/app', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
  ]);
  const { svc } = h.start({ fetch: mock.doFetch });

  // PR closed archives the 1:1 github: PR review session, but NEVER touches 1:N impl/work/maintenance sessions, pinned, or grouped reviews.
  await svc.dispatchEvent('', ev('github.pr.closed', { owner: 'acme', repo: 'app', fullRepo: 'acme/app', number: 42, merged: true }, { id: 'pr-close-42' }));
  await svc.dispatchEvent('', ev('github.pr.closed', { owner: 'acme', repo: 'app', fullRepo: 'acme/app', number: 43, merged: true }, { id: 'pr-close-43' }));
  await svc.dispatchEvent('', ev('github.pr.closed', { owner: 'acme', repo: 'app', fullRepo: 'acme/app', number: 44, merged: true }, { id: 'pr-close-44' }));
  assert.equal(mock.map.get('github:acme/app#42')?.state, 'archived');
  assert.equal(mock.map.get('github:acme/app#43')?.state, 'idle', 'pinned review spared');
  assert.equal(mock.map.get('github:acme/app#44')?.state, 'idle', 'grouped review spared');
  assert.equal(mock.map.get('work:42')?.state, 'idle', '1:N ticket session spared on PR close');
  assert.equal(mock.map.get('impl:acme/app#42')?.state, 'stopped', '1:N impl session spared on PR close');
  assert.equal(mock.map.get('test-audit:acme/app')?.state, 'idle', 'standing maintenance session spared on PR close');

  // PR reopened unarchives the 1:1 PR review session.
  await svc.dispatchEvent('', ev('github.pr.reopened', { owner: 'acme', repo: 'app', fullRepo: 'acme/app', number: 42 }, { id: 'pr-reopen-42' }));
  assert.equal(mock.map.get('github:acme/app#42')?.state, 'stopped');

  // Issue closed archives work:42 and legacy impl:acme/app#42, skipping pinned, running, and pending-ask sessions.
  await svc.dispatchEvent('', ev('github.issue.closed', { owner: 'acme', repo: 'app', fullRepo: 'acme/app', number: 42 }, { id: 'iss-close-1' }));
  assert.equal(mock.map.get('work:42')?.state, 'archived');
  assert.equal(mock.map.get('impl:acme/app#42')?.state, 'archived');
  assert.equal(mock.map.get('pinned:42')?.state, 'idle');
  assert.equal(mock.map.get('running:42')?.state, 'running');
  assert.equal(mock.map.get('asking:42')?.state, 'idle');

  // Issue reopened unarchives both archived sessions back to stopped.
  await svc.dispatchEvent('', ev('github.issue.reopened', { owner: 'acme', repo: 'app', fullRepo: 'acme/app', number: 42 }, { id: 'iss-reopen-1' }));
  assert.equal(mock.map.get('work:42')?.state, 'stopped');
  assert.equal(mock.map.get('impl:acme/app#42')?.state, 'stopped');
});

test('github.issue.* event trigger best-effort attaches ticket ref/url on fired and busy-queued triggers without overwriting an existing ticket', async () => {
  const mock = makeMockDistributor([
    { key: 'impl:acme/app#20', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z', ticket: { ref: 'ticket:PROJ-9' } },
    { key: 'impl:acme/app#30', state: 'running', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' },
  ]);
  const { svc, api } = h.start({
    fetch: mock.doFetch,
    jobs: {
      'sdlc/issue-plan': {
        agent: 'quack',
        on: { event: 'github.issue.labeled', match: { label: 'quack:implement' } },
        sessionKey: 'impl:{{fullRepo}}#{{number}}',
        input: 'Plan {{fullRepo}}#{{number}}',
      },
    },
  });

  await svc.dispatchEvent('', ev('github.issue.labeled', { fullRepo: 'acme/app', number: 10, label: 'quack:implement', url: 'https://github.com/acme/app/issues/10' }, { id: 'iss-lbl-10' }));
  assert.deepEqual(mock.map.get('impl:acme/app#10')?.ticket, { ref: 'github.issue:acme/app#10', url: 'https://github.com/acme/app/issues/10' });

  await svc.dispatchEvent('', ev('github.issue.labeled', { fullRepo: 'acme/app', number: 20, label: 'quack:implement', url: 'https://github.com/acme/app/issues/20' }, { id: 'iss-lbl-20' }));
  assert.deepEqual(mock.map.get('impl:acme/app#20')?.ticket, { ref: 'ticket:PROJ-9' }, 'existing ticket is preserved');

  // Busy target session queues the trigger, and still receives ticket linkage immediately.
  const queued = await svc.dispatchEvent('', ev('github.issue.labeled', { fullRepo: 'acme/app', number: 30, label: 'quack:implement', url: 'https://github.com/acme/app/issues/30' }, { id: 'iss-lbl-30' }));
  assert.equal(queued.queued, 1);
  assert.deepEqual(mock.map.get('impl:acme/app#30')?.ticket, { ref: 'github.issue:acme/app#30', url: 'https://github.com/acme/app/issues/30' });

  // While paused, an existing session gets ticket linkage immediately, and a brand-new session gets it when resume drains the queue.
  mock.map.set('impl:acme/app#40', { key: 'impl:acme/app#40', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00Z' });
  await api('POST', '/pause', {});
  const pausedExisting = await svc.dispatchEvent('', ev('github.issue.labeled', { fullRepo: 'acme/app', number: 40, label: 'quack:implement', url: 'https://github.com/acme/app/issues/40' }, { id: 'iss-lbl-40' }));
  assert.equal(pausedExisting.queued, 1);
  assert.deepEqual(mock.map.get('impl:acme/app#40')?.ticket, { ref: 'github.issue:acme/app#40', url: 'https://github.com/acme/app/issues/40' });

  const pausedNew = await svc.dispatchEvent('', ev('github.issue.labeled', { fullRepo: 'acme/app', number: 41, label: 'quack:implement', url: 'https://github.com/acme/app/issues/41' }, { id: 'iss-lbl-41' }));
  assert.equal(pausedNew.queued, 1);
  assert.equal(mock.map.has('impl:acme/app#41'), false);

  await api('POST', '/resume');
  await svc.whenIdle();
  assert.deepEqual(mock.map.get('impl:acme/app#41')?.ticket, { ref: 'github.issue:acme/app#41', url: 'https://github.com/acme/app/issues/41' });
});

test('sweepAutoArchive archives completed deliverables past grace and idle ephemeral sessions while sparing standing, pinned, grouped, ticketed, and active threads', async () => {
  const now = new Date('2026-12-15T12:00:00.000Z');
  const mock = makeMockDistributor([
    // Path A: all deliverables complete & past 1h grace -> archive
    { key: 'custom:done', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-15T10:30:00.000Z', expectedDeliverables: [{ kind: 'github.pr', deliveredAt: '2026-12-15T10:45:00.000Z' }] },
    // Path A: all deliverables complete but still inside 1h grace -> keep
    { key: 'custom:recent-done', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-15T11:30:00.000Z', expectedDeliverables: [{ kind: 'github.pr', deliveredAt: '2026-12-15T10:00:00.000Z' }] },
    // Path A: incomplete deliverable -> keep (even if ephemeral & old)
    { key: 'github:acme/app#1', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z', expectedDeliverables: [{ kind: 'review.report' }] },
    // Path B: idle ephemeral threads past 48h -> archive
    { key: 'github:acme/app#99', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-13T11:59:00.000Z' },
    { key: 'dependabot-alert:acme/app#3', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00.000Z' },
    { key: 'sleeper:L1:9:lineup', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00.000Z' },
    { key: 'homelab:alerts:disk', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00.000Z' },
    // Path B: ephemeral under 48h -> keep
    { key: 'github:acme/app#100', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-14T12:00:00.000Z' },
    // Protected by group, ticket, pinned, or standing prefix (including with completed deliverables) -> keep
    { key: 'github:acme/app#grouped', state: 'idle', pinned: false, group: 'Release', pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'custom:grouped-done', state: 'idle', pinned: false, group: 'Release', pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z', expectedDeliverables: [{ kind: 'github.pr', deliveredAt: '2026-12-01T00:00:00.000Z' }] },
    { key: 'github:acme/app#ticketed', state: 'idle', pinned: false, ticket: { ref: 'ticket:OPS-1' }, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'github:acme/app#pinned', state: 'idle', pinned: true, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'home:main', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'briefing:daily', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'inbox:triage', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'news:daily', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'homelab:updates', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'test-audit:acme/app', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z', expectedDeliverables: [{ kind: 'github.pr', deliveredAt: '2026-12-01T00:00:00.000Z' }] },
    { key: 'doc-audit:acme/app', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'code-hygiene:acme/app', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'maint:deps', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
    { key: 'impl:acme/app#5', state: 'stopped', pinned: false, pendingAsks: 0, lastActivity: '2026-12-01T00:00:00.000Z' },
  ]);

  const out = await sweepAutoArchive({ distributorUrl: 'http://d', doFetch: mock.doFetch, now: () => now });
  assert.deepEqual(out.archived.sort(), [
    'custom:done',
    'dependabot-alert:acme/app#3',
    'github:acme/app#99',
    'homelab:alerts:disk',
    'sleeper:L1:9:lineup',
  ]);
  assert.deepEqual(out.refused, []);
});

test('tick() runs autoArchive sweep once per hour when retentionSweep is enabled (default) and settings validates autoArchive', async () => {
  assert.deepEqual(settingsProblems({ retentionSweep: true, autoArchive: false }), []);
  assert.ok(settingsProblems({ autoArchive: 'yes' }).some((p) => p.includes('autoArchive')));

  let clock = new Date('2026-12-15T12:00:00.000Z');
  const mock = makeMockDistributor([
    { key: 'github:acme/app#1', state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-10T00:00:00.000Z' },
  ]);
  const { svc } = h.start({ retentionSweep: true, now: () => clock, fetch: mock.doFetch });

  await svc.tick();
  assert.equal(mock.map.get('github:acme/app#1')?.state, 'archived');
  const firstQueries = mock.queries.filter((q) => q.includes('pinned:false')).length;
  assert.equal(firstQueries, 1);

  // Within the same hour: does not re-run auto-archive sweep.
  clock = new Date('2026-12-15T12:30:00.000Z');
  await svc.tick();
  assert.equal(mock.queries.filter((q) => q.includes('pinned:false')).length, 1);

  // Next hour: runs again.
  clock = new Date('2026-12-15T13:00:01.000Z');
  await svc.tick();
  assert.equal(mock.queries.filter((q) => q.includes('pinned:false')).length, 2);
});
