import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { jsonRes } from '@quack/sdk/testing';
import { createAutomationsHarness, ev } from './helpers.ts';

type PauseStateJson = { paused: boolean; pausedAt: string | null; reason: string | null };
type ListJson = PauseStateJson & { automations: Array<{ id: string; enabled?: boolean; lastRun: string | null; nextRun: string | null }> };
type RunJson = { automationId: string; occurrence: string; status: string; detail?: string; sessionKey?: string };
type RunsJson = { runs: RunJson[] };

const h = createAutomationsHarness();
afterEach(() => h.cleanup());

test('GET /state and GET / expose pause state, and POST /pause persists across service restart', async () => {
  const dbPath = h.dbFile('auto-pause-');
  let clock = new Date('2026-01-01T08:00:00Z');
  const first = h.start({ dbPath, now: () => clock });

  const initial = await first.api<PauseStateJson>('GET', '/state');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json, { paused: false, pausedAt: null, reason: null });

  const listedBefore = await first.api<ListJson>('GET', '/');
  assert.deepEqual([listedBefore.status, listedBefore.json.paused, listedBefore.json.pausedAt], [200, false, null]);

  clock = new Date('2026-01-01T09:15:00Z');
  const paused = await first.api<PauseStateJson>('POST', '/pause', { reason: 'maintenance window' });
  assert.equal(paused.status, 200);
  assert.deepEqual(paused.json, { paused: true, pausedAt: '2026-01-01T09:15:00.000Z', reason: 'maintenance window' });
  await first.stop();

  clock = new Date('2026-01-01T10:00:00Z');
  const second = h.start({ dbPath, now: () => clock });
  assert.deepEqual((await second.api<PauseStateJson>('GET', '/state')).json, { paused: true, pausedAt: '2026-01-01T09:15:00.000Z', reason: 'maintenance window' });
  const listedAfter = await second.api<ListJson>('GET', '/');
  assert.deepEqual([listedAfter.json.paused, listedAfter.json.pausedAt, listedAfter.json.reason], [true, '2026-01-01T09:15:00.000Z', 'maintenance window']);

  const resumed = await second.api<PauseStateJson>('POST', '/resume');
  assert.equal(resumed.status, 200);
  assert.deepEqual(resumed.json, { paused: false, pausedAt: null, reason: null });
  await second.stop();

  const third = h.start({ dbPath, now: () => clock });
  assert.deepEqual((await third.api<PauseStateJson>('GET', '/state')).json, { paused: false, pausedAt: null, reason: null });
});

test('while paused, cron ticks are suppressed while matching event triggers (sessions and actions) are queued and CRUD still works', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: string[] = [];
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async (url: string) => (submitted.push(url), jsonRes({}, 202))) as typeof fetch,
    invokeAction: async (action, params) => (actions.push({ action, params }), { ok: true }),
  });

  await api('PUT', '/hourly', { agent: 'quack', cron: '0 * * * *', sessionKey: 's:hourly', input: 'ping' });
  await api('PUT', '/ev-session', { agent: 'quack', on: { event: 'github.pr.labeled' }, sessionKey: 's:pr', input: 'review', whenBusy: 'drop' });
  await api('PUT', '/ev-action', { action: 'github.merge_pull_request', on: { event: 'github.pr.approved' }, params: { pr: '{{data.pr}}' } });

  const paused = await api<PauseStateJson>('POST', '/pause');
  assert.equal(paused.status, 200);
  assert.deepEqual(paused.json, { paused: true, pausedAt: '2026-01-01T08:00:00.000Z', reason: null });

  for (const iso of ['2026-01-01T09:00:00Z', '2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z']) {
    clock = new Date(iso);
    await svc.tick();
  }
  const ev1 = await svc.dispatchEvent('src', ev('github.pr.labeled', {}, { id: 'e1', at: +clock }));
  const ev2 = await svc.dispatchEvent('src', ev('github.pr.approved', { pr: 42 }, { seq: 2, id: 'e2', at: +clock }));
  // run.ended must not drain pending triggers while globally paused.
  await svc.dispatchEvent('s:pr', ev('run.ended', {}, { seq: 3, id: 'e3', at: +clock }));
  assert.deepEqual([ev1.fired, ev1.queued, ev2.fired, ev2.queued], [0, 1, 0, 1]);
  assert.deepEqual([submitted, actions], [[], []]);

  const { json: queuedRuns } = await api<RunsJson>('GET', '/runs?status=queued');
  assert.equal(queuedRuns.runs.length, 2);
  for (const r of queuedRuns.runs) assert.equal(r.detail, 'queued while automations paused');

  // Editing/toggling individual automations still works while globally paused.
  const patched = await api<{ enabled?: boolean }>('PATCH', '/hourly', { enabled: false });
  assert.deepEqual([patched.status, patched.json.enabled], [200, false]);
  const reenabled = await api<{ enabled?: boolean }>('PATCH', '/hourly', { enabled: true });
  assert.deepEqual([reenabled.status, reenabled.json.enabled], [200, true]);
});

