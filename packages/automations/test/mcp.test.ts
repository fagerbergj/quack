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
    assert.deepEqual(listed.map((t) => t.name), ['automations_list', 'automations_upsert', 'automations_delete', 'automations_set_paused', 'automations_run_now']);
    assert.equal(listed[0]!.annotations?.readOnlyHint, true);
    assert.equal(listed[1]!.annotations?.destructiveHint, true);
    assert.equal(listed[2]!.annotations?.destructiveHint, true);
    assert.equal(listed[3]!.annotations?.destructiveHint, true);
    assert.equal(listed[4]!.annotations?.destructiveHint, true);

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
    assert.doesNotMatch(tools.find((t) => t.name === 'automations_list')!.description, /Requires person approval/);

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
