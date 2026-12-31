import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpClient, inProcessFetch } from '@quack/sdk';
import { createAutomationsService, automationsSessionExtensions } from '../src/index.ts';

test('automations service exposes /mcp and automationsSessionExtensions marks mutations deferred and gated', async () => {
  const svc = createAutomationsService({
    distributorUrl: 'http://dist.test',
    dbPath: ':memory:',
    now: () => new Date('2026-12-11T08:00:00Z'),
    fetch: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
  });
  try {
    const appFetch = inProcessFetch((req, res) => svc.handle(req, res));
    const client = createMcpClient({ url: 'http://auto.test/mcp', fetch: appFetch });
    const listed = await client.listTools();
    assert.deepEqual(listed.map((t) => t.name), ['automations_list', 'automations_upsert', 'automations_delete', 'automations_set_paused', 'automations_run_now', 'sessions_list', 'sessions_organize']);
    assert.equal(listed[0]!.annotations?.readOnlyHint, true);
    assert.equal(listed[1]!.annotations?.destructiveHint, true);
    assert.equal(listed[2]!.annotations?.destructiveHint, true);
    assert.equal(listed[3]!.annotations?.destructiveHint, true);
    assert.equal(listed[4]!.annotations?.destructiveHint, true);
    assert.equal(listed[5]!.annotations?.readOnlyHint, true);
    assert.equal(listed[6]!.annotations?.destructiveHint, true);

    assert.match((await client.callTool('automations_list', {})).text, /No automations configured/);

    const created = await client.callTool('automations_upsert', {
      id: 'morning',
      agent: 'quack',
      sessionKey: 'home:main',
      input: 'Run daily briefing',
      cron: '0 7 * * *',
      tz: 'America/Chicago',
    });
    assert.equal(created.isError, false);
    assert.match(created.text, /Created automation "morning"/);

    const authHeaders: string[] = [];
    const authFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth) authHeaders.push(auth);
      return appFetch(input, init);
    }) as typeof fetch;

    const [ext] = automationsSessionExtensions({ endpoint: { url: 'http://auto.test', token: 'tok-auto' }, fetch: authFetch });
    const tools = ext!.tools ?? [];
    assert.ok(tools.every((t) => t.deferred === true));
    assert.match(tools.find((t) => t.name === 'automations_upsert')!.description, /Requires person approval/);
    assert.match(tools.find((t) => t.name === 'automations_delete')!.description, /Requires person approval/);
    assert.match(tools.find((t) => t.name === 'automations_set_paused')!.description, /Requires person approval/);
    assert.match(tools.find((t) => t.name === 'automations_run_now')!.description, /Requires person approval/);
    assert.match(tools.find((t) => t.name === 'sessions_organize')!.description, /Requires person approval/);
    assert.doesNotMatch(tools.find((t) => t.name === 'automations_list')!.description, /Requires person approval/);
    assert.doesNotMatch(tools.find((t) => t.name === 'sessions_list')!.description, /Requires person approval/);

    const pausedRes = await client.callTool('automations_set_paused', { paused: true, reason: 'deploy' });
    assert.equal(pausedRes.isError, false);
    assert.match(pausedRes.text, /Automations paused/);

    const listRes = await tools.find((t) => t.name === 'automations_list')!.execute({} as never, {} as never, {} as never);
    const listText = (listRes.output?.[0] as { text?: string } | undefined)?.text ?? '';
    assert.match(listText, /PAUSED.*deploy/);
    assert.match(listText, /morning.*cron="0 7 \* \* \*"/);
    assert.ok(authHeaders.includes('Bearer tok-auto'));

    const resumedRes = await client.callTool('automations_set_paused', { paused: false });
    assert.equal(resumedRes.isError, false);
    assert.match(resumedRes.text, /Automations resumed/);

    const deleted = await client.callTool('automations_delete', { id: 'morning' });
    assert.equal(deleted.isError, false);
    assert.match(deleted.text, /Deleted automation "morning"/);
  } finally {
    await svc.stop();
  }
});

