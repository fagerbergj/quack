import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { serveApp } from '@quack/sdk';
import { createSchedulesService } from '../src/index.ts';
import { validate } from '../src/schedule.ts';

type Call = { url: string; body: { input: string; requestId: string } };
type ScheduleView = { id: string; lastRun: string | null; nextRun: string | null; missedRuns: string[]; source?: unknown; input?: string; workflow?: string };
type ApiJson = { schedules: ScheduleView[]; nextPageToken?: string; status?: number; detail?: string; input?: string; workflow?: string; result?: { content: Array<{ text: string }> } };

let clock = new Date('2026-01-01T00:00:00Z');
let calls: Call[] = [];
let ok = true;
let failClockOnce = false;
let onFetch: (() => void) | undefined;
const open: Array<{ stop(): void }> = [];
afterEach(() => {
  open.splice(0).forEach((s) => s.stop());
  calls = [];
  ok = true;
  onFetch = undefined;
  failClockOnce = false;
});

const fakeFetch = (async (url: string, init: { body: string }) => {
  calls.push({ url, body: JSON.parse(init.body) });
  onFetch?.();
  return { ok };
}) as unknown as typeof fetch;

async function start(dbPath: string, tickMs?: number) {
  const svc = createSchedulesService({ distributorUrl: 'http://d', dbPath, now: () => {
      if (failClockOnce) {
        failClockOnce = false;
        throw new Error('database is busy');
      }
      return clock;
    }, fetch: fakeFetch, tickMs });
  const server = serveApp(svc).listen(0);
  open.push({ stop: () => { server.close(); void svc.stop(); } });
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = (method: string, path: string, body?: unknown) =>
    fetch(base + path, { method, body: body ? JSON.stringify(body) : undefined }).then(async (r) => {
      const text = await r.text();
      return { status: r.status, type: r.headers.get('content-type'), allow: r.headers.get('allow'), text, json: (text ? JSON.parse(text) : undefined) as ApiJson };
    });
  return { svc, api, base };
}

// The path carries the id and the body does not.
const put = (api: Awaited<ReturnType<typeof start>>['api'], { id, ...def }: { id: string } & Record<string, unknown>) => api('PUT', `/${encodeURIComponent(id)}`, def);
const daily = { id: 'daily', agent: 'a', cron: '0 9 * * *', sessionKey: 'daily', input: 'go' };
const dbFile = async () => join(await mkdtemp(join(tmpdir(), 'sched-')), 's.db');

test('fires at the occurrence with a deterministic request id, once', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-01-01T08:00:00Z');
  assert.equal((await put(api, daily)).status, 201);
  await svc.tick();
  assert.equal(calls.length, 0);
  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();
  await svc.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://d/sessions/daily/invocations?agent=a');
  assert.deepEqual(calls[0].body, { input: 'go', requestId: 'schedule:daily:2026-01-01T09:00:00.000Z' });
  const [listed] = (await api('GET', '/')).json.schedules;
  assert.equal(listed.lastRun, '2026-01-01T09:00:00.000Z');
  assert.equal(listed.nextRun, '2026-01-02T09:00:00.000Z');
});

test('a failed submission is retried, not recorded', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-01-01T08:00:00Z');
  await put(api, daily);
  clock = new Date('2026-01-01T09:00:00Z');
  ok = false;
  await svc.tick();
  ok = true;
  await svc.tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.requestId, calls[1].body.requestId);
  assert.equal((await api('GET', '/')).json.schedules[0].lastRun, '2026-01-01T09:00:00.000Z');
});

test('after downtime only the newest useful miss fires and the rest are recorded missed', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-01-01T08:00:00Z');
  await put(api, daily);
  clock = new Date('2026-01-04T10:00:00Z');
  await svc.tick();
  assert.deepEqual(calls.map((c) => c.body.requestId), ['schedule:daily:2026-01-04T09:00:00.000Z']);
  const [listed] = (await api('GET', '/')).json.schedules;
  assert.deepEqual(listed.missedRuns, ['2026-01-01T09:00:00.000Z', '2026-01-02T09:00:00.000Z', '2026-01-03T09:00:00.000Z']);
});

test('a newest miss past its window is recorded missed, not fired', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-01-01T08:00:00Z');
  await put(api, { ...daily, deadline: '2026-01-02T10:00:00Z' });
  clock = new Date('2026-01-02T12:00:00Z');
  await svc.tick();
  assert.equal(calls.length, 0);
  assert.deepEqual((await api('GET', '/')).json.schedules[0].missedRuns, ['2026-01-01T09:00:00.000Z', '2026-01-02T09:00:00.000Z']);
});

test('the default window is the next occurrence, and explicit times honor a deadline', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-01-01T00:00:00Z');
  await put(api, { id: 'once', agent: 'a', times: ['2026-01-01T01:00:00Z'], sessionKey: 'once', input: 'x', deadline: '2026-01-01T01:30:00Z' });
  await put(api, { id: 'two', agent: 'a', times: ['2026-01-01T01:00:00Z', '2026-01-01T02:00:00Z'], sessionKey: 'two', input: 'x' });
  clock = new Date('2026-01-01T02:00:00Z');
  await svc.tick();
  assert.deepEqual(calls.map((c) => c.body.requestId), ['schedule:two:2026-01-01T02:00:00.000Z']);
  const listed = (await api('GET', '/')).json.schedules;
  assert.deepEqual(listed.map((s) => s.id), [], 'both one-shots are spent: once missed, two fired its last time');
  assert.deepEqual(calls.length, 1);
});

test('a spent one-shot is deleted while its runs stay, so registering the same time again never refires it', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-01-01T10:00:00Z');
  const once = { id: 'w', agent: 'a', times: ['2026-01-01T10:00:00Z'], deadline: '2026-01-01T12:00:00Z', sessionKey: 'w', input: 'x' };
  await put(api, once);
  await svc.tick();
  assert.equal(calls.length, 1);
  assert.deepEqual((await api('GET', '/')).json.schedules, []);
  await put(api, { ...once, input: 'y' });
  clock = new Date('2026-01-01T11:00:00Z');
  await svc.tick();
  assert.equal(calls.length, 1);
  assert.deepEqual((await api('GET', '/')).json.schedules, []);
  // A one-shot still ahead, and a cron, are kept.
  await put(api, { ...once, id: 'later', times: ['2026-01-02T10:00:00Z'], deadline: '2026-01-02T12:00:00Z' });
  await put(api, daily);
  await svc.tick();
  assert.deepEqual((await api('GET', '/')).json.schedules.map((s) => s.id), ['daily', 'later']);
});

