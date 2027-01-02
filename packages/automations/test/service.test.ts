import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { jsonRes } from '@quack/sdk/testing';
import { createAutomationsHarness, DAILY, ev, putSchedule } from './helpers.ts';

type Call = { url: string; body: { input: string; requestId: string } };
type ScheduleView = { id: string; lastRun: string | null; nextRun: string | null; missedRuns: string[]; source?: unknown; input?: string; workflow?: string };
type ApiJson = { automations: ScheduleView[]; nextPageToken?: string; status?: number; detail?: string; input?: string; workflow?: string; result?: { content: Array<{ text: string }> } };

let clock = new Date('2026-01-01T00:00:00Z');
let calls: Call[] = [];
let ok = true;
let failClockOnce = false;
let onFetch: (() => void) | undefined;

const h = createAutomationsHarness();
afterEach(async () => {
  await h.cleanup();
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

const start = (dbPath = ':memory:', tickMs?: number) =>
  h.start({
    dbPath,
    tickMs,
    fetch: fakeFetch,
    now: () => {
      if (failClockOnce) {
        failClockOnce = false;
        throw new Error('database is busy');
      }
      return clock;
    },
  });

test('fires at the occurrence with a deterministic request id, once', async () => {
  const { svc, api } = start();
  clock = new Date('2026-01-01T08:00:00Z');
  assert.equal((await putSchedule(api, DAILY)).status, 201);
  await svc.tick();
  assert.equal(calls.length, 0);
  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();
  await svc.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'http://d/sessions/daily/invocations?agent=a');
  assert.deepEqual(calls[0]!.body, { input: 'go', requestId: 'schedule:daily:2026-01-01T09:00:00.000Z' });
  const [listed] = (await api<ApiJson>('GET', '/')).json.automations;
  assert.deepEqual([listed!.lastRun, listed!.nextRun], ['2026-01-01T09:00:00.000Z', '2026-01-02T09:00:00.000Z']);
});

test('a failed submission is retried, not recorded', async () => {
  const { svc, api } = start();
  clock = new Date('2026-01-01T08:00:00Z');
  await putSchedule(api, DAILY);
  clock = new Date('2026-01-01T09:00:00Z');
  ok = false;
  await svc.tick();
  ok = true;
  await svc.tick();
  assert.deepEqual([calls.length, calls[0]!.body.requestId], [2, calls[1]!.body.requestId]);
  assert.equal((await api<ApiJson>('GET', '/')).json.automations[0]!.lastRun, '2026-01-01T09:00:00.000Z');
});

test('after downtime only the newest useful miss fires and the rest are recorded missed', async () => {
  const { svc, api } = start();
  clock = new Date('2026-01-01T08:00:00Z');
  await putSchedule(api, DAILY);
  clock = new Date('2026-01-04T10:00:00Z');
  await svc.tick();
  assert.deepEqual(calls.map((c) => c.body.requestId), ['schedule:daily:2026-01-04T09:00:00.000Z']);
  assert.deepEqual((await api<ApiJson>('GET', '/')).json.automations[0]!.missedRuns, ['2026-01-01T09:00:00.000Z', '2026-01-02T09:00:00.000Z', '2026-01-03T09:00:00.000Z']);
});

test('a newest miss past its window is recorded missed, not fired', async () => {
  const { svc, api } = start();
  clock = new Date('2026-01-01T08:00:00Z');
  await putSchedule(api, { ...DAILY, deadline: '2026-01-02T10:00:00Z' });
  clock = new Date('2026-01-02T12:00:00Z');
  await svc.tick();
  assert.equal(calls.length, 0);
  assert.deepEqual((await api<ApiJson>('GET', '/')).json.automations[0]!.missedRuns, ['2026-01-01T09:00:00.000Z', '2026-01-02T09:00:00.000Z']);
});

test('the default window is the next occurrence, and explicit times honor a deadline', async () => {
  const { svc, api } = start();
  clock = new Date('2026-01-01T00:00:00Z');
  await putSchedule(api, { id: 'once', agent: 'a', times: ['2026-01-01T01:00:00Z'], sessionKey: 'once', input: 'x', deadline: '2026-01-01T01:30:00Z' });
  await putSchedule(api, { id: 'two', agent: 'a', times: ['2026-01-01T01:00:00Z', '2026-01-01T02:00:00Z'], sessionKey: 'two', input: 'x' });
  clock = new Date('2026-01-01T02:00:00Z');
  await svc.tick();
  assert.deepEqual(calls.map((c) => c.body.requestId), ['schedule:two:2026-01-01T02:00:00.000Z']);
  assert.deepEqual((await api<ApiJson>('GET', '/')).json.automations.map((s) => s.id), [], 'both one-shots are spent: once missed, two fired its last time');
});

test('a spent one-shot is deleted while its runs stay, so registering the same time again never refires it', async () => {
  const { svc, api } = start();
  clock = new Date('2026-01-01T10:00:00Z');
  const once = { id: 'w', agent: 'a', times: ['2026-01-01T10:00:00Z'], deadline: '2026-01-01T12:00:00Z', sessionKey: 'w', input: 'x' };
  await putSchedule(api, once);
  await svc.tick();
  assert.deepEqual([calls.length, (await api<ApiJson>('GET', '/')).json.automations], [1, []]);
  await putSchedule(api, { ...once, input: 'y' });
  clock = new Date('2026-01-01T11:00:00Z');
  await svc.tick();
  assert.deepEqual([calls.length, (await api<ApiJson>('GET', '/')).json.automations], [1, []]);
  await putSchedule(api, { ...once, id: 'later', times: ['2026-01-02T10:00:00Z'], deadline: '2026-01-02T12:00:00Z' });
  await putSchedule(api, DAILY);
  await svc.tick();
  assert.deepEqual((await api<ApiJson>('GET', '/')).json.automations.map((s) => s.id), ['daily', 'later']);
});

test('schedules and their history survive a restart', async () => {
  const path = h.dbFile();
  const first = start(path);
  clock = new Date('2026-01-01T08:00:00Z');
  await putSchedule(first.api, DAILY);
  clock = new Date('2026-01-01T09:00:00Z');
  await first.svc.tick();
  await first.stop();

  clock = new Date('2026-01-01T09:05:00Z');
  const second = start(path);
  await second.svc.tick();
  assert.equal(calls.length, 1, 'the recorded occurrence is not fired again');
  assert.equal((await second.api<ApiJson>('GET', '/')).json.automations[0]!.lastRun, '2026-01-01T09:00:00.000Z');
});

test('a cron in America/New_York keeps its wall-clock time across the DST change', async () => {
  const { svc, api } = start();
  clock = new Date('2026-03-07T12:00:00Z');
  await putSchedule(api, { ...DAILY, tz: 'America/New_York' });
  clock = new Date('2026-03-08T14:00:00Z');
  await svc.tick();
  clock = new Date('2026-03-09T13:00:00Z');
  await svc.tick();
  assert.deepEqual(calls.map((c) => c.body.requestId), ['schedule:daily:2026-03-08T13:00:00.000Z', 'schedule:daily:2026-03-09T13:00:00.000Z']);
  assert.equal((await putSchedule(api, { ...DAILY, id: 'z', tz: 'Mars/Base' })).status, 400);
});

test('an exhausted one-shot whose moment passed long ago is recorded missed, not fired', async () => {
  const { svc, api } = start();
  clock = new Date('2026-01-01T00:00:00Z');
  await putSchedule(api, { id: 'once', agent: 'a', times: ['2026-01-01T01:00:00Z'], sessionKey: 'once', input: 'x' });
  clock = new Date('2026-01-02T01:00:00Z');
  await svc.tick();
  assert.deepEqual([calls.length, (await api<ApiJson>('GET', '/')).json.automations], [0, []]);
});

test('a one-shot registered after its time but inside its window fires; a recorded missed one is not retried', async () => {
  const { svc, api } = start();
  clock = new Date('2026-01-01T10:30:00Z');
  await putSchedule(api, { id: 'late', agent: 'a', times: ['2026-01-01T10:00:00Z'], deadline: '2026-01-01T12:00:00Z', sessionKey: 'late', input: 'x' });
  await svc.tick();
  assert.equal(calls.length, 1);
  await putSchedule(api, { id: 'gone', agent: 'a', times: ['2026-01-01T09:00:00Z'], deadline: '2026-01-01T09:30:00Z', sessionKey: 'gone', input: 'x' });
  await svc.tick();
  await putSchedule(api, { id: 'gone', agent: 'a', times: ['2026-01-01T09:00:00Z'], deadline: '2026-01-01T11:00:00Z', sessionKey: 'gone', input: 'x' });
  await svc.tick();
  assert.equal(calls.length, 1, 'past its window it was recorded missed, and a wider window later does not revive it');
});

test('a tick that throws is logged and the loop keeps running', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => logged.push(args.map(String).join(' ')));
  const { svc, api } = start(':memory:', 1);
  clock = new Date('2026-01-01T08:00:00Z');
  await putSchedule(api, DAILY);
  clock = new Date('2026-01-01T09:00:00Z');
  const fired = new Promise<void>((r) => (onFetch = r));
  failClockOnce = true;
  await svc.start?.();
  await fired;
  assert.equal(calls.length, 1);
  assert.ok(logged.some((m) => m.includes('automations: tick failed') && m.includes('database is busy')));
});