test('queued session and action triggers survive restart while paused and fire immediately on resume', async () => {
  const dbPath = h.dbFile('auto-pause-queue-');
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: string[] = [];
  const actions: Array<{ action: string; params: Record<string, unknown>; trust?: string }> = [];
  const fakeFetch = (async (_url: string, init?: RequestInit) => {
    submitted.push((JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { requestId: string }).requestId);
    return jsonRes({}, 202);
  }) as typeof fetch;
  const invokeAction = async (action: string, params: Record<string, unknown>, ctx: { trust?: string }) => {
    actions.push({ action, params, trust: ctx.trust });
    return { ok: true, detail: 'merged' };
  };

  const first = h.start({ dbPath, now: () => clock, fetch: fakeFetch, invokeAction });
  await first.api('PUT', '/ev-session', { agent: 'quack', on: { event: 'github.pr.labeled', when: { maxRounds: 2 } }, sessionKey: 's:pr', input: 'review' });
  await first.api('PUT', '/ev-action', { action: 'github.merge_pull_request', on: { event: 'github.pr.approved', when: { maxRounds: 2 } }, params: { pr: '{{data.pr}}' }, trust: 'public' });
  await first.api('POST', '/pause');

  clock = new Date('2026-01-01T09:00:00Z');
  const r1 = await first.svc.dispatchEvent('src', ev('github.pr.labeled', {}, { id: 'e-sess', at: +clock }));
  const r2 = await first.svc.dispatchEvent('src', ev('github.pr.approved', { pr: 7 }, { seq: 2, id: 'e-act', at: +clock }));
  // Duplicate dedupeKey while paused is ignored and only queued once.
  const dup1 = await first.svc.dispatchEvent('src', ev('github.pr.labeled', {}, { id: 'e-sess', at: +clock }));
  const dup2 = await first.svc.dispatchEvent('src', ev('github.pr.approved', { pr: 7 }, { seq: 3, id: 'e-act', at: +clock }));
  assert.deepEqual([r1.queued, r2.queued, dup1.queued, dup2.queued], [1, 1, 0, 0]);
  await first.stop();

  clock = new Date('2026-01-01T10:00:00Z');
  const second = h.start({ dbPath, now: () => clock, fetch: fakeFetch, invokeAction });
  assert.deepEqual([submitted, actions], [[], []]);

  // Resuming drains queued triggers immediately without needing a tick.
  await second.api('POST', '/resume');
  await second.svc.whenIdle();
  assert.deepEqual(submitted, ['trigger:ev-session:e-sess']);
  assert.deepEqual(actions, [{ action: 'github.merge_pull_request', params: { pr: '7' }, trust: 'public' }]);

  const { json: fired } = await second.api<RunsJson>('GET', '/runs?status=fired');
  assert.deepEqual(fired.runs.map((r) => r.automationId).sort(), ['ev-action', 'ev-session']);
  const { json: rounds } = await second.api<{ rounds: Array<{ triggerId: string; count: number }> }>('GET', '/rounds');
  assert.deepEqual(rounds.rounds.map((r) => `${r.triggerId}:${r.count}`).sort(), ['ev-action:1', 'ev-session:1']);
});