test('schedules and their history survive a restart', async () => {
  const path = await dbFile();
  const first = await start(path);
  clock = new Date('2026-01-01T08:00:00Z');
  await put(first.api, daily);
  clock = new Date('2026-01-01T09:00:00Z');
  await first.svc.tick();
  // Closes the first server too, which a bare svc.stop() left listening.
  open.pop()!.stop();

  clock = new Date('2026-01-01T09:05:00Z');
  const second = await start(path);
  await second.svc.tick();
  assert.equal(calls.length, 1, 'the recorded occurrence is not fired again');
  assert.equal((await second.api('GET', '/')).json.schedules[0].lastRun, '2026-01-01T09:00:00.000Z');
});

test('a cron in America/New_York keeps its wall-clock time across the DST change', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-03-07T12:00:00Z');
  await put(api, { ...daily, tz: 'America/New_York' });
  clock = new Date('2026-03-08T14:00:00Z');
  await svc.tick();
  clock = new Date('2026-03-09T13:00:00Z');
  await svc.tick();
  // Clocks spring forward on Mar 8: 09:00 EST was 14:00Z, 09:00 EDT is 13:00Z (UTC would drift an hour).
  assert.deepEqual(calls.map((c) => c.body.requestId), ['schedule:daily:2026-03-08T13:00:00.000Z', 'schedule:daily:2026-03-09T13:00:00.000Z']);
  assert.equal((await put(api, { ...daily, id: 'z', tz: 'Mars/Base' })).status, 400);
});

test('an exhausted one-shot whose moment passed long ago is recorded missed, not fired', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-01-01T00:00:00Z');
  await put(api, { id: 'once', agent: 'a', times: ['2026-01-01T01:00:00Z'], sessionKey: 'once', input: 'x' });
  clock = new Date('2026-01-02T01:00:00Z');
  await svc.tick();
  assert.equal(calls.length, 0);
  assert.deepEqual((await api('GET', '/')).json.schedules, [], 'recorded missed, it is spent and deleted');
});

test('a one-shot registered after its time but inside its window fires; a recorded missed one is not retried', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-01-01T10:30:00Z');
  const late = { id: 'late', agent: 'a', times: ['2026-01-01T10:00:00Z'], deadline: '2026-01-01T12:00:00Z', sessionKey: 'late', input: 'x' };
  await put(api, late);
  await svc.tick();
  assert.equal(calls.length, 1);
  await put(api, { id: 'gone', agent: 'a', times: ['2026-01-01T09:00:00Z'], deadline: '2026-01-01T09:30:00Z', sessionKey: 'gone', input: 'x' });
  await svc.tick();
  await put(api, { id: 'gone', agent: 'a', times: ['2026-01-01T09:00:00Z'], deadline: '2026-01-01T11:00:00Z', sessionKey: 'gone', input: 'x' });
  await svc.tick();
  assert.equal(calls.length, 1, 'past its window it was recorded missed, and a wider window later does not revive it');
});

test('a tick that throws is logged and the loop keeps running', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => logged.push(args.map(String).join(' ')));
  const { svc, api } = await start(':memory:', 1);
  clock = new Date('2026-01-01T08:00:00Z');
  await put(api, daily);
  clock = new Date('2026-01-01T09:00:00Z');
  const fired = new Promise<void>((r) => (onFetch = r));
  failClockOnce = true;
  await svc.start?.();
  await fired;
  assert.equal(calls.length, 1);
  assert.ok(logged.some((m) => m.includes('schedules: tick failed') && m.includes('database is busy')), 'the failed tick was logged by the loop');
});

test('a schedule can be deleted: 204 with no body, then 404', async () => {
  const { api } = await start(':memory:');
  await put(api, daily);
  const gone = await api('DELETE', '/daily');
  assert.deepEqual([gone.status, gone.text], [204, '']);
  assert.deepEqual((await api('GET', '/')).json.schedules, []);
  const again = await api('DELETE', '/daily');
  assert.deepEqual([again.status, again.type, again.json.status], [404, 'application/problem+json', 404]);
});

test('PUT creates with 201 then replaces with 200, answering the view without source', async () => {
  const { api } = await start(':memory:');
  clock = new Date('2026-01-01T08:00:00Z');
  const created = await put(api, daily);
  assert.equal(created.status, 201);
  assert.deepEqual(created.json, { ...daily, lastRun: null, nextRun: '2026-01-01T09:00:00.000Z', missedRuns: [] });
  const replaced = await put(api, { ...daily, input: 'again' });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.json.input, 'again');
  assert.equal((await api('GET', '/')).json.schedules[0].source, undefined);
});

test('an id with a slash travels as one percent-encoded segment', async () => {
  const { api } = await start(':memory:');
  const id = 'sleeper/lineup/1/2/lineup';
  assert.equal((await put(api, { ...daily, id })).status, 201);
  assert.equal((await api('GET', '/')).json.schedules[0].id, id);
  assert.equal((await api('DELETE', `/${encodeURIComponent(id)}`)).status, 204);
  assert.equal((await api('DELETE', '/sleeper/lineup')).status, 404, 'unencoded slashes are an unknown path');
});

test('the body is closed: an id or any unknown field is 400, as problem+json', async () => {
  const { id: _id, ...def } = daily;
  const { api } = await start(':memory:');
  for (const extra of [{ id: 'daily' }, { colour: 'red' }]) {
    const res = await api('PUT', '/daily', { ...def, ...extra });
    assert.deepEqual([res.status, res.type], [400, 'application/problem+json']);
    assert.match(res.json.detail ?? '', /unknown field/);
  }
  assert.deepEqual((await api('GET', '/')).json.schedules, []);
});

test('an error is problem+json with type, title, status, detail and error', async () => {
  const { api } = await start(':memory:');
  const res = await api('PUT', '/daily', { agent: 'a' });
  assert.equal(res.type, 'application/problem+json');
  assert.deepEqual(res.json, { type: 'about:blank', title: 'Bad Request', status: 400, detail: 'need id, sessionKey and input', error: 'need id, sessionKey and input' });
});

test('a wrong method is 405 with Allow, an unknown path a 404 problem', async () => {
  const { api } = await start(':memory:');
  const post = await api('POST', '/', daily);
  assert.deepEqual([post.status, post.allow, post.type], [405, 'GET', 'application/problem+json']);
  assert.deepEqual([(await api('GET', '/daily')).status, (await api('GET', '/daily')).allow], [405, 'DELETE, PUT']);
  assert.equal((await api('PUT', '/')).status, 405);
  const unknown = await api('GET', '/a/b');
  assert.deepEqual([unknown.status, unknown.type], [404, 'application/problem+json']);
});

