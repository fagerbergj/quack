import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { jsonRes } from '@quack/sdk/testing';
import { manifest } from '../src/index.ts';
import { createAutomationsHarness } from './helpers.ts';

type RunNowJson = {
  ok: boolean;
  automationId: string;
  occurrence: string;
  outcome: string;
  detail: string;
  durationMs: number;
  sessionKey?: string;
  data?: Record<string, unknown>;
};

const h = createAutomationsHarness();
afterEach(() => h.cleanup());

test('POST /:id/run executes an agent schedule manually without advancing the cron cursor and preserves ISO lastRun', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const { svc, api } = h.start({
    now: () => clock,
    fetch: (async (url: string, init?: RequestInit) => {
      sent.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown> });
      return jsonRes({}, 202);
    }) as typeof fetch,
  });

  await api('PUT', '/daily', { agent: 'quack', cron: '0 9 * * *', sessionKey: 'briefing:daily', title: 'Daily Briefing', input: 'Morning brief' });

  // Manual run at 08:30 records manual:... occurrence and uses whenBusy: followUp.
  clock = new Date('2026-01-01T08:30:00Z');
  const res = await api<RunNowJson>('POST', '/daily/run', {});
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, {
    ok: true,
    automationId: 'daily',
    occurrence: 'manual:2026-01-01T08:30:00.000Z',
    outcome: 'fired',
    sessionKey: 'briefing:daily',
    detail: 'manual run',
    durationMs: 0,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.body.requestId, 'manual:daily:2026-01-01T08:30:00.000Z');
  assert.equal(sent[0]!.body.whenBusy, 'followUp');

  // View reports ISO lastRun (not 'manual:...') and nextRun still points to 09:00.
  const view = await api<{ lastRun: string | null; nextRun: string | null }>('GET', '/daily');
  assert.deepEqual([view.json.lastRun, view.json.nextRun], ['2026-01-01T08:30:00.000Z', '2026-01-01T09:00:00.000Z']);

  // Second manual run in the exact same millisecond gets a unique occurrence.
  const res2 = await api<RunNowJson>('POST', '/daily/run');
  assert.equal(res2.status, 200);
  assert.notEqual(res2.json.occurrence, res.json.occurrence);
  assert.ok(res2.json.occurrence.startsWith('manual:2026-01-01T08:30:00.000Z:'));

  // Scheduled tick at 09:00 still fires normally because manual runs do not advance lastOccurrence.
  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();
  assert.equal(sent.length, 3);
  assert.equal(sent[2]!.body.requestId, 'schedule:daily:2026-01-01T09:00:00.000Z');
});

test('POST /:id/run invokes action schedules with merged override params and works while paused or individually disabled', async () => {
  let clock = new Date('2026-01-01T08:00:00Z');
  const invoked: Array<{ action: string; params: Record<string, unknown>; trust: string }> = [];
  const { api } = h.start({
    now: () => clock,
    invokeAction: async (action, params, ctx) => {
      invoked.push({ action, params, trust: ctx.trust });
      if (params.failNow) return { ok: false, status: 502, detail: 'upstream down' };
      const target = typeof params.repo === 'string' ? params.repo : 'all';
      return { ok: true, status: 200, detail: `dry run: would dispatch 1 repo(s) (${target})`, data: { dryRun: Boolean(params.dryRun), dispatched: [typeof params.repo === 'string' ? params.repo : 'acme/app'] } };
    },
  });

  const id = 'sdlc/weekly-test-audit';
  await api('PUT', `/${encodeURIComponent(id)}`, {
    action: 'github.fanout_repos',
    enabled: false,
    trust: 'public',
    cron: '0 8 * * 0',
    params: { skill: 'test-audit', sessionPrefix: 'test-audit', maxActiveDays: 30 },
  });
  await api('POST', '/pause', { reason: 'maintenance' });

  // Works even when globally paused AND individually disabled.
  clock = new Date('2026-01-01T08:15:00Z');
  const res = await api<RunNowJson>('POST', `/${encodeURIComponent(id)}/run`, {
    params: { repo: 'acme/app', dryRun: true },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.outcome, 'fired');
  assert.equal(res.json.detail, 'dry run: would dispatch 1 repo(s) (acme/app)');
  assert.deepEqual(res.json.data, { dryRun: true, dispatched: ['acme/app'] });
  assert.deepEqual(invoked[0], {
    action: 'github.fanout_repos',
    params: { skill: 'test-audit', sessionPrefix: 'test-audit', maxActiveDays: 30, repo: 'acme/app', dryRun: true },
    trust: 'public',
  });

  // Action failure records a failed run and returns the action's status and detail.
  clock = new Date('2026-01-01T08:16:00Z');
  const failed = await api<RunNowJson>('POST', `/${encodeURIComponent(id)}/run`, { params: { failNow: true } });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.outcome, 'failed');
  assert.equal(failed.json.detail, 'upstream down');

  const runs = await api<{ runs: Array<{ status: string; detail?: string }> }>('GET', `/runs?automationId=${encodeURIComponent(id)}`);
  assert.deepEqual(runs.json.runs.map((r) => [r.status, r.detail]), [
    ['failed', 'upstream down'],
    ['fired', 'dry run: would dispatch 1 repo(s) (acme/app)'],
  ]);
});