test('automations_run_now MCP tool runs action schedules with param overrides and errors on missing ids or event triggers', async () => {
  const invoked: Array<{ action: string; params: Record<string, unknown> }> = [];
  const svc = createAutomationsService({
    distributorUrl: 'http://dist.test',
    dbPath: ':memory:',
    now: () => new Date('2026-12-11T08:00:00Z'),
    fetch: (async () => new Response('{}', { status: 202 })) as unknown as typeof fetch,
    invokeAction: async (action, params) => {
      invoked.push({ action, params });
      const target = typeof params.repo === 'string' ? params.repo : 'all';
      return { ok: true, status: 200, detail: `dry run: would dispatch 1 repo(s) (${target})` };
    },
  });
  try {
    const client = createMcpClient({ url: 'http://auto.test/mcp', fetch: inProcessFetch((req, res) => svc.handle(req, res)) });
    await client.callTool('automations_upsert', {
      id: 'sdlc/test-audit',
      action: 'github.fanout_repos',
      cron: '0 8 * * 0',
      params: { skill: 'test-audit', sessionPrefix: 'test-audit' },
    });
    await client.callTool('automations_upsert', {
      id: 'sdlc/pr-review',
      agent: 'quack',
      sessionKey: 'github:{{fullRepo}}#{{number}}',
      input: 'review',
      on: { event: 'github.pr.labeled' },
    });

    const ran = await client.callTool('automations_run_now', {
      id: 'sdlc/test-audit',
      params: { repo: 'acme/app', dryRun: true },
    });
    assert.equal(ran.isError, false);
    assert.match(ran.text, /Ran automation "sdlc\/test-audit"/);
    assert.match(ran.text, /dry run: would dispatch 1 repo\(s\) \(acme\/app\)/);
    assert.match(ran.text, /occurrence=manual:2026-12-11T08:00:00\.000Z/);
    assert.deepEqual(invoked, [{ action: 'github.fanout_repos', params: { skill: 'test-audit', sessionPrefix: 'test-audit', repo: 'acme/app', dryRun: true } }]);

    const missing = await client.callTool('automations_run_now', { id: 'nope' });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /no such automation/);

    const eventErr = await client.callTool('automations_run_now', { id: 'sdlc/pr-review' });
    assert.equal(eventErr.isError, true);
    assert.match(eventErr.text, /only scheduled automations/);

    const badParams = await client.callTool('automations_run_now', { id: 'sdlc/test-audit', params: { nested: { x: 1 } } });
    assert.equal(badParams.isError, true);
    assert.match(badParams.text, /must be a string, number, or boolean/);
  } finally {
    await svc.stop();
  }
});