test('queued triggers for automations disabled or deleted while paused are dropped on resume', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: string[] = [];
  const actions: string[] = [];
  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async (url: string) => (submitted.push(url), jsonRes({}, 202))) as typeof fetch,
    invokeAction: async (action) => (actions.push(action), { ok: true }),
  });

  await api('PUT', '/will-disable', { agent: 'quack', on: { event: 'demo.a' }, sessionKey: 's:a', input: 'a' });
  await api('PUT', '/will-delete', { action: 'github.merge_pull_request', on: { event: 'demo.b' }, params: { pr: '1' } });
  await api('POST', '/pause');

  await svc.dispatchEvent('src', ev('demo.a', {}, { id: 'e-dis', at: +clock }));
  await svc.dispatchEvent('src', ev('demo.b', {}, { seq: 2, id: 'e-del', at: +clock }));

  await api('PATCH', '/will-disable', { enabled: false });
  await api('DELETE', '/will-delete');

  clock = new Date('2026-01-01T09:00:00Z');
  await api('POST', '/resume');
  await svc.whenIdle();
  assert.deepEqual([submitted, actions], [[], []]);

  const { json } = await api<RunsJson>('GET', '/runs?status=dropped');
  assert.equal(json.runs.length, 2);
  for (const r of json.runs) assert.equal(r.detail, 'automation disabled or removed');
});

test('queued triggers older than PENDING_TTL_MS expire on resume and action 5xx retries until success', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  let actionMode: 'fail500' | 'fail400' | 'ok' = 'fail500';
  const submitted: string[] = [];
  const actionCalls: string[] = [];
  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async (url: string) => (submitted.push(url), jsonRes({}, 202))) as typeof fetch,
    invokeAction: async (action) => {
      actionCalls.push(action);
      if (actionMode === 'fail500') return { ok: false, status: 500, detail: 'upstream down' };
      if (actionMode === 'fail400') return { ok: false, status: 400, detail: 'bad params' };
      return { ok: true, detail: 'done' };
    },
  });

  await api('PUT', '/stale-sess', { agent: 'quack', on: { event: 'demo.stale' }, sessionKey: 's:stale', input: 'old' });
  await api('PUT', '/stale-act', { action: 'demo.stale', on: { event: 'demo.stale' }, params: {} });
  await api('PUT', '/retry-act', { action: 'demo.retry', on: { event: 'demo.retry' }, params: {} });
  await api('PUT', '/drop-act', { action: 'demo.drop', on: { event: 'demo.drop' }, params: {} });
  await api('POST', '/pause');

  await svc.dispatchEvent('src', ev('demo.stale', {}, { id: 'e-stale', at: +clock }));

  // Advance 6h so stale events cross PENDING_TTL_MS, then queue fresh action events.
  clock = new Date('2026-01-01T14:00:00Z');
  await svc.dispatchEvent('src', ev('demo.retry', {}, { seq: 2, id: 'e-retry', at: +clock }));
  await svc.dispatchEvent('src', ev('demo.drop', {}, { seq: 3, id: 'e-drop', at: +clock }));

  await api('POST', '/resume');
  await svc.whenIdle();
  assert.deepEqual(submitted, []);
  const { json: expired } = await api<RunsJson>('GET', '/runs?status=expired');
  assert.deepEqual(expired.runs.map((r) => r.automationId).sort(), ['stale-act', 'stale-sess']);

  // Both fresh actions hit 500 on resume and stay pending; next tick fires retry-act once upstream recovers.
  assert.deepEqual(actionCalls, ['demo.retry', 'demo.drop']);
  actionMode = 'ok';
  await api('PATCH', '/drop-act', { enabled: false });
  await svc.tick();
  const { json: retryRuns } = await api<RunsJson>('GET', '/runs?automationId=retry-act');
  assert.equal(retryRuns.runs[0]?.status, 'fired');

  // Verify 4xx action failure during resume drops immediately without retrying.
  await api('PATCH', '/drop-act', { enabled: true });
  await api('POST', '/pause');
  await svc.dispatchEvent('src', ev('demo.drop', {}, { seq: 4, id: 'e-drop-400', at: +clock }));
  actionMode = 'fail400';
  await api('POST', '/resume');
  await svc.whenIdle();
  const { json: dropped400 } = await api<RunsJson>('GET', '/runs?automationId=drop-act&status=dropped');
  assert.ok(dropped400.runs.some((r) => r.occurrence === 'e-drop-400' && r.detail === 'bad params'));
});