test('a schedule can be deleted: 204 with no body, then 404', async () => {
  const { api } = start();
  await putSchedule(api, DAILY);
  const gone = await api('DELETE', '/daily');
  assert.deepEqual([gone.status, gone.text], [204, '']);
  assert.deepEqual((await api<ApiJson>('GET', '/')).json.automations, []);
  const again = await api<ApiJson>('DELETE', '/daily');
  assert.deepEqual([again.status, again.type, again.json.status], [404, 'application/problem+json', 404]);
});

test('PUT creates with 201 then replaces with 200, answering the view without source', async () => {
  const { api } = start();
  clock = new Date('2026-01-01T08:00:00Z');
  const created = await putSchedule<ApiJson>(api, DAILY);
  assert.equal(created.status, 201);
  assert.deepEqual(created.json, { ...DAILY, lastRun: null, nextRun: '2026-01-01T09:00:00.000Z', missedRuns: [] });
  const replaced = await putSchedule<ApiJson>(api, { ...DAILY, input: 'again' });
  assert.deepEqual([replaced.status, replaced.json.input], [200, 'again']);
  assert.equal((await api<ApiJson>('GET', '/')).json.automations[0]!.source, undefined);
});

test('an id with a slash travels as one percent-encoded segment', async () => {
  const { api } = start();
  const id = 'sleeper/lineup/1/2/lineup';
  assert.equal((await putSchedule(api, { ...DAILY, id })).status, 201);
  assert.equal((await api<ApiJson>('GET', '/')).json.automations[0]!.id, id);
  assert.equal((await api('DELETE', `/${encodeURIComponent(id)}`)).status, 204);
  assert.equal((await api('DELETE', '/sleeper/lineup')).status, 404, 'unencoded slashes are an unknown path');
});

