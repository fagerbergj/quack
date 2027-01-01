import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { createMcpClient, inProcessFetch, type DomainEvent } from '@quack/sdk';
import { appClient, jsonRes, makeAppContext } from '@quack/sdk/testing';
import {
  buildTriagePrompt,
  createSentryApp,
  createSentryClient,
  extractEventDetail,
  manifest,
  parseProjectRepos,
  resolveProjectRepo,
  rewritePermalink,
  SENTRY_TOOL_INFOS,
  sentrySessionExtensions,
  sentrySessionKey,
  sentrySettingsProblems,
  UNCONFIGURED_MESSAGE,
} from '../src/index.ts';

const DEFAULT_ENV = {
  SENTRY_URL: 'http://glitchtip:8000',
  SENTRY_ORG: 'jason',
  SENTRY_PUBLIC_URL: 'http://jason-server:3009',
  SENTRY_API_TOKEN: 'gt_token_secret',
  SENTRY_WEBHOOK_SECRET: 'whsec_test_secret_123',
};

const SAMPLE_PROJECTS = [
  { id: '1', slug: 'quack-backend', name: 'Quack Backend', platform: 'node' },
  { id: '2', slug: 'quack-web', name: 'Quack Web', platform: 'javascript-react' },
];

const SAMPLE_ISSUE = {
  id: '42',
  shortId: 'QUACK-BACKEND-1A',
  title: 'TypeError: Cannot read properties of undefined (reading "id")',
  culprit: 'packages/distributor/src/apps.ts in appsGateway',
  level: 'error',
  status: 'unresolved',
  count: '17',
  userCount: 3,
  firstSeen: '2026-12-30T10:00:00Z',
  lastSeen: '2026-12-31T15:30:00Z',
  permalink: 'http://glitchtip:8000/jason/issues/42/',
  project: { id: '1', slug: 'quack-backend', name: 'Quack Backend' },
  type: 'error',
  metadata: { type: 'TypeError', value: 'Cannot read properties of undefined (reading "id")' },
};

const SAMPLE_EVENT = {
  eventID: 'evt-9001',
  dateCreated: '2026-12-31T15:30:00Z',
  message: 'Cannot read properties of undefined',
  release: { version: 'quack@1.4.2' },
  tags: [
    { key: 'environment', value: 'production' },
    { key: 'runtime', value: 'node 26' },
  ],
  entries: [
    {
      type: 'request',
      data: { url: 'http://jason-server:8080/apps/sentry/overview' },
    },
    {
      type: 'exception',
      data: {
        values: [
          {
            type: 'TypeError',
            value: 'Cannot read properties of undefined (reading "id")',
            stacktrace: {
              frames: [
                { filename: 'node:internal/http', function: 'emit', lineNo: 120, inApp: false },
                {
                  filename: 'packages/distributor/src/apps.ts',
                  function: 'appsGateway',
                  lineNo: 34,
                  colNo: 12,
                  inApp: true,
                  contextLine: '  const id = app.id;',
                },
              ],
            },
          },
        ],
      },
    },
    {
      type: 'breadcrumbs',
      data: {
        values: [
          { timestamp: '2026-12-31T15:29:58Z', type: 'http', category: 'http', level: 'info', message: 'GET /apps/sentry/overview' },
          { timestamp: '2026-12-31T15:29:59Z', type: 'default', category: 'console', level: 'warning', message: 'Retrying upstream request' },
        ],
      },
    },
  ],
};

type UpstreamCall = { method: string; path: string; search: string; body: unknown; auth: string | null };

