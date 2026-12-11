import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpClient, inProcessFetch } from '@quack/sdk';
import { createSchedulesService, schedulesSessionExtensions } from '../src/index.ts';

test('schedules service exposes /mcp and schedulesSessionExtensions marks mutations deferred and gated', async () => {
  const svc = createSchedulesService({
    distributorUrl: 'http://dist.test',
    dbPath: ':memory:',
    now: () => new Date('2026-12-11T08:00:00Z'),
    fetch: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
  });
  try {
    const appFetch = inProcessFetch((req, res) => svc.handle(req, res));
    const client = createMcpClient({ url: 'http://sched.test/mcp', fetch: appFetch });
    const listed = await client.listTools();
    assert.deepEqual(listed.map((t) => t.name), ['schedules_list', 'schedules_upsert', 'schedules_delete']);
    assert.equal(listed[0]!.annotations?.readOnlyHint, true);
    assert.equal(listed[1]!.annotations?.destructiveHint, true);
    assert.equal(listed[2]!.annotations?.destructiveHint, true);

    assert.match((await client.callTool('schedules_list', {})).text, /No schedules configured/);

    const created = await client.callTool('schedules_upsert', {
      id: 'morning',
      agent: 'quack',
      sessionKey: 'home:main',
      input: 'Run daily briefing',
      cron: '0 7 * * *',
      tz: 'America/Chicago',
    });
    assert.equal(created.isError, false);
    assert.match(created.text, /Created schedule "morning"/);

    const authHeaders: string[] = [];
    const authFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth) authHeaders.push(auth);
      return appFetch(input, init);
    }) as typeof fetch;

    const [ext] = schedulesSessionExtensions({ endpoint: { url: 'http://sched.test', token: 'tok-sched' }, fetch: authFetch });
    const tools = ext!.tools ?? [];
    assert.ok(tools.every((t) => t.deferred === true));
    assert.match(tools.find((t) => t.name === 'schedules_upsert')!.description, /Requires person approval/);
    assert.match(tools.find((t) => t.name === 'schedules_delete')!.description, /Requires person approval/);
    assert.doesNotMatch(tools.find((t) => t.name === 'schedules_list')!.description, /Requires person approval/);

    const listRes = await tools.find((t) => t.name === 'schedules_list')!.execute({} as never, {} as never, {} as never);
    const listText = (listRes.output?.[0] as { text?: string } | undefined)?.text ?? '';
    assert.match(listText, /morning.*cron="0 7 \* \* \*"/);
    assert.ok(authHeaders.includes('Bearer tok-sched'));

    const deleted = await client.callTool('schedules_delete', { id: 'morning' });
    assert.equal(deleted.isError, false);
    assert.match(deleted.text, /Deleted schedule "morning"/);
  } finally {
    await svc.stop();
  }
});