test('the body is closed: an id or any unknown field is 400, as problem+json', async () => {
  const { id: _id, ...def } = DAILY;
  const { api } = start();
  for (const extra of [{ id: 'daily' }, { colour: 'red' }]) {
    const res = await api<ApiJson>('PUT', '/daily', { ...def, ...extra });
    assert.deepEqual([res.status, res.type], [400, 'application/problem+json']);
    assert.match(res.json.detail ?? '', /unknown field/);
  }
  assert.deepEqual((await api<ApiJson>('GET', '/')).json.automations, []);
});

test('an error is problem+json with type, title, status, detail and error', async () => {
  const { api } = start();
  const res = await api<ApiJson>('PUT', '/daily', { agent: 'a' });
  assert.equal(res.type, 'application/problem+json');
  assert.deepEqual(res.json, { type: 'about:blank', title: 'Bad Request', status: 400, detail: 'need id, sessionKey and input', error: 'need id, sessionKey and input' });
});

test('a wrong method is 405 with Allow, an unknown path a 404 problem', async () => {
  const { api } = start();
  const post = await api('POST', '/', DAILY);
  assert.deepEqual([post.status, post.allow, post.type], [405, 'GET', 'application/problem+json']);
  const postId = await api('POST', '/daily', DAILY);
  assert.deepEqual([postId.status, postId.allow], [405, 'DELETE, GET, PATCH, PUT']);
  assert.equal((await api('PUT', '/')).status, 405);
  const unknown = await api('GET', '/a/b');
  assert.deepEqual([unknown.status, unknown.type], [404, 'application/problem+json']);
});

test('the list pages by id: pageSize, nextPageToken only until the last page, and bad inputs are 400', async () => {
  const { api } = start();
  for (const id of ['c', 'a', 'd', 'b', 'e']) await putSchedule(api, { ...DAILY, id });
  const first = (await api<ApiJson>('GET', '/?pageSize=2')).json;
  assert.deepEqual(first.automations.map((s) => s.id), ['a', 'b']);
  const second = (await api<ApiJson>('GET', `/?pageSize=2&pageToken=${first.nextPageToken}`)).json;
  assert.deepEqual(second.automations.map((s) => s.id), ['c', 'd']);
  const last = (await api<ApiJson>('GET', `/?pageSize=2&pageToken=${second.nextPageToken}`)).json;
  assert.deepEqual([last.automations.map((s) => s.id), 'nextPageToken' in last], [['e'], false]);
  assert.equal('nextPageToken' in (await api<ApiJson>('GET', '/?pageSize=5')).json, false);
  assert.equal((await api<ApiJson>('GET', '/')).json.automations.length, 5);
  const foreign = Buffer.from(JSON.stringify(['sessions', 'a'])).toString('base64url');
  for (const q of ['pageToken=nope', `pageToken=${foreign}`, 'pageSize=0', 'pageSize=1001', 'pageSize=x']) {
    const res = await api('GET', `/?${q}`);
    assert.deepEqual([res.status, res.type], [400, 'application/problem+json'], q);
  }
});

test('a token minted before the sdk cursor still decodes', async () => {
  const { api } = start();
  for (const id of ['nightly', 'oz', 'zed']) await putSchedule(api, { ...DAILY, id });
  const old = 'WyJhdXRvbWF0aW9ucyIsIm5pZ2h0bHkiXQ';
  assert.equal(Buffer.from(old, 'base64url').toString(), '["automations","nightly"]');
  assert.deepEqual((await api<ApiJson>('GET', `/?pageToken=${old}`)).json.automations.map((s) => s.id), ['oz', 'zed']);
});

test('the API rejects bad definitions and an oversized body', async () => {
  const { api } = start();
  assert.equal((await putSchedule(api, { ...DAILY, cron: 'nope' })).status, 400);
  assert.equal((await putSchedule(api, { ...DAILY, times: ['2026-01-01T00:00:00Z'] })).status, 400);
  const big = await api('PUT', '/daily', 'x'.repeat(2 << 20));
  assert.deepEqual([big.status, big.type], [413, 'application/problem+json']);
});

