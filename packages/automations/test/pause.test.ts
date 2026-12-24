import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { serveApp } from '@quack/sdk';
import { createAutomationsService } from '../src/index.ts';

type PauseStateJson = { paused: boolean; pausedAt: string | null; reason: string | null };
type ListJson = PauseStateJson & { automations: Array<{ id: string; enabled?: boolean; lastRun: string | null; nextRun: string | null }> };

const open: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.stop();
});

async function start(opts: {
  dbPath?: string;
  now?: () => Date;
  fetch?: typeof fetch;
  invokeAction?: (action: string, params: Record<string, unknown>, ctx?: unknown) => Promise<{ ok: boolean; status?: number; detail?: string }>;
} = {}) {
  const svc = createAutomationsService({
    distributorUrl: 'http://d',
    dbPath: opts.dbPath ?? ':memory:',
    now: opts.now ?? (() => new Date('2026-01-01T08:00:00Z')),
    fetch: opts.fetch ?? (async () => new Response('{}', { status: 202 })),
    invokeAction: opts.invokeAction as never,
  });
  const server = serveApp(svc).listen(0);
  open.push({
    stop: async () => {
      server.close();
      await svc.stop();
    },
  });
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

test('GET /state and GET / expose pause state, and POST /pause persists across service restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-pause-'));
  const dbPath = join(dir, 'automations.db');
  let clock = new Date('2026-01-01T08:00:00Z');

  const first = await start({ dbPath, now: () => clock });
  const initial = await first.api<PauseStateJson>('GET', '/state');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.json, { paused: false, pausedAt: null, reason: null });

  const listedBefore = await first.api<ListJson>('GET', '/');
  assert.equal(listedBefore.status, 200);
  assert.equal(listedBefore.json.paused, false);
  assert.equal(listedBefore.json.pausedAt, null);

  clock = new Date('2026-01-01T09:15:00Z');
  const paused = await first.api<PauseStateJson>('POST', '/pause', { reason: 'maintenance window' });
  assert.equal(paused.status, 200);
  assert.deepEqual(paused.json, { paused: true, pausedAt: '2026-01-01T09:15:00.000Z', reason: 'maintenance window' });

  // Stop first service and start a fresh instance on the same SQLite DB.
  await open.pop()!.stop();

  clock = new Date('2026-01-01T10:00:00Z');
  const second = await start({ dbPath, now: () => clock });
  const afterRestart = await second.api<PauseStateJson>('GET', '/state');
  assert.deepEqual(afterRestart.json, { paused: true, pausedAt: '2026-01-01T09:15:00.000Z', reason: 'maintenance window' });

  const listedAfter = await second.api<ListJson>('GET', '/');
  assert.equal(listedAfter.json.paused, true);
  assert.equal(listedAfter.json.pausedAt, '2026-01-01T09:15:00.000Z');
  assert.equal(listedAfter.json.reason, 'maintenance window');

  const resumed = await second.api<PauseStateJson>('POST', '/resume');
  assert.equal(resumed.status, 200);
  assert.deepEqual(resumed.json, { paused: false, pausedAt: null, reason: null });

  await open.pop()!.stop();
  const third = await start({ dbPath, now: () => clock });
  assert.deepEqual((await third.api<PauseStateJson>('GET', '/state')).json, { paused: false, pausedAt: null, reason: null });
});

test('while paused, cron ticks and event triggers (sessions and actions) are suppressed while CRUD still works', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: string[] = [];
  const actions: string[] = [];
  const fakeFetch = (async (url: string) => {
    submitted.push(url);
    return new Response('{}', { status: 202 });
  }) as typeof fetch;

  const { svc, api } = await start({
    now: () => clock,
    fetch: fakeFetch,
    invokeAction: async (action) => {
      actions.push(action);
      return { ok: true };
    },
  });

  await api('PUT', '/hourly', { agent: 'quack', cron: '0 * * * *', sessionKey: 's:hourly', input: 'ping' });
  await api('PUT', '/ev-session', { agent: 'quack', on: { event: 'github.pr.labeled' }, sessionKey: 's:pr', input: 'review' });
  await api('PUT', '/ev-action', { action: 'github.merge_pull_request', on: { event: 'github.pr.approved' }, params: { pr: '{{data.pr}}' } });

  // Pause without a body to confirm empty POST /pause works cleanly.
  const paused = await api<PauseStateJson>('POST', '/pause');
  assert.equal(paused.status, 200);
  assert.deepEqual(paused.json, { paused: true, pausedAt: '2026-01-01T08:00:00.000Z', reason: null });

  // Advance across 3 hourly cron ticks and dispatch both event triggers.
  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();
  clock = new Date('2026-01-01T10:00:00Z');
  await svc.tick();
  clock = new Date('2026-01-01T11:00:00Z');
  await svc.tick();

  const ev1 = await svc.dispatchEvent('src', { seq: 1, id: 'e1', at: +clock, type: 'github.pr.labeled', data: {} });
  const ev2 = await svc.dispatchEvent('src', { seq: 2, id: 'e2', at: +clock, type: 'github.pr.approved', data: { pr: 42 } });
  assert.deepEqual([ev1.fired, ev1.queued, ev2.fired, ev2.queued], [0, 0, 0, 0]);
  assert.deepEqual(submitted, []);
  assert.deepEqual(actions, []);

  // Editing/toggling individual automations still works while globally paused.
  const patched = await api<{ enabled?: boolean }>('PATCH', '/hourly', { enabled: false });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.enabled, false);
  const reenabled = await api<{ enabled?: boolean }>('PATCH', '/hourly', { enabled: true });
  assert.equal(reenabled.status, 200);
  assert.equal(reenabled.json.enabled, true);
});