function createMockSentryFetch(
  overrides: Partial<Record<string, (call: UpstreamCall) => Response | Promise<Response>>> = {},
) {
  const calls: UpstreamCall[] = [];
  const doFetch: typeof fetch = async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    const rawBody = req.body ? await req.text() : '';
    const body = rawBody ? JSON.parse(rawBody) : undefined;
    const call: UpstreamCall = {
      method: req.method,
      path: url.pathname,
      search: url.search,
      body,
      auth: req.headers.get('authorization'),
    };
    calls.push(call);
    const routeKey = `${req.method} ${url.pathname}`;
    const override = overrides[routeKey] ?? overrides[url.pathname];
    if (override) return override(call);
    if (req.method === 'GET' && url.pathname === '/api/0/organizations/jason/projects/') {
      return jsonRes(SAMPLE_PROJECTS);
    }
    if (req.method === 'GET' && (url.pathname === '/api/0/organizations/jason/issues/' || url.pathname === '/api/0/projects/jason/quack-backend/issues/')) {
      return jsonRes([SAMPLE_ISSUE]);
    }
    if (req.method === 'GET' && url.pathname === '/api/0/issues/42/') {
      return jsonRes(SAMPLE_ISSUE);
    }
    if (req.method === 'PUT' && url.pathname === '/api/0/issues/42/') {
      const patch = (body ?? {}) as { status?: string };
      return jsonRes({ ...SAMPLE_ISSUE, status: patch.status ?? SAMPLE_ISSUE.status });
    }
    if (req.method === 'GET' && url.pathname === '/api/0/issues/42/events/latest/') {
      return jsonRes(SAMPLE_EVENT);
    }
    return jsonRes({ detail: `Unhandled ${req.method} ${url.pathname}` }, 404);
  };
  return { doFetch, calls };
}

describe('@quack/sentry helpers and manifest', () => {
  it('declares private manifest, configSchema, emits, and validates settings', () => {
    assert.equal(manifest.name, 'sentry');
    assert.equal(manifest.trust, undefined, 'sentry extension must stay private (default trust)');
    const keys = manifest.configSchema?.map((f) => f.key);
    assert.deepEqual(keys, ['url', 'org', 'publicUrl', 'projectRepos', 'apiToken', 'webhookSecret']);
    assert.equal(manifest.emits?.[0]?.type, 'sentry.issue.alert');
    assert.ok(manifest.emits?.[0]?.fields?.includes('stacktrace'));

    assert.deepEqual(sentrySettingsProblems(undefined), []);
    assert.deepEqual(sentrySettingsProblems({ url: 'http://glitchtip:8000', org: 'jason', publicUrl: 'http://jason-server:3009', projectRepos: 'a=o/r' }), []);
    assert.ok(sentrySettingsProblems('bad').length > 0);
    assert.ok(sentrySettingsProblems({ url: 'ftp://bad', org: '   ', publicUrl: 'not-a-url', projectRepos: 123 }).length === 4);
  });

  it('parses projectRepos, rewrites internal permalinks, and extracts Sentry/GlitchTip events', () => {
    const repos = parseProjectRepos('quack-backend=fagerbergj/quack, quack-web=fagerbergj/quack\nhomelab=fagerbergj/home-server');
    assert.equal(resolveProjectRepo(repos, 'QUACK-BACKEND'), 'fagerbergj/quack');
    assert.equal(resolveProjectRepo(repos, 'missing', 'Homelab'), 'fagerbergj/home-server');
    assert.equal(resolveProjectRepo(repos, 'unknown'), undefined);

    assert.equal(
      rewritePermalink('http://glitchtip:8000/jason/issues/42/?referrer=alert', 'http://glitchtip:8000', 'http://jason-server:3009'),
      'http://jason-server:3009/jason/issues/42/?referrer=alert',
    );
    assert.equal(
      rewritePermalink('https://sentry.io/organizations/acme/issues/9/', 'http://glitchtip:8000', 'http://jason-server:3009'),
      'https://sentry.io/organizations/acme/issues/9/',
    );

    const detail = extractEventDetail({
      event_id: 'e2',
      environment: 'staging',
      release: 'v2.0.0',
      tags: [['browser', 'Firefox']],
      exception: {
        values: [
          {
            type: 'ReferenceError',
            value: 'x is not defined',
            stacktrace: {
              frames: [
                { filename: 'app.ts', function: 'run', lineno: 10, colno: 4, in_app: true, context: [[9, 'a'], [10, '  return x;']] },
              ],
            },
          },
        ],
      },
      breadcrumbs: {
        values: Array.from({ length: 25 }, (_, i) => ({ category: 'ui', message: `step ${i}` })),
      },
    });
    assert.equal(detail.eventId, 'e2');
    assert.equal(detail.exceptionType, 'ReferenceError');
    assert.equal(detail.frames[0]?.lineNo, 10);
    assert.equal(detail.frames[0]?.contextLine, '  return x;');
    assert.equal(detail.breadcrumbs.length, 20, 'breadcrumbs capped at 20');
    assert.equal(detail.breadcrumbs[0]?.message, 'step 5');
    assert.equal(sentrySessionKey('Quack Backend', '42'), 'sentry:quack-backend#42');
  });
});

