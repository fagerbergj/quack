import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpClient, inProcessFetch } from '@quack/sdk';
import { createSleeperService, sleeperSessionExtensions, type SleeperClient } from '../src/index.ts';

test('sleeper service exposes /mcp for league info, snapshots, and on-demand job runs', async () => {
  const submitted: string[] = [];
  const client: SleeperClient = {
    state: async () => ({ season: '2026', week: 14, season_type: 'regular' }),
    league: async () => ({ league_id: 'lg-1', name: 'Test League', season: '2026', roster_positions: ['QB'], scoring_settings: {}, settings: {} }),
    rosters: async () => [],
    users: async () => [],
    matchups: async () => [],
    transactions: async () => [],
    drafts: async () => [],
    draftPicks: async () => [],
    tradedPicks: async () => [],
    players: async () => ({}),
    trending: async () => [],
  } as unknown as SleeperClient;

  const svc = createSleeperService({
    dbPath: ':memory:',
    client,
    league: 'lg-1',
    owner: 'user-1',
    distributorUrl: 'http://dist.test',
    automations: {
      url: 'http://auto.test/',
      fetch: (async () => new Response(JSON.stringify({ automations: [{ id: 'sleeper/lineup/lg-1/sun', nextRun: '2026-12-13T17:00:00Z' }] }), { status: 200 })) as unknown as typeof fetch,
    },
    fetch: (async (input: RequestInfo | URL) => {
      submitted.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return new Response(JSON.stringify({ status: 'accepted' }), { status: 202 });
    }) as unknown as typeof fetch,
  });

  try {
    const appFetch = inProcessFetch((req, res) => svc.handle(req, res));
    const mcp = createMcpClient({ url: 'http://sleeper.test/mcp', fetch: appFetch });
    const listed = await mcp.listTools();
    assert.deepEqual(listed.map((t) => t.name), ['sleeper_info', 'sleeper_snapshots', 'sleeper_run_job']);
    assert.equal(listed[2]!.annotations?.destructiveHint, true);

    const [ext] = sleeperSessionExtensions({ endpoint: { url: 'http://sleeper.test', token: 'tok-slp' }, fetch: appFetch });
    const tools = ext!.tools ?? [];
    assert.ok(tools.every((t) => t.deferred === true));
    assert.match(tools.find((t) => t.name === 'sleeper_run_job')!.description, /Requires person approval/);
    assert.doesNotMatch(tools.find((t) => t.name === 'sleeper_info')!.description, /Requires person approval/);

    const info = await tools.find((t) => t.name === 'sleeper_info')!.execute({} as never, {} as never, {} as never);
    assert.match(JSON.stringify(info.output), /lg-1.*week=14/);
    assert.match(JSON.stringify(info.output), /lineup: 2026-12-13T17:00:00Z/);

    const snaps = await tools.find((t) => t.name === 'sleeper_snapshots')!.execute({} as never, {} as never, {} as never);
    assert.match(JSON.stringify(snaps.output), /No snapshots recorded yet/);

    const run = await mcp.callTool('sleeper_run_job', { job: 'lineup', week: 14 });
    assert.equal(run.isError, false);
    assert.match(run.text, /Started Sleeper lineup job/);
    assert.equal(submitted.length, 1);
  } finally {
    await svc.stop();
  }
});