test('the list pages by id: pageSize, nextPageToken only until the last page, and bad inputs are 400', async () => {
  const { api } = await start(':memory:');
  for (const id of ['c', 'a', 'd', 'b', 'e']) await put(api, { ...daily, id });
  const first = (await api('GET', '/?pageSize=2')).json;
  assert.deepEqual(first.schedules.map((s) => s.id), ['a', 'b']);
  const second = (await api('GET', `/?pageSize=2&pageToken=${first.nextPageToken}`)).json;
  assert.deepEqual(second.schedules.map((s) => s.id), ['c', 'd']);
  const last = (await api('GET', `/?pageSize=2&pageToken=${second.nextPageToken}`)).json;
  assert.deepEqual([last.schedules.map((s) => s.id), 'nextPageToken' in last], [['e'], false]);
  const whole = (await api('GET', '/?pageSize=5')).json;
  assert.equal('nextPageToken' in whole, false, 'a page that ends exactly at the end has no token');
  assert.equal((await api('GET', '/')).json.schedules.length, 5, 'the default size is 100');
  const foreign = Buffer.from(JSON.stringify(['sessions', 'a'])).toString('base64url');
  for (const q of ['pageToken=nope', `pageToken=${foreign}`, 'pageSize=0', 'pageSize=1001', 'pageSize=x']) {
    const res = await api('GET', `/?${q}`);
    assert.deepEqual([res.status, res.type], [400, 'application/problem+json'], q);
  }
});

test('a token minted before the sdk cursor still decodes', async () => {
  const { api } = await start(':memory:');
  for (const id of ['nightly', 'oz', 'zed']) await put(api, { ...daily, id });
  // A pageToken's shape is part of the API: a token already issued must still decode after any cursor change.
  const old = 'WyJzY2hlZHVsZXMiLCJuaWdodGx5Il0';
  assert.equal(Buffer.from(old, 'base64url').toString(), '["schedules","nightly"]');
  assert.deepEqual((await api('GET', `/?pageToken=${old}`)).json.schedules.map((s) => s.id), ['oz', 'zed']);
});

test('the API rejects bad definitions and an oversized body', async () => {
  const { api, base } = await start(':memory:');
  assert.equal((await put(api, { ...daily, cron: 'nope' })).status, 400);
  assert.equal((await put(api, { ...daily, times: ['2026-01-01T00:00:00Z'] })).status, 400);
  const big = await fetch(`${base}/daily`, { method: 'PUT', body: 'x'.repeat(2 << 20) });
  assert.deepEqual([big.status, big.headers.get('content-type')], [413, 'application/problem+json']);
});

test('the retention sweep deletes only sessions idle past their agent retention, read from the agent', async () => {
  const sessions = [
    { key: 'old', agent: 'reviewer', state: 'stopped', pendingAsks: 0, lastActivity: '2026-01-01T00:00:00Z' },
    { key: 'recent', agent: 'reviewer', state: 'idle', pendingAsks: 0, lastActivity: '2026-01-20T00:00:00Z' },
    { key: 'keep-forever', agent: 'researcher', state: 'stopped', pendingAsks: 0, lastActivity: '2025-01-01T00:00:00Z' },
    { key: 'home:main', agent: 'reviewer', state: 'stopped', pendingAsks: 0, lastActivity: '2025-01-01T00:00:00Z' },
    { key: 'running', agent: 'reviewer', state: 'running', pendingAsks: 0, lastActivity: '2026-01-01T00:00:00Z' },
  ];
  const deletes: string[] = [];
  const asked: string[] = [];
  const agentsRead: string[] = [];
  const definitions: Record<string, unknown> = { reviewer: { retention: { idleDays: 14 } }, researcher: {} };
  const fetchStub = (async (url: string, init?: { method?: string }) => {
    const agent = /\/agents\/([^/?]+)$/.exec(url);
    if (agent) {
      agentsRead.push(decodeURIComponent(agent[1]!));
      return { ok: true, json: async () => ({ definition: definitions[decodeURIComponent(agent[1]!)] }) };
    }
    if (url.endsWith('/agents')) return { ok: true, json: async () => ({ agents: [] }) };
    if (init?.method !== 'DELETE') {
      // Two rows to a page, running sessions filtered out as the q asks.
      const q = new URL(url).searchParams;
      asked.push(q.get('q') ?? '');
      const rows = sessions.filter((s) => s.state !== 'running');
      const from = Number(q.get('pageToken') ?? 0);
      return { ok: true, json: async () => ({ sessions: rows.slice(from, from + 2), ...(from + 2 < rows.length && { nextPageToken: String(from + 2) }) }) };
    }
    deletes.push(decodeURIComponent(url.split('/sessions/')[1]!));
    return { ok: true, status: 200 };
  }) as unknown as typeof fetch;
  clock = new Date('2026-01-25T00:00:00Z');
  const svc = createSchedulesService({ distributorUrl: 'http://d', dbPath: ':memory:', distributorToken: 'admin', retentionSweep: true, now: () => clock, fetch: fetchStub });
  open.push(svc);
  await svc.tick();
  assert.deepEqual(deletes, ['old']);
  assert.deepEqual(asked, ['-state:running AND pendingAsks:0', '-state:running AND pendingAsks:0'], 'the four sessions took two pages');
  assert.deepEqual(agentsRead.sort(), ['researcher', 'reviewer'], 'each agent read once');
  await svc.tick();
  assert.deepEqual(deletes, ['old'], 'the automatic sweep runs once a day');
});

test('a retention sweep whose distributor fetch fails is retried next tick, then not again for a day', async (t) => {
  t.mock.method(console, 'error', () => {});
  let up = false;
  let listings = 0;
  const fetchStub = (async () => {
    listings++;
    if (!up) throw new TypeError('fetch failed');
    return { ok: true, json: async () => ({ sessions: [] }) };
  }) as unknown as typeof fetch;
  clock = new Date('2026-01-25T00:00:00Z');
  const svc = createSchedulesService({ distributorUrl: 'http://d', dbPath: ':memory:', distributorToken: 'admin', retentionSweep: true, now: () => clock, fetch: fetchStub });
  open.push(svc);
  await svc.tick();
  assert.equal(listings, 1);
  up = true;
  await svc.tick();
  assert.equal(listings, 2, 'the failed sweep is retried on the next tick');
  await svc.tick();
  assert.equal(listings, 2, 'a successful sweep is not repeated within a day');
  clock = new Date('2026-01-26T00:00:00Z');
  await svc.tick();
  assert.equal(listings, 3);
});