describe('@quack/sentry client', () => {
  it('lists projects/issues, rewrites permalinks, and falls back when /events/latest/ returns 404', async () => {
    const { doFetch, calls } = createMockSentryFetch({
      'GET /api/0/issues/42/events/latest/': () => jsonRes({ detail: 'Not found' }, 404),
      'GET /api/0/issues/42/events/': () => jsonRes([SAMPLE_EVENT]),
    });
    const client = createSentryClient({
      baseUrl: 'http://glitchtip:8000',
      publicUrl: 'http://jason-server:3009',
      apiToken: 'tok-1',
      fetch: doFetch,
    });

    const projects = await client.listProjects('jason');
    assert.equal(projects.length, 2);
    assert.equal(calls[0]?.auth, 'Bearer tok-1');

    const orgIssues = await client.listIssues('jason', { status: 'unresolved', query: 'TypeError', limit: 10 });
    assert.equal(orgIssues[0]?.permalink, 'http://jason-server:3009/jason/issues/42/');
    assert.match(calls[1]!.search, /limit=10/);
    assert.match(calls[1]!.search, /query=is%3Aunresolved\+TypeError/);

    await client.listIssues('jason', { project: 'quack-backend', status: 'all' });
    assert.equal(calls[2]?.path, '/api/0/projects/jason/quack-backend/issues/');
    assert.equal(calls[2]?.search, '?limit=25&query=');

    const latest = await client.getLatestEvent('42');
    assert.equal(latest?.eventId, 'evt-9001');
    assert.equal(latest?.release, 'quack@1.4.2');
    assert.equal(latest?.environment, 'production');
    assert.equal(latest?.frames.length, 2);
    assert.equal(latest?.frames[1]?.inApp, true);
    assert.equal(latest?.frames[1]?.contextLine, '  const id = app.id;');
  });

  it('updates issue status via PUT /api/0/issues/:id/', async () => {
    const { doFetch, calls } = createMockSentryFetch();
    const client = createSentryClient({ baseUrl: 'http://glitchtip:8000', apiToken: 'tok-1', fetch: doFetch });
    const updated = await client.updateIssue('42', { status: 'resolved' });
    assert.equal(updated.status, 'resolved');
    assert.equal(calls[0]?.method, 'PUT');
    assert.deepEqual(calls[0]?.body, { status: 'resolved' });
  });
});