test('the retention sweep deletes only sessions idle past their agent retention, read from the agent', async () => {
  const sessions = [
    { key: 'old', agent: 'reviewer', state: 'stopped', pendingAsks: 0, lastActivity: '2026-01-01T00:00:00Z' },
    { key: 'recent', agent: 'reviewer', state: 'idle', pendingAsks: 0, lastActivity: '2026-01-20T00:00:00Z' },
    { key: 'keep-forever', agent: 'researcher', state: 'stopped', pendingAsks: 0, lastActivity: '2025-01-01T00:00:00Z' },
    { key: 'home:main', agent: 'reviewer', state: 'stopped', pendingAsks: 0, lastActivity: '2025-01-01T00:00:00Z' },
    { key: 'pinned-old', agent: 'reviewer', state: 'stopped', pendingAsks: 0, pinned: true, lastActivity: '2025-01-01T00:00:00Z' },
    { key: 'running', agent: 'reviewer', state: 'running', pendingAsks: 0, lastActivity: '2026-01-01T00:00:00Z' },
  ];
  const deletes: string[] = [];
  const asked: string[] = [];
  const agentsRead: string[] = [];
  const definitions: Record<string, unknown> = { reviewer: { retention: { idleDays: 14 } }, researcher: {} };
  clock = new Date('2026-01-25T00:00:00Z');
  const { svc } = h.start({
    distributorToken: 'admin',
    retentionSweep: true,
    autoArchive: false,
    now: () => clock,
    fetch: (async (url: string, init?: { method?: string }) => {
      const agent = /\/agents\/([^/?]+)$/.exec(url);
      if (agent) {
        const name = decodeURIComponent(agent[1]!);
        agentsRead.push(name);
        return jsonRes({ definition: definitions[name] });
      }
      if (url.endsWith('/agents')) return jsonRes({ agents: [] });
      if (init?.method !== 'DELETE') {
        const q = new URL(url).searchParams;
        asked.push(q.get('q') ?? '');
        const rows = sessions.filter((s) => s.state !== 'running');
        const from = Number(q.get('pageToken') ?? 0);
        return jsonRes({ sessions: rows.slice(from, from + 2), ...(from + 2 < rows.length && { nextPageToken: String(from + 2) }) });
      }
      deletes.push(decodeURIComponent(url.split('/sessions/')[1]!));
      return jsonRes({});
    }) as unknown as typeof fetch,
  });
  await svc.tick();
  assert.deepEqual(deletes, ['old']);
  assert.deepEqual(asked, ['-state:running AND pendingAsks:0', '-state:running AND pendingAsks:0', '-state:running AND pendingAsks:0']);
  assert.deepEqual(agentsRead.sort(), ['researcher', 'reviewer']);
  await svc.tick();
  assert.deepEqual(deletes, ['old'], 'the automatic sweep runs once a day');
});

test('a retention sweep whose distributor fetch fails is retried next tick, then not again for a day', async (t) => {
  t.mock.method(console, 'error', () => {});
  let up = false;
  let listings = 0;
  clock = new Date('2026-01-25T00:00:00Z');
  const { svc } = h.start({
    distributorToken: 'admin',
    retentionSweep: true,
    autoArchive: false,
    now: () => clock,
    fetch: (async () => {
      listings++;
      if (!up) throw new TypeError('fetch failed');
      return jsonRes({ sessions: [] });
    }) as unknown as typeof fetch,
  });
  await svc.tick();
  assert.equal(listings, 1);
  up = true;
  await svc.tick();
  assert.equal(listings, 2);
  await svc.tick();
  assert.equal(listings, 2);
  clock = new Date('2026-01-26T00:00:00Z');
  await svc.tick();
  assert.equal(listings, 3);
});

test('a registration without an agent is a 400 naming the field', async () => {
  const { api } = start();
  const { agent: _agent, ...noAgent } = DAILY;
  const res = await putSchedule<ApiJson>(api, noAgent);
  assert.equal(res.status, 400);
  assert.match(res.json.detail ?? '', /agent/);
  assert.deepEqual((await api<ApiJson>('GET', '/')).json.automations, []);
});

test('config-declared jobs validate cleanly, sync on boot, and leave API schedules untouched', async () => {
  const { settingsProblems } = await import('../src/settings.ts');
  assert.deepEqual(settingsProblems({ jobs: { 'daily-briefing': { agent: 'daily-briefing', cron: '0 7 * * *', tz: 'America/Chicago', sessionKey: 'briefing:daily', input: 'Run briefing' } } }), []);
  assert.ok(settingsProblems({ jobs: { bad: { agent: 'a', cron: 'not a cron', sessionKey: 's', input: 'x' } } }).length > 0);
  assert.ok(settingsProblems({ jobs: { bad: { agent: 'a', cron: '0 7 * * *', sessionKey: 's', input: 'x', extra: 1 } } }).some((p) => p.includes('unknown field')));

  const submissions: Array<{ url: string; body: { input: string } }> = [];
  clock = new Date('2026-12-08T12:00:00Z');
  const { svc } = h.start({
    jobs: { 'daily-briefing': { agent: 'daily-briefing', cron: '0 7 * * *', tz: 'America/Chicago', sessionKey: 'briefing:daily', input: 'Morning briefing' } },
    now: () => clock,
    fetch: (async (url: string, init?: RequestInit) => {
      submissions.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '') });
      return jsonRes({}, 202);
    }) as typeof fetch,
  });
  clock = new Date('2026-12-08T13:01:00Z');
  await svc.tick();
  assert.equal(submissions.length, 1);
  assert.match(submissions[0]!.url, /briefing%3Adaily.*agent=daily-briefing/);
  assert.equal(submissions[0]!.body.input, 'Morning briefing');
});

test('schedules can target a workflow directly, submitting ?workflow= and rejecting both or neither target', async () => {
  const { svc, api } = start();
  clock = new Date('2026-01-01T08:00:00Z');
  const created = await putSchedule<ApiJson>(api, { id: 'wf-lineup', workflow: 'sleeper.lineup', cron: '0 9 * * *', sessionKey: 'sleeper:L1:9:lineup', input: '{"week":9}' });
  assert.deepEqual([created.status, created.json.workflow], [201, 'sleeper.lineup']);
  assert.equal((await putSchedule(api, { id: 'bad-both', agent: 'quack', workflow: 'sleeper.lineup', cron: '0 9 * * *', sessionKey: 'k', input: 'x' })).status, 400);

  clock = new Date('2026-01-01T09:00:00Z');
  await svc.tick();
  assert.deepEqual([calls.length, calls[0]!.url], [1, 'http://d/sessions/sleeper%3AL1%3A9%3Alineup/invocations?workflow=sleeper.lineup']);
});