test('resuming advances cron cursors without firing missed historical runs, then fires on next occurrence and event', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-resume-'));
  const dbPath = join(dir, 'automations.db');
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: Array<{ url: string; requestId: string }> = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { requestId: string };
    submitted.push({ url, requestId: body.requestId });
    return new Response('{}', { status: 202 });
  }) as typeof fetch;

  const first = await start({ dbPath, now: () => clock, fetch: fakeFetch });
  await first.api('PUT', '/hourly', { agent: 'quack', cron: '0 * * * *', sessionKey: 's:hourly', input: 'ping' });
  await first.api('PUT', '/never-ran', { agent: 'quack', cron: '30 * * * *', sessionKey: 's:half', input: 'half' });
  await first.api('PUT', '/ev', { agent: 'quack', on: { event: 'demo.ping' }, sessionKey: 's:ev', input: 'pong' });

  // Fire hourly once at 09:00 before pausing at 09:15.
  clock = new Date('2026-01-01T09:00:00Z');
  await first.svc.tick();
  assert.deepEqual(submitted.map((c) => c.requestId), ['schedule:hourly:2026-01-01T09:00:00.000Z', 'schedule:never-ran:2026-01-01T08:30:00.000Z']);

  clock = new Date('2026-01-01T09:15:00Z');
  await first.api('POST', '/pause');

  // Several occurrences pass while paused (09:30, 10:00, 10:30, 11:00, 11:30, 12:00).
  clock = new Date('2026-01-01T12:15:00Z');
  await first.svc.tick();
  assert.equal(submitted.length, 2);

  // Resume at 12:15 and restart to confirm resumedAt cursor survives restart too.
  await first.api('POST', '/resume');
  await open.pop()!.stop();

  const second = await start({ dbPath, now: () => clock, fetch: fakeFetch });
  // Immediate tick at 12:15 MUST NOT fire 12:00 or 11:30!
  await second.svc.tick();
  assert.equal(submitted.length, 2);

  // Next scheduled occurrence at 12:30 fires normally.
  clock = new Date('2026-01-01T12:30:00Z');
  await second.svc.tick();
  assert.equal(submitted.length, 3);
  assert.equal(submitted[2]!.requestId, 'schedule:never-ran:2026-01-01T12:30:00.000Z');

  // Next hourly occurrence at 13:00 fires normally.
  clock = new Date('2026-01-01T13:00:00Z');
  await second.svc.tick();
  assert.equal(submitted.length, 4);
  assert.equal(submitted[3]!.requestId, 'schedule:hourly:2026-01-01T13:00:00.000Z');

  // Event triggers resume firing normally after resume.
  const ev = await second.svc.dispatchEvent('src', { seq: 1, id: 'e-after', at: +clock, type: 'demo.ping', data: {} });
  assert.equal(ev.fired, 1);
  assert.equal(submitted.length, 5);
});

test('POST /pause validates body and /state, /pause, /resume enforce HTTP methods', async () => {
  const { api } = await start();
  const badState = await api('POST', '/state', {});
  assert.deepEqual([badState.status, badState.allow], [405, 'GET']);
  const badPause = await api('GET', '/pause');
  assert.deepEqual([badPause.status, badPause.allow], [405, 'POST']);
  const badResume = await api('GET', '/resume');
  assert.deepEqual([badResume.status, badResume.allow], [405, 'POST']);

  const badReason = await api('POST', '/pause', { reason: 123 });
  assert.deepEqual([badReason.status, badReason.type], [400, 'application/problem+json']);
  const badArray = await api('POST', '/pause', ['nope']);
  assert.deepEqual([badArray.status, badArray.type], [400, 'application/problem+json']);

  // Calling POST /resume when already unpaused is a safe no-op.
  const noopResume = await api<PauseStateJson>('POST', '/resume');
  assert.equal(noopResume.status, 200);
  assert.deepEqual(noopResume.json, { paused: false, pausedAt: null, reason: null });
});

test('one-shot times skipped during pause do not fire on resume, while future times still fire', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const submitted: string[] = [];
  const fakeFetch = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { requestId: string };
    submitted.push(body.requestId);
    return new Response('{}', { status: 202 });
  }) as typeof fetch;

  const { svc, api } = await start({ now: () => clock, fetch: fakeFetch });
  await api('PUT', '/oneshot', {
    agent: 'quack',
    times: ['2026-01-01T09:00:00Z', '2026-01-01T14:00:00Z'],
    sessionKey: 's:once',
    input: 'go',
  });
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