describe('@quack/sentry app routes, triage, webhooks, and MCP tools', () => {
  it('returns unconfigured overview and 503 on operations when env/settings are missing', async () => {
    const app = createSentryApp(makeAppContext({ env: {} }));
    const api = appClient(app);

    const ov = await api.get<{ configured: boolean; message: string }>('/overview');
    assert.equal(ov.status, 200);
    assert.deepEqual(ov.json, { configured: false, message: UNCONFIGURED_MESSAGE });

    const issues = await api.get('/issues');
    assert.equal(issues.status, 503);

    const wh = await api.post('/webhook', { text: 'alert' });
    assert.equal(wh.status, 503);
  });

  it('serves overview, filtered issues, issue detail, status PATCH, and idempotent triage sessions', async () => {
    const { doFetch } = createMockSentryFetch();
    const sessions = new Map<string, { key: string; state: string }>();
    const invocations: Array<{ url: string; body: Record<string, unknown> }> = [];

    const distributorFetch: typeof fetch = async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname.startsWith('/sessions/')) {
        const key = decodeURIComponent(url.pathname.slice('/sessions/'.length));
        const existing = sessions.get(key);
        return existing ? jsonRes(existing) : jsonRes({ error: 'not found' }, 404);
      }
      if (req.method === 'POST' && url.pathname.endsWith('/invocations')) {
        const body = JSON.parse(await req.text()) as Record<string, unknown>;
        const key = decodeURIComponent(url.pathname.slice('/sessions/'.length, -'/invocations'.length));
        invocations.push({ url: url.pathname + url.search, body });
        sessions.set(key, { key, state: 'running' });
        return jsonRes({ submissionId: 'sub-1', status: 'placed' }, 202);
      }
      return jsonRes({ error: 'not found' }, 404);
    };

    let nowMs = 1_700_000_000_000;
    const app = createSentryApp(
      makeAppContext({
        env: DEFAULT_ENV,
        settings: { projectRepos: 'quack-backend=fagerbergj/quack' },
        distributorUrl: 'http://distributor',
        fetch: distributorFetch,
      }),
      { fetch: doFetch, now: () => nowMs },
    );
    const api = appClient(app);

    const ov = await api.get<{ configured: true; org: string; counts: { unresolved: number; unresolvedHasMore: boolean; projects: number }; projects: Array<{ slug: string; repo?: string }>; issues: Array<{ id: string; repo?: string }> }>('/overview');
    assert.equal(ov.status, 200);
    assert.equal(ov.json.configured, true);
    assert.equal(ov.json.org, 'jason');
    assert.deepEqual(ov.json.counts, { unresolved: 1, unresolvedHasMore: false, projects: 2 });
    assert.equal(ov.json.projects.find((p) => p.slug === 'quack-backend')?.repo, 'fagerbergj/quack');
    assert.equal(ov.json.issues[0]?.repo, 'fagerbergj/quack');

    const detail = await api.get<{ issue: { id: string; permalink: string }; latestEvent?: { exceptionType?: string }; repo?: string }>('/issues/42');
    assert.equal(detail.status, 200);
    assert.equal(detail.json.repo, 'fagerbergj/quack');
    assert.equal(detail.json.issue.permalink, 'http://jason-server:3009/jason/issues/42/');
    assert.equal(detail.json.latestEvent?.exceptionType, 'TypeError');

    const badPatch = await api.patch('/issues/42', { status: 'bogus' });
    assert.equal(badPatch.status, 422);

    const patch = await api.patch<{ status: string; repo?: string }>('/issues/42', { status: 'ignored' });
    assert.equal(patch.status, 200);
    assert.equal(patch.json.status, 'ignored');
    assert.equal(patch.json.repo, 'fagerbergj/quack');

    // First triage creates session with structured prompt including repo and stacktrace.
    const triage1 = await api.post<{ sessionKey: string; created: boolean }>('/issues/42/triage');
    assert.equal(triage1.status, 200);
    assert.deepEqual(triage1.json, { sessionKey: 'sentry:quack-backend#42', created: true });
    assert.equal(invocations.length, 1);
    assert.match(invocations[0]!.url, /agent=quack&trust=private/);
    assert.match(String(invocations[0]!.body.input), /Repository: fagerbergj\/quack/);
    assert.match(String(invocations[0]!.body.input), /appsGateway/);
    assert.match(buildTriagePrompt({ issue: { ...SAMPLE_ISSUE, count: 17, permalink: 'http://jason-server:3009/jason/issues/42/' }, repo: 'fagerbergj/quack' }), /fagerbergj\/quack/);

    // Second triage while session exists returns existing without re-submitting.
    const triage2 = await api.post<{ sessionKey: string; created: boolean }>('/issues/42/triage');
    assert.equal(triage2.status, 200);
    assert.deepEqual(triage2.json, { sessionKey: 'sentry:quack-backend#42', created: false });
    assert.equal(invocations.length, 1);

    // If the session was archived, triage starts a new run.
    sessions.set('sentry:quack-backend#42', { key: 'sentry:quack-backend#42', state: 'archived' });
    nowMs += 5000;
    const triage3 = await api.post<{ sessionKey: string; created: boolean }>('/issues/42/triage');
    assert.deepEqual(triage3.json, { sessionKey: 'sentry:quack-backend#42', created: true });
    assert.equal(invocations.length, 2);
  });

  it('authenticates GlitchTip and Sentry webhooks, enriches, deduplicates bursts, and tolerates enrichment failures', async () => {
    const emitted: DomainEvent[] = [];
    let nowMs = 1_700_000_000_000;
    let failUpstream = false;
    const { doFetch } = createMockSentryFetch({
      'GET /api/0/issues/42/': () => (failUpstream ? jsonRes({ detail: 'down' }, 500) : jsonRes(SAMPLE_ISSUE)),
      'GET /api/0/issues/42/events/latest/': () => (failUpstream ? jsonRes({ detail: 'down' }, 500) : jsonRes(SAMPLE_EVENT)),
    });

    const app = createSentryApp(
      makeAppContext({
        env: DEFAULT_ENV,
        settings: { projectRepos: 'quack-backend=fagerbergj/quack, quack-web=fagerbergj/quack' },
        emit: (ev) => emitted.push(ev),
      }),
      { fetch: doFetch, now: () => nowMs, webhookCooldownMs: 600_000 },
    );
    const dispatch = inProcessFetch((req, res) => app.handle(req, res));

    const glitchtipPayload = {
      text: 'GlitchTip Alert: Error in Quack Backend',
      attachments: [
        {
          title: 'TypeError: Cannot read properties of undefined',
          title_link: 'http://glitchtip:8000/jason/issues/42/',
          text: 'appsGateway',
          fields: [
            { title: 'Project', value: 'quack-backend' },
            { title: 'Environment', value: 'production' },
            { title: 'Release', value: 'quack@1.4.2' },
          ],
        },
      ],
    };

    // Unauthenticated rejected with 401.
    const unauth = await dispatch('http://sentry/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(glitchtipPayload),
    });
    assert.equal(unauth.status, 401);

    // GlitchTip authenticates with ?token=<secret> and enriches + maps repo.
    const ok1 = await dispatch(`http://sentry/webhook?token=${DEFAULT_ENV.SENTRY_WEBHOOK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(glitchtipPayload),
    });
    assert.equal(ok1.status, 200);
    assert.deepEqual(await ok1.json(), { ok: true, action: 'emitted', issueId: '42' });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.type, 'sentry.issue.alert');
    assert.equal(emitted[0]?.data.issueId, '42');
    assert.equal(emitted[0]?.data.shortId, 'QUACK-BACKEND-1A');
    assert.equal(emitted[0]?.data.repo, 'fagerbergj/quack');
    assert.equal(emitted[0]?.data.permalink, 'http://jason-server:3009/jason/issues/42/');
    assert.match(String(emitted[0]?.data.stacktrace), /appsGateway/);

    // Burst within 10-minute cooldown deduplicates without emitting.
    nowMs += 60_000;
    const dedup = await dispatch('http://sentry/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': DEFAULT_ENV.SENTRY_WEBHOOK_SECRET },
      body: JSON.stringify(glitchtipPayload),
    });
    assert.deepEqual(await dedup.json(), { ok: true, action: 'deduplicated', issueId: '42' });
    assert.equal(emitted.length, 1);

    // After cooldown expires, enrichment failure still emits webhook fields cleanly.
    nowMs += 600_000;
    failUpstream = true;
    const ok2 = await dispatch('http://sentry/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${DEFAULT_ENV.SENTRY_WEBHOOK_SECRET}` },
      body: JSON.stringify(glitchtipPayload),
    });
    assert.equal(ok2.status, 200);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1]?.data.repo, 'fagerbergj/quack');
    assert.equal(emitted[1]?.data.permalink, 'http://jason-server:3009/jason/issues/42/');

    // Upstream Sentry Integration webhook authenticated via HMAC-SHA256 `sentry-hook-signature`.
    const sentryBody = JSON.stringify({
      action: 'created',
      data: {
        issue: {
          id: '99',
          shortId: 'QUACK-WEB-9',
          title: 'ChunkLoadError: Loading chunk 4 failed',
          culprit: 'src/App.tsx',
          level: 'error',
          status: 'unresolved',
          count: 5,
          permalink: 'https://sentry.io/organizations/jason/issues/99/',
          project: { id: '2', slug: 'quack-web', name: 'Quack Web' },
        },
      },
    });
    const hmac = createHmac('sha256', DEFAULT_ENV.SENTRY_WEBHOOK_SECRET).update(sentryBody).digest('hex');
    const sentryRes = await dispatch('http://sentry/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sentry-hook-signature': hmac },
      body: sentryBody,
    });
    assert.equal(sentryRes.status, 200);
    assert.equal(emitted.length, 3);
    assert.equal(emitted[2]?.data.issueId, '99');
    assert.equal(emitted[2]?.data.repo, 'fagerbergj/quack');

    // Resolved and archived Sentry actions are ignored cleanly.
    for (const action of ['resolved', 'archived']) {
      const ignoredBody = JSON.stringify({ action, data: { issue: { id: '99', title: 'Closed' } } });
      const ignoredHmac = createHmac('sha256', DEFAULT_ENV.SENTRY_WEBHOOK_SECRET).update(ignoredBody).digest('hex');
      const ignoredRes = await dispatch('http://sentry/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'sentry-hook-signature': ignoredHmac },
        body: ignoredBody,
      });
      assert.deepEqual(await ignoredRes.json(), { ok: true, action: 'ignored' }, action);
    }
    assert.equal(emitted.length, 3);

    // Legacy Sentry alert webhook format.
    const legacyRes = await dispatch(`http://sentry/webhook?token=${DEFAULT_ENV.SENTRY_WEBHOOK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: '105',
        project: 'quack-backend',
        project_name: 'Quack Backend',
        culprit: 'worker.ts',
        message: 'Unhandled rejection in worker',
        level: 'fatal',
        url: 'http://glitchtip:8000/jason/issues/105/',
        event: {
          environment: 'prod',
          release: '1.5.0',
        },
      }),
    });
    assert.equal(legacyRes.status, 200);
    assert.equal(emitted.length, 4);
    assert.equal(emitted[3]?.data.issueId, '105');
    assert.equal(emitted[3]?.data.level, 'fatal');
    assert.equal(emitted[3]?.data.environment, 'prod');
    assert.equal(emitted[3]?.data.release, '1.5.0');

    await app.stop?.();
  });

  it('reports unresolvedHasMore and caps overview issues at 50 when 100 unresolved issues exist, and bounds webhook seenAt map', async () => {
    const hundredIssues = Array.from({ length: 100 }, (_, i) => ({
      ...SAMPLE_ISSUE,
      id: String(1000 + i),
      shortId: `QUACK-${1000 + i}`,
    }));
    const { doFetch, calls } = createMockSentryFetch({
      'GET /api/0/organizations/jason/issues/': () => jsonRes(hundredIssues),
    });
    const emitted: DomainEvent[] = [];
    let nowMs = 1_700_000_000_000;
    const app = createSentryApp(
      makeAppContext({ env: DEFAULT_ENV, emit: (ev) => emitted.push(ev) }),
      { fetch: doFetch, now: () => nowMs, webhookCooldownMs: 600_000, webhookMaxSeen: 2 },
    );
    const api = appClient(app);

    const ov = await api.get<{ configured: true; counts: { unresolved: number; unresolvedHasMore: boolean; projects: number }; issues: unknown[] }>('/overview');
    assert.equal(ov.status, 200);
    assert.deepEqual(ov.json.counts, { unresolved: 100, unresolvedHasMore: true, projects: 2 });
    assert.equal(ov.json.issues.length, 50);
    assert.match(calls.find((c) => c.path === '/api/0/organizations/jason/issues/')!.search, /limit=100/);

    // Bounded seenAt cache (maxSeen: 2): emitting 201, 202, 203 evicts oldest (201) while keeping 202 & 203.
    const postAlert = (id: string) => api.post(
      `/webhook?token=${DEFAULT_ENV.SENTRY_WEBHOOK_SECRET}`,
      { id, project: 'quack-backend', message: `Error ${id}` },
    );
    assert.equal((await postAlert('201')).json.action, 'emitted');
    nowMs += 1000;
    assert.equal((await postAlert('202')).json.action, 'emitted');
    nowMs += 1000;
    assert.equal((await postAlert('203')).json.action, 'emitted');
    nowMs += 1000;
    assert.equal((await postAlert('203')).json.action, 'deduplicated');
    assert.equal((await postAlert('201')).json.action, 'emitted', 'oldest entry evicted when seenAt hit maxSeen cap');
    assert.equal(emitted.length, 4);
  });

  it('exposes deferred MCP tools and executes all four Sentry tools cleanly', async () => {
    const { doFetch } = createMockSentryFetch();
    const app = createSentryApp(
      makeAppContext({
        env: DEFAULT_ENV,
        settings: { projectRepos: 'quack-backend=fagerbergj/quack' },
      }),
      { fetch: doFetch },
    );

    const mcp = createMcpClient({
      url: 'http://sentry/mcp',
      fetch: inProcessFetch((req, res) => app.handle(req, res)),
    });

    const listed = await mcp.listTools();
    assert.deepEqual(
      listed.map((t) => t.name).sort(),
      ['sentry_get_issue', 'sentry_list_issues', 'sentry_list_projects', 'sentry_update_issue'],
    );
    assert.equal(SENTRY_TOOL_INFOS.length, 4);

    const projects = await mcp.callTool('sentry_list_projects', {});
    assert.equal(projects.isError, false);
    assert.match(projects.text, /fagerbergj\/quack/);

    const issues = await mcp.callTool('sentry_list_issues', { project: 'quack-backend', status: 'unresolved', limit: 5 });
    assert.equal(issues.isError, false);
    assert.match(issues.text, /QUACK-BACKEND-1A/);

    const issue = await mcp.callTool('sentry_get_issue', { issue_id: '42' });
    assert.equal(issue.isError, false);
    assert.match(issue.text, /appsGateway/);

    const updated = await mcp.callTool('sentry_update_issue', { issue_id: '42', status: 'resolved' });
    assert.equal(updated.isError, false);
    assert.match(updated.text, /"status": "resolved"/);

    const badStatus = await mcp.callTool('sentry_update_issue', { issue_id: '42', status: 'nope' });
    assert.equal(badStatus.isError, true);

    const exts = sentrySessionExtensions({ endpoint: { url: 'http://d/apps/sentry', token: 't' } });
    const sessionTools = exts.flatMap((e) => e.tools ?? []);
    assert.equal(sessionTools.length, 4);
    for (const tool of sessionTools) {
      assert.equal(tool.deferred, true, `${tool.name} should default to deferred`);
    }
  });
});