test('a registration without an agent is a 400 naming the field', async () => {
  const { api } = await start(':memory:');
  const { agent: _agent, ...noAgent } = daily;
  const res = await put(api, noAgent);
  assert.equal(res.status, 400);
  assert.match(res.json.detail ?? '', /agent/);
  assert.deepEqual((await api('GET', '/')).json.schedules, []);
});

test('config-declared jobs validate cleanly, sync on boot, and leave API schedules untouched', async () => {
  const { settingsProblems } = await import('../src/settings.ts');
  assert.deepEqual(settingsProblems({ jobs: { 'daily-briefing': { agent: 'daily-briefing', cron: '0 7 * * *', tz: 'America/Chicago', sessionKey: 'briefing:daily', input: 'Run briefing' } } }), []);
  assert.ok(settingsProblems({ jobs: { bad: { agent: 'a', cron: 'not a cron', sessionKey: 's', input: 'x' } } }).length > 0);
  assert.ok(settingsProblems({ jobs: { bad: { agent: 'a', cron: '0 7 * * *', sessionKey: 's', input: 'x', extra: 1 } } }).some((p) => p.includes('unknown field')));

  const submissions: Array<{ url: string; body: { input: string } }> = [];
  const fetchStub = (async (url: string, init?: RequestInit) => {
    submissions.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '') });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;
  clock = new Date('2026-12-08T12:00:00Z');
  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    jobs: { 'daily-briefing': { agent: 'daily-briefing', cron: '0 7 * * *', tz: 'America/Chicago', sessionKey: 'briefing:daily', input: 'Morning briefing' } },
    now: () => clock,
    fetch: fetchStub,
  });
  open.push(svc);
  clock = new Date('2026-12-08T13:01:00Z'); // 07:01 America/Chicago (CST = UTC-6)
  await svc.tick();
  assert.equal(submissions.length, 1);
  assert.match(submissions[0]!.url, /briefing%3Adaily.*agent=daily-briefing/);
  assert.equal(submissions[0]!.body.input, 'Morning briefing');
});

test('schedules can target a workflow directly, submitting ?workflow= and rejecting both or neither target', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-01-01T08:00:00Z');
  const created = await put(api, { id: 'wf-lineup', workflow: 'sleeper.lineup', cron: '0 9 * * *', sessionKey: 'sleeper:L1:9:lineup', input: '{"week":9}' });
  assert.equal(created.status, 201);
  assert.equal(created.json.workflow, 'sleeper.lineup');

  const both = await put(api, { id: 'bad-both', agent: 'quack', workflow: 'sleeper.lineup', cron: '0 9 * * *', sessionKey: 'k', input: 'x' });
  assert.equal(both.status, 400);

  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'http://d/sessions/sleeper%3AL1%3A9%3Alineup/invocations?workflow=sleeper.lineup');
});

test('event triggers match events, enforce monotonic trust, respect links/sessionExists/maxRounds, and queue mid-run', async () => {
  const sent: Array<{ url: string; body: { input: string; requestId: string; title?: string } }> = [];
  let busyOnce = false;
  const existingSessions = new Set(['review:acme/app#42']);
  const fetchStub = (async (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === 'GET') {
      const key = decodeURIComponent(url.split('/sessions/')[1] ?? '');
      return { ok: existingSessions.has(key), status: existingSessions.has(key) ? 200 : 404, json: async () => ({}) };
    }
    if (busyOnce) {
      busyOnce = false;
      return { ok: false, status: 409, text: async () => '{"detail":"session is mid-run"}', json: async () => ({ detail: 'mid-run' }) };
    }
    sent.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;

  let onEvent: ((session: string, event: { seq: number; id: string; at: number; type: string; trust?: 'public' | 'private'; data: unknown }) => void) | undefined;
  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: fetchStub,
    subscribe: (cb) => ((onEvent = cb), () => {}),
    jobs: {
      'sdlc/issue-plan': {
        agent: 'quack',
        on: { event: 'github.issue.labeled', match: { label: 'quack:implement' } },
        sessionKey: 'impl:{{fullRepo}}#{{number}}',
        title: 'Implement {{fullRepo}}#{{number}}',
        input: 'Generate implementation.plan for {{fullRepo}}#{{number}}',
      },
      'sdlc/review-to-fix': {
        agent: 'quack',
        trust: 'public',
        on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' }, when: { maxRounds: 2, roundKey: 'pr:{{fullRepo}}#{{number}}' } },
        sessionKey: '{{linkedSession}}',
        input: 'Address review on {{fullRepo}}#{{number}}',
      },
      'sdlc/push-rereview': {
        agent: 'quack',
        on: { event: 'github.pr.synchronize', when: { sessionExists: true } },
        sessionKey: 'review:{{fullRepo}}#{{number}}',
        input: 'Re-review {{fullRepo}}#{{number}} at {{headSha}}',
      },
    },
  });
  open.push(svc);
  const srv = serveApp(svc).listen(0);
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: r.status === 204 ? null : await r.json() };
  };
  try {
    // 1. Public issue label event triggers public-trust session with interpolated template.
    const r1 = await svc.dispatchEvent('', { seq: 0, id: 'ev-1', at: 1, type: 'github.issue.labeled', trust: 'public', data: { fullRepo: 'acme/app', number: 10, label: 'quack:implement' } });
    assert.deepEqual(r1, { matched: 1, fired: 1, queued: 0, capped: 0, dropped: 0 });
    assert.match(sent[0]!.url, /impl%3Aacme%2Fapp%2310\/invocations\?agent=quack&trust=public/);
    assert.equal(sent[0]!.body.input, 'Generate implementation.plan for acme/app#10');
    // Duplicate event id is ignored.
    const dup = await svc.dispatchEvent('', { seq: 0, id: 'ev-1', at: 2, type: 'github.issue.labeled', trust: 'public', data: { fullRepo: 'acme/app', number: 10, label: 'quack:implement' } });
    assert.equal(dup.fired, 0);

    // 2. Link PR #42 to issue #10 session, fire review_submitted up to maxRounds=2, 3rd is capped; trigger trust='public' clamps private event.
    assert.equal((await call('PUT', `/links/${encodeURIComponent('pr:acme/app#42')}`, { sessionKey: 'impl:acme/app#10' })).status, 200);
    await svc.dispatchEvent('', { seq: 0, id: 'rev-1', at: 3, type: 'github.pr.review_submitted', trust: 'private', data: { fullRepo: 'acme/app', number: 42, state: 'changes_requested' } });
    assert.match(sent[1]!.url, /impl%3Aacme%2Fapp%2310\/invocations\?agent=quack&trust=public/, 'trigger trust=public clamps private event');
    // 2nd review hits busy 409 -> queued, then drained when run.ended fires!
    busyOnce = true;
    const queued = await svc.dispatchEvent('', { seq: 0, id: 'rev-2', at: 4, type: 'github.pr.review_submitted', trust: 'private', data: { fullRepo: 'acme/app', number: 42, state: 'changes_requested' } });
    assert.equal(queued.queued, 1);
    assert.equal(sent.length, 2);
    await svc.dispatchEvent('impl:acme/app#10', { seq: 1, id: 'end-1', at: 5, type: 'run.ended', data: { run: 1, outcome: 'succeeded', failedSteps: [] } });
    assert.equal(sent.length, 3, 'queued trigger drained on run.ended');
    // 3rd review hits maxRounds=2 cap!
    const capped = await svc.dispatchEvent('', { seq: 0, id: 'rev-3', at: 6, type: 'github.pr.review_submitted', trust: 'private', data: { fullRepo: 'acme/app', number: 42, state: 'changes_requested' } });
    assert.equal(capped.capped, 1);
    assert.equal(sent.length, 3);
    // Resetting round counter lets a new round fire.
    assert.equal((await call('DELETE', `/rounds/${encodeURIComponent('sdlc/review-to-fix')}/${encodeURIComponent('pr:acme/app#42')}`)).status, 204);
    assert.equal((await svc.dispatchEvent('', { seq: 0, id: 'rev-4', at: 7, type: 'github.pr.review_submitted', trust: 'private', data: { fullRepo: 'acme/app', number: 42, state: 'changes_requested' } })).fired, 1);

    // 3. sessionExists check fires for existing PR #42 review session and skips non-existent PR #99.
    assert.equal((await svc.dispatchEvent('', { seq: 0, id: 'sync-99', at: 8, type: 'github.pr.synchronize', data: { fullRepo: 'acme/app', number: 99, headSha: 'abc' } })).fired, 0);
    assert.equal((await svc.dispatchEvent('', { seq: 0, id: 'sync-42', at: 9, type: 'github.pr.synchronize', data: { fullRepo: 'acme/app', number: 42, headSha: 'def' } })).fired, 1);
    assert.ok(onEvent);
  } finally {
    srv.close();
  }
});