test('sessions_list and sessions_organize MCP tools list compact metadata and validate/apply batch updates', async () => {
  const patches: Array<{ key: string; body: Record<string, unknown> }> = [];
  const listQueries: string[] = [];
  const svc = createAutomationsService({
    distributorUrl: 'http://dist.test',
    dbPath: ':memory:',
    distributorToken: 'admin-tok',
    now: () => new Date('2026-12-11T08:00:00Z'),
    fetch: (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (init?.method === 'PATCH') {
        const key = decodeURIComponent(u.pathname.slice('/sessions/'.length));
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>;
        patches.push({ key, body });
        if (key === 'running:1') return new Response(JSON.stringify({ detail: 'a running session cannot be archived' }), { status: 409 });
        return new Response(JSON.stringify({ key }), { status: 200 });
      }
      if (u.pathname.startsWith('/sessions/')) {
        const key = decodeURIComponent(u.pathname.slice('/sessions/'.length));
        if (key === 'pinned:1') return new Response(JSON.stringify({ key, state: 'idle', pinned: true, pendingAsks: 0, lastActivity: '2026-12-11T07:00:00.000Z' }), { status: 200 });
        if (key === 'routine:1') return new Response(JSON.stringify({ key, state: 'idle', pinned: false, pendingAsks: 0, labels: [{ path: 'quack/routines', source: 'rule' }], lastActivity: '2026-12-11T07:00:00.000Z' }), { status: 200 });
        if (key === 'flaky:1') return new Response(JSON.stringify({ detail: 'db unavailable' }), { status: 503 });
        if (key === 'malformed:1') return new Response('{}', { status: 200 });
        return new Response(JSON.stringify({ key, state: 'idle', pinned: false, pendingAsks: 0, lastActivity: '2026-12-11T07:00:00.000Z' }), { status: 200 });
      }
      listQueries.push(u.search);
      return new Response(JSON.stringify({
        sessions: [
          {
            key: 'impl:acme/app#7', title: 'Fix bug', state: 'idle', group: 'Backend', pinned: true,
            snoozedUntil: '2026-12-12T00:00:00.000Z', ticket: { ref: 'github.issue:acme/app#7', url: 'https://github.com/acme/app/issues/7' },
            expectedDeliverables: [{ kind: 'github.pr', ref: 'acme/app#7', status: 'open' }],
            labels: [{ path: 'app/issues', source: 'rule', rule: 'key' }],
            labelSuggestions: [{ path: 'app/prs', reason: 'mentions PR' }],
            pendingAsks: 0, lastActivity: '2026-12-11T07:00:00.000Z',
            cost: { currencyCode: 'USD', amountMicros: '100' }, tokens: { input: 10 },
          },
        ],
        nextPageToken: 'tok-next',
      }), { status: 200 });
    }) as typeof fetch,
  });
  try {
    const client = createMcpClient({ url: 'http://auto.test/mcp', fetch: inProcessFetch((req, res) => svc.handle(req, res)) });

    const listed = await client.callTool('sessions_list', { q: 'pinned:true', limit: 25 });
    assert.equal(listed.isError, false);
    assert.equal(listQueries[0], '?pageSize=25&q=pinned%3Atrue');
    const parsedList = JSON.parse(listed.text) as { sessions: Array<Record<string, unknown>>; hasMore?: boolean };
    assert.equal(parsedList.hasMore, true);
    assert.deepEqual(parsedList.sessions, [{
      key: 'impl:acme/app#7', title: 'Fix bug', state: 'idle', group: 'Backend', pinned: true,
      snoozedUntil: '2026-12-12T00:00:00.000Z', ticket: { ref: 'github.issue:acme/app#7', url: 'https://github.com/acme/app/issues/7' },
      expectedDeliverables: [{ kind: 'github.pr', ref: 'acme/app#7', status: 'open' }],
      labels: [{ path: 'app/issues', source: 'rule', rule: 'key' }],
      labelSuggestions: [{ path: 'app/prs', reason: 'mentions PR' }],
      pendingAsks: 0, lastActivity: '2026-12-11T07:00:00.000Z',
    }]);

    assert.equal((await client.callTool('sessions_list', { limit: 101 })).isError, true);

    // Up-front validation rejects bad batch without issuing any PATCH calls.
    for (const bad of [
      { updates: [] },
      { updates: Array.from({ length: 51 }, (_, i) => ({ key: `s:${i}`, pinned: true })) },
      { updates: [{ key: 'ok:1', archive: true, unarchive: true }] },
      { updates: [{ key: 'ok:1', group: 'x'.repeat(61) }] },
      { updates: [{ key: 'ok:1', snoozedUntil: 'not-iso' }] },
      { updates: [{ key: 'ok:1', labels: ['bad label!'] }] },
      { updates: [{ key: 'ok:1', expectedDeliverables: [{ kind: 'github.pr', url: 'javascript:alert(1)' }] }] },
      { updates: [{ key: 'ok:1', unknownField: 1 }] },
    ]) {
      const res = await client.callTool('sessions_organize', bad);
      assert.equal(res.isError, true, JSON.stringify(bad));
    }
    assert.equal(patches.length, 0);

    // Mixed batch: applied, skipped (including standing/pinned archive protection), and server-side error.
    const org = await client.callTool('sessions_organize', {
      updates: [
        { key: 'impl:acme/app#7', group: 'Web UI', pinned: true, ticket: { ref: 'github.issue:acme/app#7' }, expectedDeliverables: ['github.pr', { kind: 'github.issue', ref: 'acme/app#7', url: 'https://github.com/acme/app/issues/7', status: 'open' }], labels: ['app/issues'] },
        { key: 'done:1', archive: true },
        { key: 'revive:1', unarchive: true },
        { key: 'noop:1' },
        { key: 'home:main', archive: true },
        { key: 'pinned:1', archive: true },
        { key: 'routine:1', archive: true },
        { key: 'promoting:1', labels: ['quack/routines/daily'], archive: true },
        { key: 'flaky:1', archive: true },
        { key: 'malformed:1', archive: true },
        { key: 'running:1', archive: true },
      ],
    });
    assert.equal(org.isError, false);
    assert.match(org.text, /3 applied, 7 skipped, 1 error/);
    assert.match(org.text, /noop:1: skipped/);
    assert.match(org.text, /home:main: skipped \(protected standing session\)/);
    assert.match(org.text, /pinned:1: skipped \(pinned session\)/);
    assert.match(org.text, /routine:1: skipped \(protected routine session\)/);
    assert.match(org.text, /promoting:1: skipped \(protected routine session\)/);
    assert.match(org.text, /flaky:1: skipped \(unable to verify session state\)/);
    assert.match(org.text, /malformed:1: skipped \(unable to verify session state\)/);
    assert.match(org.text, /running:1: error \(409:/);
    assert.deepEqual(patches, [
      { key: 'impl:acme/app#7', body: { group: 'Web UI', pinned: true, ticket: { ref: 'github.issue:acme/app#7' }, expectedDeliverables: ['github.pr', { kind: 'github.issue', ref: 'acme/app#7', url: 'https://github.com/acme/app/issues/7', status: 'open' }], labels: ['app/issues'] } },
      { key: 'done:1', body: { state: 'archived' } },
      { key: 'revive:1', body: { state: 'stopped' } },
      { key: 'running:1', body: { state: 'archived' } },
    ]);
  } finally {
    await svc.stop();
  }
});