test('event triggers match events, enforce monotonic trust, respect links/sessionExists/maxRounds, and queue mid-run', async () => {
  const sent: Array<{ url: string; body: { input: string; requestId: string; title?: string } }> = [];
  let busyOnce = false;
  const existingSessions = new Set(['review:acme/app#42']);
  let onEvent: unknown;
  const { svc, api } = h.start({
    now: () => new Date('2026-12-12T00:00:00Z'),
    subscribe: (cb) => ((onEvent = cb), () => {}),
    fetch: (async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        const key = decodeURIComponent(url.split('/sessions/')[1] ?? '');
        return jsonRes({}, existingSessions.has(key) ? 200 : 404);
      }
      if (busyOnce) {
        busyOnce = false;
        return jsonRes({ detail: 'session is mid-run' }, 409);
      }
      sent.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
      return jsonRes({}, 202);
    }) as typeof fetch,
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

  const issueEv = ev('github.issue.labeled', { fullRepo: 'acme/app', number: 10, label: 'quack:implement' }, { seq: 0, id: 'ev-1', trust: 'public' });
  assert.deepEqual(await svc.dispatchEvent('', issueEv), { matched: 1, fired: 1, queued: 0, capped: 0, dropped: 0 });
  assert.match(sent[0]!.url, /impl%3Aacme%2Fapp%2310\/invocations\?agent=quack&trust=public/);
  assert.equal(sent[0]!.body.input, 'Generate implementation.plan for acme/app#10');
  assert.equal((await svc.dispatchEvent('', { ...issueEv, at: 2 })).fired, 0);

  assert.equal((await api('PUT', `/links/${encodeURIComponent('pr:acme/app#42')}`, { sessionKey: 'impl:acme/app#10' })).status, 200);
  const revData = { fullRepo: 'acme/app', number: 42, state: 'changes_requested' };
  await svc.dispatchEvent('', ev('github.pr.review_submitted', revData, { seq: 0, id: 'rev-1', at: 3, trust: 'private' }));
  assert.match(sent[1]!.url, /impl%3Aacme%2Fapp%2310\/invocations\?agent=quack&trust=public/);

  busyOnce = true;
  assert.equal((await svc.dispatchEvent('', ev('github.pr.review_submitted', revData, { seq: 0, id: 'rev-2', at: 4, trust: 'private' }))).queued, 1);
  assert.equal(sent.length, 2);
  await svc.dispatchEvent('impl:acme/app#10', ev('run.ended', { run: 1, outcome: 'succeeded', failedSteps: [] }, { id: 'end-1', at: 5 }));
  assert.equal(sent.length, 3, 'queued trigger drained on run.ended');

  assert.equal((await svc.dispatchEvent('', ev('github.pr.review_submitted', revData, { seq: 0, id: 'rev-3', at: 6, trust: 'private' }))).capped, 1);
  assert.equal(sent.length, 3);
  assert.equal((await api('DELETE', `/rounds/${encodeURIComponent('sdlc/review-to-fix')}/${encodeURIComponent('pr:acme/app#42')}`)).status, 204);
  assert.equal((await svc.dispatchEvent('', ev('github.pr.review_submitted', revData, { seq: 0, id: 'rev-4', at: 7, trust: 'private' }))).fired, 1);

  assert.equal((await svc.dispatchEvent('', ev('github.pr.synchronize', { fullRepo: 'acme/app', number: 99, headSha: 'abc' }, { seq: 0, id: 'sync-99', at: 8 }))).fired, 0);
  assert.equal((await svc.dispatchEvent('', ev('github.pr.synchronize', { fullRepo: 'acme/app', number: 42, headSha: 'def' }, { seq: 0, id: 'sync-42', at: 9 }))).fired, 1);
  assert.ok(onEvent);
});

test('whenBusy supports steer and drop, ignores non-busy 409s, and avoids issue/PR link key collisions', async () => {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  let conflictMsg = '';
  let running = true;
  const { svc } = h.start({
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: (async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') return jsonRes({ state: running ? 'running' : 'idle' });
      if (conflictMsg) {
        const msg = conflictMsg;
        conflictMsg = '';
        return jsonRes({ detail: msg }, 409);
      }
      sent.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
      return jsonRes({}, 202);
    }) as typeof fetch,
    jobs: {
      steerRule: { agent: 'quack', on: { event: 'custom.steer' }, sessionKey: 's:1', input: 'steer now', whenBusy: 'steer' },
      dropRule: { agent: 'quack', on: { event: 'custom.drop' }, sessionKey: 's:1', input: 'drop if busy', whenBusy: 'drop' },
      queueRule: { agent: 'quack', on: { event: 'custom.queue' }, sessionKey: 's:1', input: 'queue if busy', whenBusy: 'queue' },
      issueRule: { agent: 'quack', on: { event: 'github.issue.labeled' }, sessionKey: '{{linkedSession}}', input: 'should not resolve PR link' },
    },
  });

  assert.equal((await svc.dispatchEvent('', ev('custom.steer', {}, { seq: 0, id: 'st-1' }))).fired, 1);
  assert.equal(sent[0]!.body.whenBusy, 'steer');

  const rDropBusy = await svc.dispatchEvent('', ev('custom.drop', {}, { seq: 0, id: 'dr-1', at: 2 }));
  assert.deepEqual([rDropBusy.dropped, rDropBusy.fired, sent.length], [1, 0, 1]);
  running = false;
  assert.equal((await svc.dispatchEvent('', ev('custom.drop', {}, { seq: 0, id: 'dr-2', at: 3 }))).fired, 1);
  assert.equal(sent.length, 2);

  conflictMsg = 'public event cannot target private session s:1';
  const rPerm = await svc.dispatchEvent('', ev('custom.queue', {}, { seq: 0, id: 'q-1', at: 4, trust: 'public' }));
  assert.deepEqual([rPerm.queued, rPerm.fired], [0, 0]);

  const { defaultLinkKey } = await import('../src/events.ts');
  assert.equal(defaultLinkKey('github.issue.labeled', { fullRepo: 'acme/app', number: 42 }), undefined);
  assert.equal(defaultLinkKey('github.pr.review_submitted', { fullRepo: 'acme/app', number: 42 }), 'pr:acme/app#42');
});