test('whenBusy supports steer and drop, ignores non-busy 409s, and avoids issue/PR link key collisions', async () => {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  let conflictMsg = '';
  let running = true;
  const fetchStub = (async (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ state: running ? 'running' : 'idle' }) };
    }
    if (conflictMsg) {
      const msg = conflictMsg;
      conflictMsg = '';
      return { ok: false, status: 409, text: async () => JSON.stringify({ detail: msg }) };
    }
    sent.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;

  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: fetchStub,
    jobs: {
      steerRule: { agent: 'quack', on: { event: 'custom.steer' }, sessionKey: 's:1', input: 'steer now', whenBusy: 'steer' },
      dropRule: { agent: 'quack', on: { event: 'custom.drop' }, sessionKey: 's:1', input: 'drop if busy', whenBusy: 'drop' },
      queueRule: { agent: 'quack', on: { event: 'custom.queue' }, sessionKey: 's:1', input: 'queue if busy', whenBusy: 'queue' },
      issueRule: { agent: 'quack', on: { event: 'github.issue.labeled' }, sessionKey: '{{linkedSession}}', input: 'should not resolve PR link' },
    },
  });
  open.push(svc);

  // whenBusy: 'steer' forwards whenBusy: 'steer' directly to session invocations.
  const rSteer = await svc.dispatchEvent('', { seq: 0, id: 'st-1', at: 1, type: 'custom.steer', data: {} });
  assert.equal(rSteer.fired, 1);
  assert.equal(sent[0]!.body.whenBusy, 'steer');

  // whenBusy: 'drop' drops without submitting when the session is running, and fires once idle.
  const rDropBusy = await svc.dispatchEvent('', { seq: 0, id: 'dr-1', at: 2, type: 'custom.drop', data: {} });
  assert.equal(rDropBusy.dropped, 1);
  assert.equal(rDropBusy.fired, 0);
  assert.equal(sent.length, 1);
  running = false;
  const rDropIdle = await svc.dispatchEvent('', { seq: 0, id: 'dr-2', at: 3, type: 'custom.drop', data: {} });
  assert.equal(rDropIdle.fired, 1);
  assert.equal(sent.length, 2);

  // Permanent 409 (trust violation) is NOT queued into pending_triggers.
  conflictMsg = 'public event cannot target private session s:1';
  const rPerm = await svc.dispatchEvent('', { seq: 0, id: 'q-1', at: 4, type: 'custom.queue', trust: 'public', data: {} });
  assert.equal(rPerm.queued, 0);
  assert.equal(rPerm.fired, 0);

  // Issue event #42 does NOT collide with a stored pr:acme/app#42 link.
  const { defaultLinkKey } = await import('../src/events.ts');
  assert.equal(defaultLinkKey('github.issue.labeled', { fullRepo: 'acme/app', number: 42 }), undefined);
  assert.equal(defaultLinkKey('github.pr.review_submitted', { fullRepo: 'acme/app', number: 42 }), 'pr:acme/app#42');
});

test('artifact.delivered for github.pr automatically registers pr:<repo>#<num> -> sessionKey link', async () => {
  const sent: Array<{ url: string; body: { input: string } }> = [];
  const fetchStub = (async (url: string, init?: RequestInit) => {
    sent.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;

  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: fetchStub,
    jobs: {
      'sdlc/review-to-fix': {
        agent: 'quack',
        on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' } },
        sessionKey: '{{linkedSession}}',
        input: 'Fix PR {{fullRepo}}#{{number}}',
      },
    },
  });
  open.push(svc);

  await svc.dispatchEvent('impl:acme/app#10', {
    seq: 1,
    id: 'artifact:github.pr:1:delivered:https://github.com/acme/app/pull/42',
    at: 1,
    type: 'artifact.delivered',
    data: { kind: 'github.pr', version: 1, where: 'Opened', link: 'https://github.com/acme/app/pull/42', at: '2026-12-12T00:00:00Z' },
  });

  const out = await svc.dispatchEvent('', {
    seq: 0,
    id: 'rev-auto-link',
    at: 2,
    type: 'github.pr.review_submitted',
    trust: 'public',
    data: { fullRepo: 'acme/app', number: 42, state: 'changes_requested' },
  });
  assert.equal(out.fired, 1);
  assert.match(sent[0]!.url, /impl%3Aacme%2Fapp%2310\/invocations\?agent=quack&trust=public/);
  assert.equal(sent[0]!.body.input, 'Fix PR acme/app#42');
});