test('resuming advances cron cursors without firing missed historical runs, then fires on next occurrence and event', async () => {
  const dbPath = h.dbFile('auto-resume-');
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: string[] = [];
  const fakeFetch = (async (_url: string, init?: RequestInit) => {
    submitted.push((JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { requestId: string }).requestId);
    return jsonRes({}, 202);
  }) as typeof fetch;

  const first = h.start({ dbPath, now: () => clock, fetch: fakeFetch });
  await first.api('PUT', '/hourly', { agent: 'quack', cron: '0 * * * *', sessionKey: 's:hourly', input: 'ping' });
  await first.api('PUT', '/never-ran', { agent: 'quack', cron: '30 * * * *', sessionKey: 's:half', input: 'half' });
  await first.api('PUT', '/ev', { agent: 'quack', on: { event: 'demo.ping' }, sessionKey: 's:ev', input: 'pong' });

  clock = new Date('2026-01-01T09:00:00Z');
  await first.svc.tick();
  assert.deepEqual(submitted, ['schedule:hourly:2026-01-01T09:00:00.000Z', 'schedule:never-ran:2026-01-01T08:30:00.000Z']);

  clock = new Date('2026-01-01T09:15:00Z');
  await first.api('POST', '/pause');
  clock = new Date('2026-01-01T12:15:00Z');
  await first.svc.tick();
  assert.equal(submitted.length, 2);

  await first.api('POST', '/resume');
  await first.stop();

  const second = h.start({ dbPath, now: () => clock, fetch: fakeFetch });
  await second.svc.tick();
  assert.equal(submitted.length, 2);

  clock = new Date('2026-01-01T12:30:00Z');
  await second.svc.tick();
  clock = new Date('2026-01-01T13:00:00Z');
  await second.svc.tick();
  assert.deepEqual(submitted.slice(2), ['schedule:never-ran:2026-01-01T12:30:00.000Z', 'schedule:hourly:2026-01-01T13:00:00.000Z']);

  const res = await second.svc.dispatchEvent('src', ev('demo.ping', {}, { id: 'e-after', at: +clock }));
  assert.deepEqual([res.fired, submitted.length], [1, 5]);
});

test('POST /pause validates body and /state, /pause, /resume enforce HTTP methods', async () => {
  const { api } = h.start();
  for (const [method, path, allow] of [['POST', '/state', 'GET'], ['GET', '/pause', 'POST'], ['GET', '/resume', 'POST']] as const) {
    const r = await api(method, path, method === 'POST' ? {} : undefined);
    assert.deepEqual([r.status, r.allow], [405, allow]);
  }
  for (const bad of [{ reason: 123 }, ['nope']]) {
    const r = await api('POST', '/pause', bad);
    assert.deepEqual([r.status, r.type], [400, 'application/problem+json']);
  }
  const noopResume = await api<PauseStateJson>('POST', '/resume');
  assert.equal(noopResume.status, 200);
  assert.deepEqual(noopResume.json, { paused: false, pausedAt: null, reason: null });
});

test('one-shot times skipped during pause do not fire on resume, while future times still fire', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: string[] = [];
  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async (_url: string, init?: RequestInit) => {
      submitted.push((JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { requestId: string }).requestId);
      return jsonRes({}, 202);
    }) as typeof fetch,
  });

  await api('PUT', '/oneshot', { agent: 'quack', times: ['2026-01-01T09:00:00Z', '2026-01-01T14:00:00Z'], sessionKey: 's:once', input: 'go' });
  await api('POST', '/pause');
  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();
  assert.deepEqual(submitted, []);

  clock = new Date('2026-01-01T10:00:00Z');
  await api('POST', '/resume');
  await svc.tick();
  assert.deepEqual(submitted, []);

  clock = new Date('2026-01-01T14:00:00Z');
  await svc.tick();
  assert.deepEqual(submitted, ['schedule:oneshot:2026-01-01T14:00:00.000Z']);
});