test('artifact.delivered for github.pr automatically registers pr:<repo>#<num> -> sessionKey link', async () => {
  const sent: Array<{ url: string; body: { input: string } }> = [];
  const { svc } = h.start({
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: (async (url: string, init?: RequestInit) => {
      if (url.includes('/invocations')) sent.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
      return jsonRes({}, 202);
    }) as typeof fetch,
    jobs: {
      'sdlc/review-to-fix': {
        agent: 'quack',
        on: { event: 'github.pr.review_submitted', match: { state: 'changes_requested' } },
        sessionKey: '{{linkedSession}}',
        input: 'Fix PR {{fullRepo}}#{{number}}',
      },
    },
  });

  await svc.dispatchEvent('impl:acme/app#10', ev('artifact.delivered', { kind: 'github.pr', version: 1, where: 'Opened', link: 'https://github.com/acme/app/pull/42', at: '2026-12-12T00:00:00Z' }, { id: 'artifact:github.pr:1:delivered:https://github.com/acme/app/pull/42' }));
  const out = await svc.dispatchEvent('', ev('github.pr.review_submitted', { fullRepo: 'acme/app', number: 42, state: 'changes_requested' }, { seq: 0, id: 'rev-auto-link', at: 2, trust: 'public' }));
  assert.equal(out.fired, 1);
  assert.match(sent[0]!.url, /impl%3Aacme%2Fapp%2310\/invocations\?agent=quack&trust=public/);
  assert.equal(sent[0]!.body.input, 'Fix PR acme/app#42');
});

test('event match supports array-contains and templates agent with effective trust (including trust clamp)', async () => {
  const sent: string[] = [];
  const { svc } = h.start({
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: (async (url: string) => (url.includes('/invocations') && sent.push(url), jsonRes({}, 202))) as typeof fetch,
    jobs: {
      'pr-sync': { agent: 'quack.{{trust}}', on: { event: 'github.pr.synchronize', match: { labels: 'quack:review' } }, sessionKey: 'github:{{fullRepo}}#{{number}}', input: 'Re-review {{headSha}}' },
      'clamped-public': { agent: 'quack.{{trust}}', trust: 'public', on: { event: 'github.pr.labeled', match: { label: 'quack:review' } }, sessionKey: 'github:{{fullRepo}}#{{number}}', input: 'Review {{headSha}}' },
    },
  });

  assert.equal((await svc.dispatchEvent('', ev('github.pr.synchronize', { fullRepo: 'a/b', number: 1, labels: ['bug'], headSha: 'a1' }, { id: 's-1', trust: 'public' }))).fired, 0);
  assert.equal((await svc.dispatchEvent('', ev('github.pr.synchronize', { fullRepo: 'a/b', number: 1, labels: ['bug', 'quack:review'], headSha: 'a2' }, { seq: 2, id: 's-2', at: 2, trust: 'public' }))).fired, 1);
  assert.equal((await svc.dispatchEvent('', ev('github.pr.synchronize', { fullRepo: 'a/p', number: 2, labels: ['quack:review'], headSha: 'a3' }, { seq: 3, id: 's-3', at: 3, trust: 'private' }))).fired, 1);
  assert.equal((await svc.dispatchEvent('', ev('github.pr.labeled', { fullRepo: 'a/p', number: 3, label: 'quack:review', headSha: 'a4' }, { seq: 4, id: 's-4', at: 4, trust: 'private' }))).fired, 1);

  assert.match(sent[0]!, /agent=quack\.public&trust=public/);
  assert.match(sent[1]!, /agent=quack\.private&trust=private/);
  assert.match(sent[2]!, /agent=quack\.public&trust=public/);
});

test('event trigger view reports ISO lastRun timestamp from runs.at instead of the event dedupeKey', async () => {
  const { svc, api } = start();
  clock = new Date('2026-12-12T18:00:00.000Z');
  await putSchedule(api, { id: 'remarkable/auto-ingest', workflow: 'remarkable.ingest', on: { event: 'remarkable.document.changed' }, sessionKey: 'remarkable:{{id}}', dedupeKey: '{{id}}:{{version}}', input: '{}' });
  const out = await svc.dispatchEvent('', ev('remarkable.document.changed', { id: 'f16ef67d-bc98-48fa-b146-1cb110492c71', version: '2026-12-09T00:08:16.136Z' }, { id: 'rm:1', trust: 'private' }));
  assert.equal(out.fired, 1);
  assert.equal((await api<ApiJson>('GET', '/')).json.automations[0]!.lastRun, '2026-12-12T18:00:00.000Z');
});