test('event match supports array-contains and templates agent with effective trust (including trust clamp)', async () => {
  const sent: Array<{ url: string }> = [];
  const fetchStub = (async (url: string) => {
    sent.push({ url });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;

  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: fetchStub,
    jobs: {
      'pr-sync': {
        agent: 'quack.{{trust}}',
        on: { event: 'github.pr.synchronize', match: { labels: 'quack:review' } },
        sessionKey: 'github:{{fullRepo}}#{{number}}',
        input: 'Re-review {{headSha}}',
      },
      'clamped-public': {
        agent: 'quack.{{trust}}',
        trust: 'public',
        on: { event: 'github.pr.labeled', match: { label: 'quack:review' } },
        sessionKey: 'github:{{fullRepo}}#{{number}}',
        input: 'Review {{headSha}}',
      },
    },
  });
  open.push(svc);

  // Non-matching labels array does not fire.
  assert.equal((await svc.dispatchEvent('', { seq: 1, id: 's-1', at: 1, type: 'github.pr.synchronize', trust: 'public', data: { fullRepo: 'a/b', number: 1, labels: ['bug'], headSha: 'a1' } })).fired, 0);
  // Matching labels array routes to quack.public / quack.private per event trust.
  assert.equal((await svc.dispatchEvent('', { seq: 2, id: 's-2', at: 2, type: 'github.pr.synchronize', trust: 'public', data: { fullRepo: 'a/b', number: 1, labels: ['bug', 'quack:review'], headSha: 'a2' } })).fired, 1);
  assert.equal((await svc.dispatchEvent('', { seq: 3, id: 's-3', at: 3, type: 'github.pr.synchronize', trust: 'private', data: { fullRepo: 'a/p', number: 2, labels: ['quack:review'], headSha: 'a3' } })).fired, 1);
  // Trust clamp on schedule overrides private event trust to public.
  assert.equal((await svc.dispatchEvent('', { seq: 4, id: 's-4', at: 4, type: 'github.pr.labeled', trust: 'private', data: { fullRepo: 'a/p', number: 3, label: 'quack:review', headSha: 'a4' } })).fired, 1);

  assert.match(sent[0]!.url, /agent=quack\.public&trust=public/);
  assert.match(sent[1]!.url, /agent=quack\.private&trust=private/);
  assert.match(sent[2]!.url, /agent=quack\.public&trust=public/);
});

test('event trigger view reports ISO lastRun timestamp from runs.at instead of the event dedupeKey', async () => {
  const { svc, api } = await start(':memory:');
  clock = new Date('2026-12-12T18:00:00.000Z');
  await put(api, {
    id: 'remarkable/auto-ingest',
    workflow: 'remarkable.ingest',
    on: { event: 'remarkable.document.changed' },
    sessionKey: 'remarkable:{{id}}',
    dedupeKey: '{{id}}:{{version}}',
    input: '{}',
  });
  const out = await svc.dispatchEvent('', {
    seq: 1, id: 'rm:1', at: 1, type: 'remarkable.document.changed', trust: 'private',
    data: { id: 'f16ef67d-bc98-48fa-b146-1cb110492c71', version: '2026-12-09T00:08:16.136Z' },
  });
  assert.equal(out.fired, 1);
  const listed = (await api('GET', '/')).json.schedules as Array<{ id: string; lastRun: string | null }>;
  assert.equal(listed[0]!.lastRun, '2026-12-12T18:00:00.000Z');
});

test('event trigger skips firing when any placeholder in sessionKey resolves empty instead of spawning a malformed key', async () => {
  const { svc, api } = await start(':memory:');
  await put(api, {
    id: 'sdlc/pr-delivered-review',
    agent: 'quack',
    on: { event: 'artifact.delivered', match: { kind: 'github.pr' } },
    sessionKey: 'github:{{meta.fullRepo}}#{{meta.number}}',
    input: 'Review {{meta.fullRepo}}#{{meta.number}}',
  });
  // Missing meta must not spawn a broken `github:#` session.
  const skipped = await svc.dispatchEvent('impl:acme/widgets#1', {
    seq: 1, id: 'ev:1', at: 1, type: 'artifact.delivered', trust: 'public',
    data: { kind: 'github.pr', version: 1, where: 'Opened', link: 'https://github.com/acme/widgets/pull/42' },
  });
  assert.equal(skipped.fired, 0);
  assert.equal(calls.length, 0);

  // Present meta resolves cleanly and fires into `github:acme/widgets#42`.
  const fired = await svc.dispatchEvent('impl:acme/widgets#1', {
    seq: 2, id: 'ev:2', at: 2, type: 'artifact.delivered', trust: 'public',
    data: { kind: 'github.pr', version: 1, where: 'Opened', link: 'https://github.com/acme/widgets/pull/42', meta: { fullRepo: 'acme/widgets', number: 42 } },
  });
  assert.equal(fired.fired, 1);
  assert.match(calls[0]!.url, /github%3Aacme%2Fwidgets%2342/);
});

test('queued pending triggers expire after 6 hours instead of retrying forever', async () => {
  let status = 409;
  const sent: string[] = [];
  const fetchStub = (async (url: string) => {
    sent.push(url);
    return status === 409
      ? { ok: false, status: 409, text: async () => 'session is mid-run', json: async () => ({}) }
      : { ok: true, status: 202, text: async () => '', json: async () => ({}) };
  }) as unknown as typeof fetch;

  clock = new Date('2026-12-12T00:00:00Z');
  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    now: () => clock,
    fetch: fetchStub,
    jobs: {
      'sdlc/pr-re-review': {
        agent: 'quack',
        on: { event: 'github.pr.synchronize' },
        whenBusy: 'queue',
        sessionKey: 'github:{{fullRepo}}#{{number}}',
        input: 'Re-review {{headSha}}',
      },
    },
  });
  open.push(svc);

  const out = await svc.dispatchEvent('', { seq: 1, id: 'github:del-ttl', at: 1, type: 'github.pr.synchronize', trust: 'public', data: { fullRepo: 'acme/widgets', number: 7, headSha: 'sha1' } });
  assert.equal(out.queued, 1);
  assert.equal(sent.length, 1);

  // Past the 6-hour pending TTL, tick() drops the expired trigger without retrying submission.
  status = 202;
  clock = new Date('2026-12-12T06:00:01Z');
  await svc.tick();
  assert.equal(sent.length, 1, 'expired queued trigger is dropped without retrying');
});