test('resume drain enforces maxRounds across queued events and caps excess deliveries', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: string[] = [];
  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async (_url: string, init?: RequestInit) => {
      submitted.push((JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { requestId: string }).requestId);
      return jsonRes({}, 202);
    }) as typeof fetch,
  });

  await api('PUT', '/capped', { agent: 'quack', on: { event: 'demo.round', when: { maxRounds: 2 } }, sessionKey: 's:r', input: 'go' });
  await api('POST', '/pause');

  for (const [i, id] of ['r1', 'r2', 'r3'].entries()) {
    clock = new Date(`2026-01-01T08:0${i + 1}:00Z`);
    const res = await svc.dispatchEvent('src', ev('demo.round', {}, { seq: i + 1, id, at: +clock }));
    assert.equal(res.queued, 1);
  }

  clock = new Date('2026-01-01T09:00:00Z');
  await api('POST', '/resume');
  await svc.whenIdle();

  assert.deepEqual(submitted, ['trigger:capped:r1', 'trigger:capped:r2']);
  const { json: fired } = await api<RunsJson>('GET', '/runs?status=fired');
  assert.deepEqual(fired.runs.map((r) => r.occurrence).sort(), ['r1', 'r2']);
  const { json: capped } = await api<RunsJson>('GET', '/runs?status=capped');
  assert.deepEqual(capped.runs.map((r) => [r.occurrence, r.detail]), [['r3', 'maxRounds (2) reached']]);
  const { json: rounds } = await api<{ rounds: Array<{ triggerId: string; count: number }> }>('GET', '/rounds');
  assert.deepEqual(rounds.rounds.map((r) => `${r.triggerId}:${r.count}`), ['capped:2']);
});

test('sessionExists gate is deferred while paused, fires if session exists on resume, drops on 404, and retries on 5xx', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const getCalls: string[] = [];
  const submitted: string[] = [];
  const existing = new Set<string>();
  let fail500Key: string | null = 's:retry';

  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        const key = decodeURIComponent(url.split('/sessions/')[1] ?? '');
        getCalls.push(key);
        if (key === fail500Key) return jsonRes({ detail: 'boom' }, 503);
        return jsonRes({}, existing.has(key) ? 200 : 404);
      }
      submitted.push((JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { requestId: string }).requestId);
      return jsonRes({}, 202);
    }) as typeof fetch,
  });

  await api('PUT', '/sync', { agent: 'quack', on: { event: 'demo.sync', when: { sessionExists: true } }, sessionKey: 's:{{data.key}}', input: 'sync' });
  await api('POST', '/pause');

  for (const [i, key] of ['ready', 'missing', 'retry'].entries()) {
    clock = new Date(`2026-01-01T08:0${i + 1}:00Z`);
    const res = await svc.dispatchEvent('src', ev('demo.sync', { key }, { seq: i + 1, id: `e-${key}`, at: +clock }));
    assert.equal(res.queued, 1);
  }
  assert.deepEqual(getCalls, []);

  existing.add('s:ready');
  clock = new Date('2026-01-01T09:00:00Z');
  await api('POST', '/resume');
  await svc.whenIdle();

  assert.deepEqual(submitted, ['trigger:sync:e-ready']);
  const { json: dropped } = await api<RunsJson>('GET', '/runs?status=dropped');
  assert.deepEqual(dropped.runs.map((r) => [r.occurrence, r.detail]), [['e-missing', 'session does not exist']]);
  const { json: stillQueued } = await api<RunsJson>('GET', '/runs?status=queued');
  assert.deepEqual(stillQueued.runs.map((r) => r.occurrence), ['e-retry']);

  fail500Key = null;
  existing.add('s:retry');
  await svc.tick();
  assert.deepEqual(submitted, ['trigger:sync:e-ready', 'trigger:sync:e-retry']);
});

test('overlapping resume drain and tick deduplicate delivery via the in-flight map', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  let fetchCalls = 0;
  let releaseFetch!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const fetchStarted = Promise.withResolvers<void>();

  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async () => {
      fetchCalls++;
      fetchStarted.resolve();
      await gate;
      return jsonRes({}, 202);
    }) as typeof fetch,
  });

  await api('PUT', '/once', { agent: 'quack', on: { event: 'demo.once' }, sessionKey: 's:once', input: 'once' });
  await api('POST', '/pause');
  await svc.dispatchEvent('src', ev('demo.once', {}, { id: 'e-once', at: +clock }));
  assert.equal(fetchCalls, 0);

  clock = new Date('2026-01-01T09:00:00Z');
  await api('POST', '/resume');
  await fetchStarted.promise;
  assert.equal(fetchCalls, 1);

  const tickPromise = svc.tick();
  releaseFetch();
  await tickPromise;
  await svc.whenIdle();
  assert.equal(fetchCalls, 1);
  const { json: fired } = await api<RunsJson>('GET', '/runs?status=fired');
  assert.deepEqual(fired.runs.map((r) => r.occurrence), ['e-once']);
});