test('event trigger skips firing when any placeholder in sessionKey resolves empty instead of spawning a malformed key', async () => {
  const { svc, api } = start();
  await putSchedule(api, { id: 'sdlc/pr-delivered-review', agent: 'quack', on: { event: 'artifact.delivered', match: { kind: 'github.pr' } }, sessionKey: 'github:{{meta.fullRepo}}#{{meta.number}}', input: 'Review {{meta.fullRepo}}#{{meta.number}}' });
  const base = { kind: 'github.pr', version: 1, where: 'Opened', link: 'https://github.com/acme/widgets/pull/42' };
  const skipped = await svc.dispatchEvent('impl:acme/widgets#1', ev('artifact.delivered', base, { id: 'ev:1', trust: 'public' }));
  assert.deepEqual([skipped.fired, calls.length], [0, 0]);
  const fired = await svc.dispatchEvent('impl:acme/widgets#1', ev('artifact.delivered', { ...base, meta: { fullRepo: 'acme/widgets', number: 42 } }, { seq: 2, id: 'ev:2', at: 2, trust: 'public' }));
  assert.equal(fired.fired, 1);
  assert.match(calls[0]!.url, /github%3Aacme%2Fwidgets%2342/);
});

test('queued pending triggers expire after 6 hours instead of retrying forever', async () => {
  let status = 409;
  const sent: string[] = [];
  clock = new Date('2026-12-12T00:00:00Z');
  const { svc } = h.start({
    now: () => clock,
    fetch: (async (url: string) => {
      if (!url.includes('/invocations')) return jsonRes({}, 404);
      sent.push(url);
      return status === 409 ? new Response('session is mid-run', { status: 409 }) : jsonRes({}, 202);
    }) as typeof fetch,
    jobs: {
      'sdlc/pr-re-review': { agent: 'quack', on: { event: 'github.pr.synchronize' }, whenBusy: 'queue', sessionKey: 'github:{{fullRepo}}#{{number}}', input: 'Re-review {{headSha}}' },
    },
  });
  const out = await svc.dispatchEvent('', ev('github.pr.synchronize', { fullRepo: 'acme/widgets', number: 7, headSha: 'sha1' }, { id: 'github:del-ttl', trust: 'public' }));
  assert.deepEqual([out.queued, sent.length], [1, 1]);

  status = 202;
  clock = new Date('2026-12-12T06:00:01Z');
  await svc.tick();
  assert.equal(sent.length, 1, 'expired queued trigger is dropped without retrying');
});

test('GET /catalog lists core lifecycle events plus mounted extensions emits and triggerActions', async () => {
  const { api } = h.start({
    manifests: [
      {
        name: 'github',
        emits: [{ type: 'github.pr.opened', description: 'PR opened', fields: ['fullRepo', 'number', 'author'] }],
        triggerActions: [{ name: 'merge_pull_request', description: 'Merge an eligible PR', params: ['owner', 'repo', 'number', 'headSha'] }],
      },
    ],
  });
  const res = await api<{ events: Array<{ type: string; source: string }>; actions: Array<{ id: string; app: string; name: string }> }>('GET', '/catalog');
  assert.equal(res.status, 200);
  assert.ok(res.json.events.some((e) => e.type === 'artifact.approved' && e.source === 'core'));
  assert.ok(res.json.events.some((e) => e.type === 'github.pr.opened' && e.source === 'github'));
  assert.deepEqual(res.json.actions.map((a) => a.id), ['github.merge_pull_request']);
});

test('event triggers can target a deterministic action with strict param templating, dedupe, and refusal handling', async () => {
  const invoked: Array<{ action: string; params: Record<string, unknown>; trust: string }> = [];
  let nextResult: { ok: boolean; status?: number; detail?: string } = { ok: true, status: 200 };
  const { svc } = h.start({
    now: () => clock,
    invokeAction: async (action, params, ctx) => (invoked.push({ action, params, trust: ctx.trust }), nextResult),
    jobs: {
      'sdlc/dependabot-auto-merge': {
        action: 'github.merge_pull_request',
        params: { owner: '{{owner}}', repo: '{{repo}}', number: '{{number}}', headSha: '{{headSha}}', method: 'squash' },
        on: { event: 'github.pr.review_submitted', match: { state: 'approved', prAuthor: 'dependabot[bot]' } },
      },
    },
  });

  const prEv = (id: string, number: number, headSha?: string) =>
    ev('github.pr.review_submitted', { owner: 'acme', repo: 'widgets', number, ...(headSha ? { headSha } : {}), state: 'approved', prAuthor: 'dependabot[bot]' }, { id, trust: 'public' });

  assert.equal((await svc.dispatchEvent('', prEv('gh:1', 50))).fired, 0);
  assert.equal(invoked.length, 0);

  assert.equal((await svc.dispatchEvent('', prEv('gh:2', 50, 'a'.repeat(40)))).fired, 1);
  assert.deepEqual(invoked, [{ action: 'github.merge_pull_request', params: { owner: 'acme', repo: 'widgets', number: '50', headSha: 'a'.repeat(40), method: 'squash' }, trust: 'public' }]);
  assert.equal((await svc.dispatchEvent('', prEv('gh:2', 50, 'a'.repeat(40)))).fired, 0);
  assert.equal(invoked.length, 1);

  nextResult = { ok: false, status: 403, detail: 'author not allowed' };
  const refused = await svc.dispatchEvent('', prEv('gh:3', 51, 'b'.repeat(40)));
  assert.deepEqual([refused.dropped, refused.fired], [1, 0]);

  nextResult = { ok: false, status: 502, detail: 'github outage' };
  const outage = await svc.dispatchEvent('', prEv('gh:4', 52, 'c'.repeat(40)));
  assert.deepEqual([outage.fired, outage.dropped], [0, 0]);
  nextResult = { ok: true, status: 200 };
  assert.equal((await svc.dispatchEvent('', prEv('gh:4', 52, 'c'.repeat(40)))).fired, 1, '5xx failure was not recorded so redelivery succeeds');
});