test('GET /catalog lists core lifecycle events plus mounted extensions emits and triggerActions', async () => {
  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    manifests: [
      {
        name: 'github',
        emits: [{ type: 'github.pr.opened', description: 'PR opened', fields: ['fullRepo', 'number', 'author'] }],
        triggerActions: [{ name: 'merge_pull_request', description: 'Merge an eligible PR', params: ['owner', 'repo', 'number', 'headSha'] }],
      },
    ],
  });
  const srv = serveApp(svc).listen(0);
  open.push({ stop: () => { srv.close(); void svc.stop(); } });
  await new Promise((r) => srv.once('listening', r));
  const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/catalog`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { events: Array<{ type: string; source: string }>; actions: Array<{ id: string; app: string; name: string }> };
  assert.ok(body.events.some((e) => e.type === 'artifact.approved' && e.source === 'core'));
  assert.ok(body.events.some((e) => e.type === 'github.pr.opened' && e.source === 'github'));
  assert.deepEqual(body.actions.map((a) => a.id), ['github.merge_pull_request']);
});

test('event triggers can target a deterministic action with strict param templating, dedupe, and refusal handling', async () => {
  const invoked: Array<{ action: string; params: Record<string, unknown>; trust: string }> = [];
  let nextResult: { ok: boolean; status?: number; detail?: string } = { ok: true, status: 200 };
  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    now: () => clock,
    invokeAction: async (action, params, ctx) => {
      invoked.push({ action, params, trust: ctx.trust });
      return nextResult;
    },
    jobs: {
      'sdlc/dependabot-auto-merge': {
        action: 'github.merge_pull_request',
        params: { owner: '{{owner}}', repo: '{{repo}}', number: '{{number}}', headSha: '{{headSha}}', method: 'squash' },
        on: { event: 'github.pr.review_submitted', match: { state: 'approved', prAuthor: 'dependabot[bot]' } },
      },
    },
  });
  open.push(svc);

  // Missing required placeholder skips firing without invoking the action.
  const missing = await svc.dispatchEvent('', {
    seq: 1, id: 'gh:1', at: 1, type: 'github.pr.review_submitted', trust: 'public',
    data: { owner: 'acme', repo: 'widgets', number: 50, state: 'approved', prAuthor: 'dependabot[bot]' },
  });
  assert.equal(missing.fired, 0);
  assert.equal(invoked.length, 0);

  // Complete payload invokes action deterministically with monotonic trust and dedupes repeats.
  const ok = await svc.dispatchEvent('', {
    seq: 2, id: 'gh:2', at: 2, type: 'github.pr.review_submitted', trust: 'public',
    data: { owner: 'acme', repo: 'widgets', number: 50, headSha: 'a'.repeat(40), state: 'approved', prAuthor: 'dependabot[bot]' },
  });
  assert.equal(ok.fired, 1);
  assert.deepEqual(invoked, [{ action: 'github.merge_pull_request', params: { owner: 'acme', repo: 'widgets', number: '50', headSha: 'a'.repeat(40), method: 'squash' }, trust: 'public' }]);

  const dup = await svc.dispatchEvent('', {
    seq: 3, id: 'gh:2', at: 3, type: 'github.pr.review_submitted', trust: 'public',
    data: { owner: 'acme', repo: 'widgets', number: 50, headSha: 'a'.repeat(40), state: 'approved', prAuthor: 'dependabot[bot]' },
  });
  assert.equal(dup.fired, 0);
  assert.equal(invoked.length, 1);

  // Policy refusal (403/409) records dropped without retrying; 5xx leaves the run unrecorded so redelivery can retry.
  nextResult = { ok: false, status: 403, detail: 'author not allowed' };
  const refused = await svc.dispatchEvent('', {
    seq: 4, id: 'gh:3', at: 4, type: 'github.pr.review_submitted', trust: 'public',
    data: { owner: 'acme', repo: 'widgets', number: 51, headSha: 'b'.repeat(40), state: 'approved', prAuthor: 'dependabot[bot]' },
  });
  assert.equal(refused.dropped, 1);
  assert.equal(refused.fired, 0);

  nextResult = { ok: false, status: 502, detail: 'github outage' };
  const outage = await svc.dispatchEvent('', {
    seq: 5, id: 'gh:4', at: 5, type: 'github.pr.review_submitted', trust: 'public',
    data: { owner: 'acme', repo: 'widgets', number: 52, headSha: 'c'.repeat(40), state: 'approved', prAuthor: 'dependabot[bot]' },
  });
  assert.equal(outage.fired, 0);
  assert.equal(outage.dropped, 0);
  nextResult = { ok: true, status: 200 };
  const retried = await svc.dispatchEvent('', {
    seq: 6, id: 'gh:4', at: 6, type: 'github.pr.review_submitted', trust: 'public',
    data: { owner: 'acme', repo: 'widgets', number: 52, headSha: 'c'.repeat(40), state: 'approved', prAuthor: 'dependabot[bot]' },
  });
  assert.equal(retried.fired, 1, '5xx failure was not recorded so redelivery succeeds');
});

test('schedules MCP lists and upserts action triggers without requiring session fields, and time schedules reject templated params', async () => {
  const { api } = await start(':memory:');
  const bad = await put(api, { id: 'cron-action', action: 'github.merge_pull_request', params: { owner: '{{owner}}' }, cron: '0 8 * * *' });
  assert.equal(bad.status, 400);

  const created = await put(api, {
    id: 'sdlc/auto-merge',
    action: 'github.merge_pull_request',
    params: { owner: '{{owner}}' },
    on: { event: 'github.pr.review_submitted' },
  });
  assert.equal(created.status, 201);

  const callMcp = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return (res.json as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
  };
  const listed = await callMcp('schedules_list');
  assert.match(listed, /sdlc\/auto-merge \| action=github\.merge_pull_request \| on="github\.pr\.review_submitted"/);
  assert.doesNotMatch(listed, /agent=undefined|session=undefined/);

  const upserted = await callMcp('schedules_upsert', {
    id: 'mcp/auto-merge',
    action: 'github.merge_pull_request',
    params: { owner: '{{owner}}' },
    on: { event: 'github.pr.review_submitted' },
  });
  assert.match(upserted, /Created schedule "mcp\/auto-merge"/);
});

test('session event triggers skip unresolved dedupeKey/roundKey templates, omit Bearer undefined on retention DELETE, and stop() drains in-flight dispatch', async () => {
  const deleteAuths: Array<string | undefined> = [];
  let releaseDispatch!: () => void;
  const inflightFetch = (async (url: string, init?: RequestInit) => {
    if (url.includes('/sessions?')) return { ok: true, status: 200, json: async () => ({ sessions: [{ key: 's:old', agent: 'quack', lastActivity: '2026-01-01T00:00:00Z' }] }) };
    if (url.includes('/agents/')) return { ok: true, status: 200, json: async () => ({ definition: { retention: { idleDays: 30 } } }) };
    if (init?.method === 'DELETE') {
      const headers = init.headers as Record<string, string> | undefined;
      deleteAuths.push(headers?.authorization);
      return { ok: true, status: 204, json: async () => ({}) };
    }
    if (url.includes('s%3A2')) await new Promise<void>((r) => { releaseDispatch = r; });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;

  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    retentionSweep: true,
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: inflightFetch,
    jobs: {
      'strict-dedupe': {
        agent: 'quack',
        on: { event: 'custom.ping', when: { maxRounds: 2, roundKey: 'r:{{missingField}}' } },
        sessionKey: 's:1',
        dedupeKey: 'd:{{missingField}}',
        input: 'hi',
      },
      'in-flight': {
        agent: 'quack',
        on: { event: 'custom.slow' },
        sessionKey: 's:2',
        input: 'slow',
      },
    },
  });

  // Retention DELETE must omit Authorization when distributorToken is absent.
  await svc.tick();
  assert.deepEqual(deleteAuths, [undefined]);

  // Unresolved dedupeKey / roundKey must not collapse to empty strings and fire.
  const skipped = await svc.dispatchEvent('', { seq: 1, id: 'e-1', at: 1, type: 'custom.ping', data: {} });
  assert.equal(skipped.fired, 0, 'unresolved dedupeKey/roundKey must skip firing');

  // Calling stop() while an event dispatch is awaiting fetch must wait before closing SQLite.
  const pending = svc.dispatchEvent('', { seq: 2, id: 'e-2', at: 2, type: 'custom.slow', data: {} });
  await new Promise((r) => setImmediate(r));
  const stopping = Promise.resolve(svc.stop());
  releaseDispatch();
  const out = await pending;
  await stopping;
  assert.equal(out.fired, 1);
});

test('coalesceMs bundles burst events for the same target session into one start message with steer support and dedupes replays', async () => {
  // Invalid coalesceMs values are rejected by validate().
  assert.throws(() => validate({ id: 'bad-zero', agent: 'quack', on: { event: 'a' }, sessionKey: 's:1', input: 'x', coalesceMs: 0 }), /coalesceMs/);
  assert.throws(() => validate({ id: 'bad-max', agent: 'quack', on: { event: 'a' }, sessionKey: 's:1', input: 'x', coalesceMs: 60_001 }), /coalesceMs/);
  assert.throws(() => validate({ id: 'bad-cron', agent: 'quack', cron: '0 7 * * *', sessionKey: 's:1', input: 'x', coalesceMs: 100 }), /coalesceMs/);
  assert.throws(() => validate({ id: 'bad-action', action: 'github.merge_pull_request', on: { event: 'a' }, coalesceMs: 100 }), /coalesceMs/);

  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchStub = (async (url: string, init?: RequestInit) => {
    if (typeof init?.body === 'string') sent.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    return { ok: true, status: 202, json: async () => ({}) };
  }) as unknown as typeof fetch;

  const svc = createSchedulesService({
    distributorUrl: 'http://d',
    dbPath: ':memory:',
    now: () => new Date('2026-12-22T20:00:00Z'),
    fetch: fetchStub,
    jobs: {
      'dependabot-bundle': {
        agent: 'quack',
        on: { event: 'github.dependabot_alert.*' },
        whenBusy: 'steer',
        coalesceMs: 30,
        sessionKey: 'dependabot-alert:{{fullRepo}}:{{package}}',
        dedupeKey: 'alert:{{fullRepo}}#{{number}}:{{eventType}}',
        title: 'Dependabot alerts ({{package}})',
        input: 'Alert #{{number}} ({{package}}): {{summary}}',
      },
    },
  });
  open.push(svc);

  // Three alerts for domutils (plus one duplicate #22) and one for lodash arrive together.
  await svc.dispatchEvent('', { seq: 1, id: 'e1', at: 1, type: 'github.dependabot_alert.created', data: { fullRepo: 'acme/app', package: 'domutils', number: 22, summary: 'CVE-1' } });
  await svc.dispatchEvent('', { seq: 2, id: 'e2', at: 2, type: 'github.dependabot_alert.created', data: { fullRepo: 'acme/app', package: 'domutils', number: 23, summary: 'CVE-2' } });
  await svc.dispatchEvent('', { seq: 3, id: 'e3', at: 3, type: 'github.dependabot_alert.created', data: { fullRepo: 'acme/app', package: 'domutils', number: 22, summary: 'CVE-1' } });
  await svc.dispatchEvent('', { seq: 4, id: 'e4', at: 4, type: 'github.dependabot_alert.created', data: { fullRepo: 'acme/app', package: 'domutils', number: 24, summary: 'CVE-3' } });
  await svc.dispatchEvent('', { seq: 5, id: 'e5', at: 5, type: 'github.dependabot_alert.created', data: { fullRepo: 'acme/app', package: 'lodash', number: 99, summary: 'CVE-9' } });

  assert.equal(sent.length, 0, 'events stay buffered until coalesceMs elapses');
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(sent.length, 2, 'domutils (3 alerts) and lodash (1 alert) each send one message');
  const dom = sent.find((s) => s.url.includes('domutils'))!;
  const lod = sent.find((s) => s.url.includes('lodash'))!;
  assert.equal(dom.body.whenBusy, 'steer');
  assert.match(String(dom.body.input), /Alert #22 \(domutils\): CVE-1/);
  assert.match(String(dom.body.input), /Alert #23 \(domutils\): CVE-2/);
  assert.match(String(dom.body.input), /Alert #24 \(domutils\): CVE-3/);
  assert.equal(String(dom.body.input).match(/Alert #22/g)?.length, 1, 'duplicate alert #22 within window must not repeat');
  assert.equal(String(lod.body.input), 'Alert #99 (lodash): CVE-9', 'single-event batch keeps plain input');

  // Replaying alert #23 after flush must be deduped against recorded runs.
  await svc.dispatchEvent('', { seq: 6, id: 'e6', at: 6, type: 'github.dependabot_alert.created', data: { fullRepo: 'acme/app', package: 'domutils', number: 23, summary: 'CVE-2' } });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sent.length, 2, 'replayed alert #23 must not re-fire');
});



