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
    assert.deepEqual(listed.map((t) => t.name), ['automations_list', 'automations_upsert', 'automations_delete', 'automations_set_paused']);
    assert.equal(listed[0]!.annotations?.readOnlyHint, true);
    assert.equal(listed[1]!.annotations?.destructiveHint, true);
    assert.equal(listed[2]!.annotations?.destructiveHint, true);
    assert.equal(listed[3]!.annotations?.destructiveHint, true);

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