test('automations MCP lists and upserts action triggers without requiring session fields, and time schedules reject templated params', async () => {
  const { api } = start();
  assert.equal((await putSchedule(api, { id: 'cron-action', action: 'github.merge_pull_request', params: { owner: '{{owner}}' }, cron: '0 8 * * *' })).status, 400);
  assert.equal((await putSchedule(api, { id: 'sdlc/auto-merge', action: 'github.merge_pull_request', params: { owner: '{{owner}}' }, on: { event: 'github.pr.review_submitted' } })).status, 201);

  const callMcp = async (name: string, args: Record<string, unknown> = {}) =>
    (await api<ApiJson>('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json.result!.content[0]!.text;

  const listed = await callMcp('automations_list');
  assert.match(listed, /sdlc\/auto-merge \| action=github\.merge_pull_request \| on="github\.pr\.review_submitted"/);
  assert.doesNotMatch(listed, /agent=undefined|session=undefined/);

  const upserted = await callMcp('automations_upsert', { id: 'mcp/auto-merge', action: 'github.merge_pull_request', params: { owner: '{{owner}}' }, on: { event: 'github.pr.review_submitted' } });
  assert.match(upserted, /Created automation "mcp\/auto-merge"/);
});

test('session event triggers skip unresolved dedupeKey/roundKey templates, omit Bearer undefined on retention DELETE, and stop() drains in-flight dispatch', async () => {
  const deleteAuths: Array<string | undefined> = [];
  let releaseDispatch!: () => void;
  const { svc, stop } = h.start({
    retentionSweep: true,
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: (async (url: string, init?: RequestInit) => {
      if (url.includes('/sessions?')) return jsonRes({ sessions: [{ key: 's:old', agent: 'quack', lastActivity: '2026-01-01T00:00:00Z' }] });
      if (url.includes('/agents/')) return jsonRes({ definition: { retention: { idleDays: 30 } } });
      if (init?.method === 'DELETE') {
        deleteAuths.push((init.headers as Record<string, string> | undefined)?.authorization);
        return jsonRes({}, 204);
      }
      if (url.includes('s%3A2')) await new Promise<void>((r) => { releaseDispatch = r; });
      return jsonRes({}, 202);
    }) as typeof fetch,
    jobs: {
      'strict-dedupe': { agent: 'quack', on: { event: 'custom.ping', when: { maxRounds: 2, roundKey: 'r:{{missingField}}' } }, sessionKey: 's:1', dedupeKey: 'd:{{missingField}}', input: 'hi' },
      'in-flight': { agent: 'quack', on: { event: 'custom.slow' }, sessionKey: 's:2', input: 'slow' },
    },
  });

  await svc.tick();
  assert.deepEqual(deleteAuths, [undefined]);
  assert.equal((await svc.dispatchEvent('', ev('custom.ping', {}, { id: 'e-1' }))).fired, 0);

  const pending = svc.dispatchEvent('', ev('custom.slow', {}, { seq: 2, id: 'e-2', at: 2 }));
  await new Promise((r) => setImmediate(r));
  const stopping = Promise.resolve(stop());
  releaseDispatch();
  const out = await pending;
  await stopping;
  assert.equal(out.fired, 1);
});

test('coalesceKey forwards to session submissions and replaces pending triggers while paused', async () => {
  const sent: Array<{ input: string; coalesceKey?: string; requestId: string }> = [];
  const { svc, api } = h.start({
    now: () => new Date('2026-12-12T00:00:00Z'),
    fetch: (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') sent.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}'));
      return jsonRes({}, 202);
    }) as typeof fetch,
    jobs: {
      'sdlc/pr-mergeability': {
        agent: 'quack',
        on: { event: 'github.pr.mergeability_changed' },
        sessionKey: 'impl:{{fullRepo}}#{{number}}',
        dedupeKey: '{{fullRepo}}#{{number}}:{{state}}',
        coalesceKey: 'mergeability:{{fullRepo}}#{{number}}',
        input: 'state={{state}}',
      },
    },
  });

  await svc.dispatchEvent('', ev('github.pr.mergeability_changed', { fullRepo: 'o/r', number: 7, state: 'checks_failed' }, { id: 'e-1' }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.coalesceKey, 'mergeability:o/r#7');

  // While paused, a newer event with the same coalesceKey replaces the older pending trigger instead of stacking.
  await api('POST', '/pause', { reason: 'maint' });
  await svc.dispatchEvent('', ev('github.pr.mergeability_changed', { fullRepo: 'o/r', number: 7, state: 'conflicting' }, { seq: 2, id: 'e-2', at: 2 }));
  await svc.dispatchEvent('', ev('github.pr.mergeability_changed', { fullRepo: 'o/r', number: 7, state: 'ready' }, { seq: 3, id: 'e-3', at: 3 }));
  await api('POST', '/resume');
  await svc.tick();

  assert.deepEqual(sent.slice(1).map((s) => s.input), ['state=ready']);
});