test('POST /:id/run validates missing ids, event triggers, non-action params, non-scalar params, and HTTP method', async () => {
  const { api } = h.start();
  await api('PUT', '/ev', { agent: 'quack', on: { event: 'github.pr.labeled' }, sessionKey: 's:1', input: 'go' });
  await api('PUT', '/daily', { agent: 'quack', cron: '0 9 * * *', sessionKey: 's:2', input: 'go' });
  await api('PUT', '/act', { action: 'github.fanout_repos', cron: '0 9 * * *', params: { skill: 'a', sessionPrefix: 'a' } });

  assert.equal((await api('POST', '/missing/run')).status, 404);
  assert.equal((await api('POST', '/ev/run')).status, 400);
  assert.equal((await api('POST', '/daily/run', { params: { repo: 'acme/a' } })).status, 400);
  assert.equal((await api('POST', '/act/run', { params: 'not-an-object' })).status, 400);
  assert.equal((await api('POST', '/act/run', { params: { nested: { a: 1 } } })).status, 400);
  assert.equal((await api('POST', '/act/run', { params: { list: ['a'] } })).status, 400);

  const wrongMethod = await api('GET', '/daily/run');
  assert.deepEqual([wrongMethod.status, wrongMethod.allow], [405, 'POST']);

  // Verify manifest.pages allows encoded ids on POST /:id/run while blocking /mcp/run and /events/run.
  const allows = (method: string, path: string) =>
    Boolean(manifest.pages?.some((r) => r.method === method && (typeof r.path === 'string' ? r.path === path : r.path.test(path))));
  assert.equal(allows('POST', '/sdlc%2Fweekly-test-audit/run'), true);
  assert.equal(allows('POST', '/mcp-job/run'), true);
  assert.equal(allows('POST', '/mcp/run'), false);
  assert.equal(allows('POST', '/events/run'), false);
});

test('concurrent same-millisecond POST /:id/run calls reserve distinct occurrences and record every run', async () => {
  const clock = new Date('2026-01-01T08:30:00Z');
  const sessionGates: Array<() => void> = [];
  const actionGates: Array<() => void> = [];
  const requestIds: string[] = [];
  const { api } = h.start({
    now: () => clock,
    fetch: (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { requestId?: string };
      if (body.requestId) requestIds.push(body.requestId);
      await new Promise<void>((r) => sessionGates.push(r));
      return jsonRes({}, 202);
    }) as typeof fetch,
    invokeAction: async () => {
      await new Promise<void>((r) => actionGates.push(r));
      return { ok: true, status: 200, detail: 'ok' };
    },
  });

  await api('PUT', '/daily', { agent: 'quack', cron: '0 9 * * *', sessionKey: 'briefing:daily', input: 'Go' });
  await api('PUT', '/act', { action: 'github.fanout_repos', cron: '0 9 * * *', params: { skill: 'a', sessionPrefix: 'a' } });

  const s1 = api<RunNowJson>('POST', '/daily/run');
  const s2 = api<RunNowJson>('POST', '/daily/run');
  while (sessionGates.length < 2) await new Promise((r) => setImmediate(r));
  for (const release of sessionGates) release();
  const [sr1, sr2] = await Promise.all([s1, s2]);
  assert.deepEqual([sr1.status, sr2.status], [200, 200]);
  assert.notEqual(sr1.json.occurrence, sr2.json.occurrence);
  assert.equal(new Set(requestIds).size, 2);
  const sessionRuns = await api<{ runs: Array<{ occurrence: string }> }>('GET', '/runs?automationId=daily');
  assert.equal(sessionRuns.json.runs.length, 2);

  const a1 = api<RunNowJson>('POST', '/act/run');
  const a2 = api<RunNowJson>('POST', '/act/run');
  while (actionGates.length < 2) await new Promise((r) => setImmediate(r));
  for (const release of actionGates) release();
  const [ar1, ar2] = await Promise.all([a1, a2]);
  assert.deepEqual([ar1.status, ar2.status], [200, 200]);
  assert.notEqual(ar1.json.occurrence, ar2.json.occurrence);
  const actionRuns = await api<{ runs: Array<{ occurrence: string }> }>('GET', '/runs?automationId=act');
  assert.equal(actionRuns.json.runs.length, 2);
});
