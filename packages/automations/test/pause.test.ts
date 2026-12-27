import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { jsonRes } from '@quack/sdk/testing';
import { createAutomationsHarness, ev } from './helpers.ts';

type PauseStateJson = { paused: boolean; pausedAt: string | null; reason: string | null };
type ListJson = PauseStateJson & { automations: Array<{ id: string; enabled?: boolean; lastRun: string | null; nextRun: string | null }> };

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

test('while paused, cron ticks and event triggers (sessions and actions) are suppressed while CRUD still works', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: string[] = [];
  const actions: string[] = [];
  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async (url: string) => (submitted.push(url), jsonRes({}, 202))) as typeof fetch,
    invokeAction: async (action) => (actions.push(action), { ok: true }),
  });

  await api('PUT', '/hourly', { agent: 'quack', cron: '0 * * * *', sessionKey: 's:hourly', input: 'ping' });
  await api('PUT', '/ev-session', { agent: 'quack', on: { event: 'github.pr.labeled' }, sessionKey: 's:pr', input: 'review' });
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
  assert.deepEqual([ev1.fired, ev1.queued, ev2.fired, ev2.queued], [0, 0, 0, 0]);
  assert.deepEqual([submitted, actions], [[], []]);

  // Editing/toggling individual automations still works while globally paused.
  const patched = await api<{ enabled?: boolean }>('PATCH', '/hourly', { enabled: false });
  assert.deepEqual([patched.status, patched.json.enabled], [200, false]);
  const reenabled = await api<{ enabled?: boolean }>('PATCH', '/hourly', { enabled: true });
  assert.deepEqual([reenabled.status, reenabled.json.enabled], [200, true]);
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
