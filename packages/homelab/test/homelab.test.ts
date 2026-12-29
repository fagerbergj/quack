import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMcpClient, inProcessFetch, type DomainEvent } from '@quack/sdk';
import { appClient, jsonRes, makeAppContext } from '@quack/sdk/testing';
import {
  createHomelabApp,
  HOMELAB_DIGEST_KIND,
  HOMELAB_TOOL_INFOS,
  homelabSessionExtensions,
  homelabSettingsProblems,
  homelabUpdateDigestKind,
  manifest,
  parseEnvironmentKeys,
  UNCONFIGURED_MESSAGE,
} from '../src/index.ts';

type KomodoCall = { path: string; body: Record<string, unknown>; headers: Headers };
type KomodoHandler = (body: Record<string, unknown>, call: KomodoCall) => Response | Promise<Response>;

const DEFAULT_ENV = {
  KOMODO_URL: 'http://komodo-core:9120',
  KOMODO_API_KEY: 'test-api-key',
  KOMODO_API_SECRET: 'test-api-secret',
};

const SECRET_VALUE = 's3cr3t-db-p@ssword-do-not-leak';
const SECOND_SECRET = 'tok_live_never_expose=123';

function defaultKomodoHandlers(): Record<string, KomodoHandler> {
  return {
    '/read/ListServers': () => jsonRes([
      {
        id: 'srv-2',
        name: 'backup-node',
        info: { state: 'NotOk', version: '2.4.0' },
      },
      {
        id: 'srv-1',
        name: 'jason-server',
        info: {
          state: 'Ok',
          version: '2.4.0',
          core_count: 16,
          stats: { cpu_perc: 12.5, load_average: { one: 0.42 }, mem_used_gb: 8.2, mem_total_gb: 64, disk_used_gb: 120, disk_total_gb: 1000 },
        },
      },
    ]),
    '/read/ListStacks': () => jsonRes([
      {
        id: 'stk-2',
        name: 'plex',
        tags: ['media'],
        info: {
          server_id: 'srv-1',
          server_name: 'jason-server',
          state: 'stopped',
          status: 'Exited (0)',
          services: [{ service: 'plex', image: 'plexinc/pms-docker:latest', update_available: false }],
        },
      },
      {
        id: 'stk-1',
        name: 'arr',
        tags: ['media', 'auto'],
        info: {
          server_id: 'srv-1',
          server_name: 'jason-server',
          state: 'running',
          status: 'Up 3 days',
          services: [
            { service: 'radarr', image: 'lscr.io/linuxserver/radarr:latest', update_available: true },
            { service: 'sonarr', image: 'lscr.io/linuxserver/sonarr:latest', update_available: false },
          ],
        },
      },
    ]),
    '/read/ListFullStacks': () => jsonRes([
      {
        _id: { $oid: 'stk-1' },
        name: 'arr',
        config: {
          server_id: 'srv-1',
          project_name: 'arr-proj',
          environment: `DB_PASSWORD=${SECRET_VALUE}\n`,
          auto_update: true,
          poll_for_updates: false,
          auto_update_skip_services: ['postgres'],
          ignore_services: ['init'],
        },
        info: { missing_files: [], latest_services: [] },
      },
      {
        _id: { $oid: 'stk-2' },
        name: 'plex',
        config: {
          server_id: 'srv-1',
          project_name: 'plex-proj',
          auto_update: false,
          poll_for_updates: true,
          auto_update_skip_services: [],
          ignore_services: [],
        },
        info: { missing_files: [], latest_services: [] },
      },
    ]),
    '/read/GetUpdate': (body) => jsonRes({
      _id: { $oid: String(body.id) },
      operation: 'DeployStack',
      status: 'Complete',
      success: true,
    }),
    '/read/GetStack': (body) => jsonRes({
      _id: { $oid: body.stack === 'plex' ? 'stk-2' : String(body.stack) },
      name: body.stack === 'stk-2' || body.stack === 'plex' ? 'plex' : 'arr',
      description: 'Media automation stack',
      config: {
        server_id: 'srv-1',
        project_name: 'arr-proj',
        file_contents: 'services:\n  radarr:\n    image: lscr.io/linuxserver/radarr:latest\n',
        environment: `# Database creds\nDB_PASSWORD=${SECRET_VALUE}\nexport API_TOKEN=${SECOND_SECRET}\n# COMMENTED=ignored\nDB_PASSWORD=dup\nEMPTY_KEY=\n`,
        poll_for_updates: true,
        auto_update: true,
        auto_update_skip_services: ['postgres'],
        ignore_services: ['init'],
      },
      info: {
        missing_files: [],
        latest_services: [{ service_name: 'radarr', image: 'lscr.io/linuxserver/radarr:latest' }],
      },
    }),
    '/read/ListContainers': (body) => {
      const serverName = typeof body.server === 'string' ? body.server : 'jason-server';
      return jsonRes([
        {
          server_id: 'srv-1',
          server_name: serverName,
          name: 'sonarr',
          id: 'cid-2',
          image: 'lscr.io/linuxserver/sonarr:latest',
          state: 'running',
          status: 'Up 2 days (unhealthy)',
          health: 'unhealthy',
          compose_project: 'arr-proj',
          stats: { cpu_perc: 1.5, mem_usage: '210MiB / 64GiB' },
        },
        {
          server_id: 'srv-1',
          server_name: serverName,
          name: 'radarr',
          id: 'cid-1',
          image: 'lscr.io/linuxserver/radarr:latest',
          state: 'running',
          status: 'Up 3 days (healthy)',
          health: 'healthy',
          compose_project: 'arr-proj',
          stats: { cpu_perc: '0.80%', mem_usage: '150MiB / 64GiB' },
        },
        {
          server_id: 'srv-1',
          server_name: serverName,
          name: 'plex',
          id: 'cid-3',
          image: 'plexinc/pms-docker:latest',
          state: 'exited',
          status: 'Exited (0) 2 hours ago',
          health: 'none',
          compose_project: 'plex-proj',
        },
      ]);
    },
    '/read/GetContainerLog': (body) => jsonRes({
      stdout: `line1 for ${String(body.container)} tail=${String(body.tail)}`,
      stderr: 'warn: cache cold',
      success: true,
    }),
    '/read/ListUpdates': (body) => jsonRes({
      updates: [
        {
          id: 'upd-1',
          operation: 'DeployStack',
          start_ts: 1_700_000_000_000,
          end_ts: 1_700_000_005_000,
          success: true,
          status: 'Complete',
          username: 'quack',
          target: { type: 'Stack', id: 'stk-1' },
        },
      ],
      next_page: Number(body.page ?? 0) === 0 ? 1 : null,
    }),
    '/write/CheckStackForUpdate': (body) => jsonRes({
      stack: String(body.stack),
      services: body.stack === 'stk-1' || body.stack === 'arr'
        ? [
            { service: 'radarr', image: 'lscr.io/linuxserver/radarr:latest', update_available: true },
            { service: 'sonarr', image: 'lscr.io/linuxserver/sonarr:latest', update_available: false },
          ]
        : [{ service: 'plex', image: 'plexinc/pms-docker:latest', update_available: false }],
    }),
    '/write/UpdateStack': (body) => {
      const cfg = (body.config ?? {}) as Record<string, unknown>;
      return jsonRes({
        _id: { $oid: String(body.id) },
        name: 'arr',
        config: {
          server_id: 'srv-1',
          project_name: 'arr-proj',
          file_contents: cfg.file_contents ?? 'services: {}',
          environment: `SECRET_KEY=${SECRET_VALUE}`,
          auto_update: cfg.auto_update ?? false,
          poll_for_updates: cfg.poll_for_updates ?? false,
          auto_update_skip_services: cfg.auto_update_skip_services ?? [],
          ignore_services: [],
        },
        info: { missing_files: [], latest_services: [] },
      });
    },
    '/execute/DeployStack': () => jsonRes({ _id: { $oid: 'upd-deploy-1' }, operation: 'DeployStack', status: 'Complete', success: true }),
    '/execute/PullStack': () => jsonRes({ id: 'upd-pull-1', operation: 'PullStack', status: 'Complete', success: true }),
    '/execute/RestartStack': () => jsonRes({ id: 'upd-restart-1', operation: 'RestartStack', status: 'Complete', success: true }),
    '/execute/StartContainer': () => jsonRes({ id: 'upd-start-1', operation: 'StartContainer', status: 'Complete', success: true }),
    '/execute/StopContainer': () => jsonRes({ id: 'upd-stop-1', operation: 'StopContainer', status: 'Complete', success: true }),
    '/execute/RestartContainer': () => jsonRes({ id: 'upd-crestart-1', operation: 'RestartContainer', status: 'Complete', success: true }),
    '/execute/BackupCoreDatabase': () => jsonRes({ id: 'upd-backup-1', operation: 'BackupCoreDatabase', status: 'Complete', success: true }),
  };
}

function makeHarness(opts: {
  env?: NodeJS.ProcessEnv;
  settings?: Record<string, unknown>;
  overrides?: Record<string, KomodoHandler>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  setTimer?: (fn: () => void, ms: number) => () => void;
  updatePollIntervalMs?: number;
  updateTimeoutMs?: number;
  webhookDebounceMs?: number;
  webhookMaxWaitMs?: number;
  unhealthyGraceMs?: number;
} = {}) {
  const calls: KomodoCall[] = [];
  const events: DomainEvent[] = [];
  const handlers = { ...defaultKomodoHandlers(), ...opts.overrides };
  const komodoFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const body = typeof init?.body === 'string' && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const headers = new Headers(init?.headers);
    const call: KomodoCall = { path: url.pathname, body, headers };
    calls.push(call);
    const handler = handlers[url.pathname];
    if (!handler) return jsonRes({ error: `unexpected komodo path ${url.pathname}` }, 500);
    return handler(body, call);
  };
  const ctx = makeAppContext({
    env: opts.env ?? DEFAULT_ENV,
    settings: opts.settings ?? {},
    emit: (ev) => { events.push(ev); },
  });
  const app = createHomelabApp(ctx, {
    fetch: komodoFetch,
    now: opts.now ?? (() => 1_700_000_123_000),
    sleep: opts.sleep,
    setTimer: opts.setTimer,
    updatePollIntervalMs: opts.updatePollIntervalMs,
    updateTimeoutMs: opts.updateTimeoutMs,
    webhookDebounceMs: opts.webhookDebounceMs,
    webhookMaxWaitMs: opts.webhookMaxWaitMs,
    unhealthyGraceMs: opts.unhealthyGraceMs,
  });
  const client = appClient(app);
  const mcp = createMcpClient({ url: 'http://app.test/mcp', fetch: inProcessFetch((req, res) => app.handle(req, res)) });
  return { app, client, mcp, calls, events };
}

function makeFakeClock(start = 1_700_000_000_000) {
  let time = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const setTimer = (fn: () => void, ms: number) => {
    const id = nextId++;
    timers.set(id, { at: time + ms, fn });
    return () => { timers.delete(id); };
  };
  const advance = (ms: number) => {
    const target = time + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      time = entry.at;
      entry.fn();
    }
    time = target;
  };
  return { now: () => time, setTimer, advance, pendingCount: () => timers.size };
}

describe('@quack/homelab', () => {
  it('validates settings and exposes complete manifest metadata without exposing /mcp as a page', () => {
    assert.deepEqual(homelabSettingsProblems(undefined), []);
    assert.deepEqual(homelabSettingsProblems({ komodoUrl: 'http://komodo-core:9120', defaultServer: 'jason-server', webhookDebounceMs: 60_000, unhealthyGraceMs: 30_000 }), []);
    assert.equal(homelabSettingsProblems('bad').length, 1);
    assert.equal(homelabSettingsProblems({ komodoUrl: 'ftp://bad', defaultServer: '   ', webhookDebounceMs: -1, unhealthyGraceMs: 700_000 }).length, 4);

    assert.equal(manifest.name, 'homelab');
    assert.equal(manifest.env, undefined);
    assert.deepEqual(manifest.configSchema?.map((f) => f.key), ['komodoUrl', 'defaultServer', 'komodoApiKey', 'komodoApiSecret', 'webhookSecret']);
    assert.deepEqual(manifest.triggerActions?.map((a) => a.name), ['check_updates', 'backup_db']);
    assert.deepEqual(manifest.emits?.map((e) => e.type), [
      'homelab.updates.available',
      'homelab.updates.detected',
      'homelab.stack.deployed',
      'homelab.stack.unhealthy',
      'homelab.server.unreachable',
    ]);
    const matchesPage = (method: string, path: string) =>
      (manifest.pages ?? []).some((p) => p.method === method && (typeof p.path === 'string' ? p.path === path : p.path.test(path)));
    assert.equal(matchesPage('GET', '/overview'), true);
    assert.equal(matchesPage('GET', '/stacks/stk-1'), true);
    assert.equal(matchesPage('PATCH', '/stacks/stk-1'), true);
    assert.equal(matchesPage('POST', '/stacks/stk-1/deploy'), true);
    assert.equal(matchesPage('POST', '/check-updates'), true);
    assert.equal(matchesPage('GET', '/containers/radarr/logs'), true);
    assert.equal(matchesPage('POST', '/containers/radarr/restart'), true);
    assert.equal(matchesPage('GET', '/updates'), true);
    assert.equal(matchesPage('GET', '/updates/upd-1'), true);
    assert.equal(matchesPage('POST', '/backup'), true);
    assert.equal(matchesPage('POST', '/webhook'), true);
    assert.equal(matchesPage('POST', '/mcp'), false);
  });

  it('handles unconfigured mode cleanly on overview (200) and operational routes/actions (503)', async () => {
    const { app, client } = makeHarness({ env: {} });
    const overview = await client.get('/overview');
    assert.equal(overview.status, 200);
    assert.deepEqual(overview.json, { configured: false, message: UNCONFIGURED_MESSAGE });

    for (const [method, path] of [
      ['GET', '/stacks/stk-1'],
      ['POST', '/check-updates'],
      ['GET', '/containers/radarr/logs'],
      ['POST', '/containers/radarr/restart'],
      ['GET', '/updates'],
      ['GET', '/updates/upd-1'],
      ['POST', '/backup'],
    ] as const) {
      const res = await client.req(method, path);
      assert.equal(res.status, 503, `${method} ${path} should return 503 when unconfigured`);
    }

    const actionRes = await app.invokeAction!('check_updates', {}, { trust: 'private' });
    assert.equal(actionRes.ok, false);
    assert.equal(actionRes.status, 503);
  });

  it('returns sorted overview with accurate counts and authenticates Komodo requests', async () => {
    const { client, calls } = makeHarness({ settings: { komodoUrl: 'http://komodo.local:9120/' }, env: { KOMODO_API_KEY: 'k', KOMODO_API_SECRET: 's' } });
    const res = await client.get<{
      configured: boolean;
      komodoUrl: string;
      servers: Array<{ name: string; cpuPerc?: number }>;
      stacks: Array<{ name: string; updatesAvailable: number; autoUpdate?: boolean; pollForUpdates?: boolean }>;
      containers: Array<{ name: string; state: string; health?: string; cpuPerc?: number }>;
      counts: Record<string, number>;
    }>('/overview');

    assert.equal(res.status, 200);
    assert.equal(res.json.configured, true);
    assert.equal(res.json.komodoUrl, 'http://komodo.local:9120');
    assert.deepEqual(res.json.servers.map((s) => s.name), ['backup-node', 'jason-server']);
    assert.deepEqual(res.json.stacks.map((s) => s.name), ['arr', 'plex']);
    assert.equal(res.json.stacks.find((s) => s.name === 'arr')?.autoUpdate, true);
    assert.equal(res.json.stacks.find((s) => s.name === 'arr')?.pollForUpdates, false);
    assert.equal(res.json.stacks.find((s) => s.name === 'plex')?.autoUpdate, false);
    assert.equal(res.json.stacks.find((s) => s.name === 'plex')?.pollForUpdates, true);
    assert.equal(res.text.includes(SECRET_VALUE), false);
    assert.deepEqual(res.json.containers.map((c) => c.name), ['plex', 'radarr', 'sonarr']);
    assert.equal(res.json.containers.find((c) => c.name === 'radarr')?.cpuPerc, 0.8);
    assert.equal(res.json.containers.find((c) => c.name === 'sonarr')?.cpuPerc, 1.5);
    assert.equal(res.json.containers.find((c) => c.name === 'plex')?.health, undefined);
    assert.deepEqual(res.json.counts, {
      stacksTotal: 2,
      stacksRunning: 1,
      stacksUnhealthy: 0,
      updatesAvailable: 1,
      containersTotal: 3,
      containersRunning: 2,
      containersUnhealthy: 1,
    });

    assert.deepEqual(calls.find((c) => c.path === '/read/ListServers')?.body, { page: 0, limit: 0 });
    assert.deepEqual(calls.find((c) => c.path === '/read/ListStacks')?.body, { page: 0, limit: 0 });
    const listContainersCall = calls.find((c) => c.path === '/read/ListContainers');
    assert.deepEqual(listContainersCall?.body, { server: 'jason-server' });
    assert.equal(listContainersCall?.headers.get('x-api-key'), 'k');
    assert.equal(listContainersCall?.headers.get('x-api-secret'), 's');

    const fallback = makeHarness({ overrides: { '/read/ListFullStacks': () => jsonRes({ error: 'forbidden' }, 403) } });
    const fallbackRes = await fallback.client.get<{ configured: boolean; stacks: Array<{ name: string; autoUpdate?: boolean }> }>('/overview');
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.json.configured, true);
    assert.equal(fallbackRes.json.stacks.length, 2);
    assert.equal(fallbackRes.json.stacks[0]?.autoUpdate, undefined);
  });

  it('parses environment keys safely and never leaks secret values on GET/PATCH stack', async () => {
    assert.deepEqual(
      parseEnvironmentKeys('# comment\nA=1\nexport B = two=three\nINVALID\n=nokey\nA=dup\n'),
      ['A', 'B'],
    );

    const { client, calls } = makeHarness();
    const detail = await client.get<{
      id: string;
      serverName: string;
      state: string;
      status: string;
      services: Array<{ service: string; updateAvailable: boolean }>;
      updatesAvailable: number;
      environmentKeys: string[];
      autoUpdate: boolean;
    }>('/stacks/stk-1');
    assert.equal(detail.status, 200);
    assert.equal(detail.json.id, 'stk-1');
    assert.equal(detail.json.serverName, 'jason-server');
    assert.equal(detail.json.state, 'running');
    assert.equal(detail.json.status, 'Up 3 days');
    assert.equal(detail.json.services.length, 2);
    assert.equal(detail.json.updatesAvailable, 1);
    assert.deepEqual(detail.json.environmentKeys, ['DB_PASSWORD', 'API_TOKEN', 'EMPTY_KEY']);
    assert.equal(detail.text.includes(SECRET_VALUE), false);
    assert.equal(detail.text.includes(SECOND_SECRET), false);

    const patched = await client.patch<{ autoUpdate: boolean; state: string; serverName: string; environmentKeys: string[] }>('/stacks/stk-1', {
      fileContents: 'services:\n  radarr:\n    image: test\n',
      autoUpdate: false,
      pollForUpdates: true,
      autoUpdateSkipServices: ['db'],
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.autoUpdate, false);
    assert.equal(patched.json.state, 'running');
    assert.equal(patched.json.serverName, 'jason-server');
    assert.deepEqual(patched.json.environmentKeys, ['SECRET_KEY']);
    assert.equal(patched.text.includes(SECRET_VALUE), false);

    const updateCall = calls.find((c) => c.path === '/write/UpdateStack');
    assert.deepEqual(updateCall?.body, {
      id: 'stk-1',
      config: {
        file_contents: 'services:\n  radarr:\n    image: test\n',
        auto_update: false,
        poll_for_updates: true,
        auto_update_skip_services: ['db'],
      },
    });
  });

  it('handles stack actions, emits homelab.stack.deployed on deploy, and aggregates batch update checks', async () => {
    const { client, calls, events } = makeHarness();

    const checkOne = await client.post<{ stack: string; updatesAvailable: number }>('/stacks/stk-1/check-updates');
    assert.equal(checkOne.status, 200);
    assert.equal(checkOne.json.updatesAvailable, 1);
    assert.deepEqual(calls.find((c) => c.path === '/write/CheckStackForUpdate')?.body, { stack: 'stk-1', skip_auto_update: true });

    const deploy = await client.post<{ ok: boolean; updateId: string }>('/stacks/stk-1/deploy', { services: ['radarr'] });
    assert.equal(deploy.status, 200);
    assert.equal(deploy.json.ok, true);
    assert.equal(deploy.json.updateId, 'upd-deploy-1');
    assert.deepEqual(calls.find((c) => c.path === '/execute/DeployStack')?.body, { stack: 'stk-1', services: ['radarr'] });
    assert.equal(events.some((e) => e.type === 'homelab.stack.deployed' && e.data.stack === 'stk-1'), true);

    const pull = await client.post<{ updateId: string }>('/stacks/stk-1/pull');
    assert.equal(pull.status, 200);
    assert.equal(pull.json.updateId, 'upd-pull-1');

    const restart = await client.post<{ updateId: string }>('/stacks/stk-1/restart');
    assert.equal(restart.status, 200);
    assert.equal(restart.json.updateId, 'upd-restart-1');

    const batch = await client.post<{ checked: number; updatesAvailable: number; stacks: Array<{ id: string }> }>('/check-updates');
    assert.equal(batch.status, 200);
    assert.equal(batch.json.checked, 2);
    assert.equal(batch.json.updatesAvailable, 1);
    assert.equal(batch.json.stacks.length, 2);
    assert.equal(events.some((e) => e.type === 'homelab.updates.available' && e.data.updatesAvailable === 1), true);
  });

  it('survives per-stack errors during batch check-updates and omits event when no updates exist', async () => {
    const { client, events } = makeHarness({
      overrides: {
        '/write/CheckStackForUpdate': (body) =>
          body.stack === 'stk-1'
            ? jsonRes({ error: 'registry timeout' }, 500)
            : jsonRes({ stack: String(body.stack), services: [{ service: 'plex', image: 'plex', update_available: false }] }),
      },
    });
    const res = await client.post<{ checked: number; updatesAvailable: number; stacks: Array<{ id: string; error?: string }> }>('/check-updates');
    assert.equal(res.status, 200);
    assert.equal(res.json.checked, 2);
    assert.equal(res.json.updatesAvailable, 0);
    assert.match(res.json.stacks.find((s) => s.id === 'stk-1')?.error ?? '', /registry timeout/);
    assert.equal(events.length, 0);
  });

  it('serves container logs, container actions, updates history, and database backups', async () => {
    const { client, calls } = makeHarness({ settings: { defaultServer: 'jason-server' } });

    const logs = await client.get<{ server: string; container: string; stdout: string; stderr: string }>('/containers/radarr/logs?tail=50');
    assert.equal(logs.status, 200);
    assert.equal(logs.json.server, 'jason-server');
    assert.match(logs.json.stdout, /tail=50/);

    const restart = await client.post<{ ok: boolean; updateId: string }>('/containers/radarr/restart', { server: 'custom-node' });
    assert.equal(restart.status, 200);
    assert.equal(restart.json.updateId, 'upd-crestart-1');
    assert.deepEqual(calls.find((c) => c.path === '/execute/RestartContainer')?.body, { server: 'custom-node', container: 'radarr' });

    const start = await client.post<{ updateId: string }>('/containers/plex/start');
    assert.equal(start.status, 200);
    assert.equal(start.json.updateId, 'upd-start-1');

    const stop = await client.post<{ updateId: string }>('/containers/plex/stop');
    assert.equal(stop.status, 200);
    assert.equal(stop.json.updateId, 'upd-stop-1');

    const updates = await client.get<{ updates: Array<{ id: string; targetType: string }>; nextPage: number | null }>('/updates?page=0');
    assert.equal(updates.status, 200);
    assert.equal(updates.json.updates[0]?.id, 'upd-1');
    assert.equal(updates.json.updates[0]?.targetType, 'Stack');
    assert.equal(updates.json.nextPage, 1);

    const backup = await client.post<{ ok: boolean; updateId: string }>('/backup');
    assert.equal(backup.status, 200);
    assert.equal(backup.json.updateId, 'upd-backup-1');
  });

  it('executes trigger actions check_updates and backup_db and rejects unknown actions', async () => {
    const { app, calls, events } = makeHarness();

    const checkRes = await app.invokeAction!('check_updates', {}, { trust: 'private' });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.data?.updatesAvailable, 1);
    assert.equal(events.some((e) => e.type === 'homelab.updates.available'), true);
    const checkCalls = calls.filter((c) => c.path === '/write/CheckStackForUpdate');
    assert.equal(checkCalls.length, 2);
    assert.equal(checkCalls.every((c) => c.body.skip_auto_update === true), true);

    const backupRes = await app.invokeAction!('backup_db', {}, { trust: 'private' });
    assert.equal(backupRes.ok, true);
    assert.equal(backupRes.data?.updateId, 'upd-backup-1');

    const unknownRes = await app.invokeAction!('nope', {}, { trust: 'private' });
    assert.equal(unknownRes.ok, false);
    assert.equal(unknownRes.status, 404);
  });

  it('exposes all 13 MCP tools with secret masking, policy-enforced safe updates, and mutation gating', async () => {
    const { mcp, calls, events } = makeHarness();
    const init = await mcp.initialize();
    assert.equal(init.serverInfo.name, 'quack-homelab');

    const listed = await mcp.listTools();
    assert.equal(listed.length, 13);
    assert.deepEqual(listed.map((t) => t.name), HOMELAB_TOOL_INFOS.map((t) => t.name));

    const overviewRes = await mcp.callTool('homelab_overview', {});
    assert.equal(overviewRes.isError, false);
    assert.equal((JSON.parse(overviewRes.text) as { configured: boolean }).configured, true);

    const stackRes = await mcp.callTool('homelab_get_stack', { stack: 'arr' });
    assert.equal(stackRes.isError, false);
    assert.equal(stackRes.text.includes('DB_PASSWORD'), true);
    assert.equal(stackRes.text.includes(SECRET_VALUE), false);
    assert.equal(stackRes.text.includes(SECOND_SECRET), false);

    const containersRes = await mcp.callTool('homelab_containers', { project: 'arr-proj', state: 'unhealthy' });
    assert.equal(containersRes.isError, false);
    const filtered = JSON.parse(containersRes.text) as Array<{ name: string }>;
    assert.deepEqual(filtered.map((c) => c.name), ['sonarr']);

    const logsRes = await mcp.callTool('homelab_container_logs', { container: 'radarr' });
    assert.equal(logsRes.isError, false);
    assert.match(logsRes.text, /tail=80/);

    const updatesRes = await mcp.callTool('homelab_updates', { page: 0 });
    assert.equal(updatesRes.isError, false);
    assert.match(updatesRes.text, /DeployStack/);

    const checkOneRes = await mcp.callTool('homelab_check_updates', { stack: 'stk-1' });
    assert.equal(checkOneRes.isError, false);
    assert.equal((JSON.parse(checkOneRes.text) as { updatesAvailable: number }).updatesAvailable, 1);

    const checkAllRes = await mcp.callTool('homelab_check_updates', {});
    assert.equal(checkAllRes.isError, false);
    assert.equal(events.some((e) => e.type === 'homelab.updates.available'), true);

    const safeUpdateRes = await mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'], reason: 'patch bugfix release' });
    assert.equal(safeUpdateRes.isError, false);
    assert.equal((JSON.parse(safeUpdateRes.text) as { updateId: string }).updateId, 'upd-deploy-1');
    assert.equal(events.some((e) => e.type === 'homelab.stack.deployed' && e.data.reason === 'patch bugfix release'), true);

    const noPendingRes = await mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['sonarr'] });
    assert.equal(noPendingRes.isError, true);
    assert.match(noPendingRes.text, /does not have a pending image update/);

    const unknownSvcRes = await mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['postgres'] });
    assert.equal(unknownSvcRes.isError, true);

    const deployRes = await mcp.callTool('homelab_deploy_stack', { stack: 'arr', services: ['radarr'] });
    assert.equal(deployRes.isError, false);
    assert.equal(events.some((e) => e.type === 'homelab.stack.deployed'), true);

    const pullRes = await mcp.callTool('homelab_pull_stack', { stack: 'arr' });
    assert.equal(pullRes.isError, false);

    const restartRes = await mcp.callTool('homelab_restart_stack', { stack: 'arr' });
    assert.equal(restartRes.isError, false);

    const actionRes = await mcp.callTool('homelab_container_action', { container: 'plex', action: 'start' });
    assert.equal(actionRes.isError, false);

    const badActionRes = await mcp.callTool('homelab_container_action', { container: 'plex', action: 'destroy' });
    assert.equal(badActionRes.isError, true);

    const cfgRes = await mcp.callTool('homelab_update_stack_config', { stack: 'plex', auto_update: true });
    assert.equal(cfgRes.isError, false);
    assert.equal(cfgRes.text.includes(SECRET_VALUE), false);
    assert.equal(calls.find((c) => c.path === '/write/UpdateStack')?.body.id, 'stk-2');

    // Verify session gating: 7 read-only + policy-enforced safe update ungated; 5 manual mutations gated.
    const exts = homelabSessionExtensions({ deferred: true });
    assert.equal(exts.length, 2);
    const tools = (exts[0] as { tools?: Array<{ name: string; description: string; deferred?: boolean }> }).tools ?? [];
    assert.equal(tools.length, 13);
    const ungated = new Set([
      'homelab_overview', 'homelab_get_stack', 'homelab_containers', 'homelab_container_logs',
      'homelab_updates', 'homelab_get_update', 'homelab_check_updates', 'homelab_apply_safe_update',
    ]);
    for (const tool of tools) {
      assert.equal(tool.deferred, true);
      const isGated = /Requires person approval/i.test(tool.description);
      assert.equal(isGated, !ungated.has(tool.name), `${tool.name} gating mismatch`);
    }
  });

  it('enforces Komodo autoUpdate and skip-list policies on homelab_apply_safe_update and validates update digests', async () => {
    const disabled = makeHarness({
      overrides: {
        '/read/GetStack': () => jsonRes({
          _id: { $oid: 'stk-1' },
          name: 'arr',
          config: { server_id: 'srv-1', auto_update: false, auto_update_skip_services: [], ignore_services: [] },
          info: { missing_files: [], latest_services: [] },
        }),
      },
    });
    const disabledRes = await disabled.mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'] });
    assert.equal(disabledRes.isError, true);
    assert.match(disabledRes.text, /auto-update disabled/);

    const skipped = makeHarness({
      overrides: {
        '/read/GetStack': () => jsonRes({
          _id: { $oid: 'stk-1' },
          name: 'arr',
          config: { server_id: 'srv-1', auto_update: true, auto_update_skip_services: ['radarr'], ignore_services: [] },
          info: { missing_files: [], latest_services: [] },
        }),
      },
    });
    const skippedRes = await skipped.mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'] });
    assert.equal(skippedRes.isError, true);
    assert.match(skippedRes.text, /excluded from auto-updates/);

    const ignored = makeHarness({
      overrides: {
        '/read/GetStack': () => jsonRes({
          _id: { $oid: 'stk-1' },
          name: 'arr',
          config: { server_id: 'srv-1', auto_update: true, auto_update_skip_services: [], ignore_services: ['radarr'] },
          info: { missing_files: [], latest_services: [] },
        }),
      },
    });
    const ignoredRes = await ignored.mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'] });
    assert.equal(ignoredRes.isError, true);
    assert.match(ignoredRes.text, /excluded from auto-updates/);

    assert.equal(homelabUpdateDigestKind.kind, HOMELAB_DIGEST_KIND);
    const valid = JSON.stringify({
      title: 'Homelab Updates — 2026-12-27',
      summary: 'Updated Sonarr and held Immich for migration review.',
      checkedStacks: 17,
      highlights: ['Sonarr adds faster RSS sync.'],
      updated: [{ stack: 'torrent', service: 'sonarr', image: 'lscr.io/linuxserver/sonarr:latest', fromVersion: '4.0.10', toVersion: '4.0.11', summary: 'Patch bugfixes.', releaseUrl: 'https://github.com/Sonarr/Sonarr/releases/tag/v4.0.11' }],
      skipped: [{ stack: 'photos', service: 'immich-server', image: 'ghcr.io/immich-app/immich-server:release', reason: 'Stateful DB migration', actionNeeded: 'Back up DB first' }],
    });
    assert.deepEqual(homelabUpdateDigestKind.validate!(valid), []);
    assert.match(homelabUpdateDigestKind.summarize!(valid), /1 updated, 1 skipped/);
    assert.equal(homelabUpdateDigestKind.validate!(JSON.stringify({ title: 'Empty', summary: 'None', checkedStacks: 17, updated: [], skipped: [] })).length > 0, true);
    assert.equal(homelabUpdateDigestKind.validate!(JSON.stringify({ title: 'Bad URL', summary: 'x', checkedStacks: 1, updated: [{ stack: 'a', service: 'b', image: 'c', summary: 'd', releaseUrl: 'javascript:alert(1)' }], skipped: [] })).length > 0, true);
    assert.equal(homelabUpdateDigestKind.validate!(JSON.stringify({ title: 'Bad highlights', summary: 'x', checkedStacks: 1, highlights: 'not-an-array', updated: [{ stack: 'a', service: 'b', image: 'c', summary: 'd' }], skipped: [] })).length > 0, true);
    assert.equal(homelabUpdateDigestKind.validate!(JSON.stringify({ title: 'Bad highlight item', summary: 'x', checkedStacks: 1, highlights: [123], updated: [{ stack: 'a', service: 'b', image: 'c', summary: 'd' }], skipped: [] })).length > 0, true);
    assert.equal(homelabUpdateDigestKind.validate!(JSON.stringify({ title: 'Too many highlights', summary: 'x', checkedStacks: 1, highlights: ['1', '2', '3', '4', '5', '6'], updated: [{ stack: 'a', service: 'b', image: 'c', summary: 'd' }], skipped: [] })).length > 0, true);
  });

  it('awaits Komodo deploy completion in applySafeUpdate for success, failure, and timeout without real sleeps', async () => {
    let clock = 1_700_000_000_000;
    const sleeps: number[] = [];
    const fakeSleep = async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    };

    let pollCount = 0;
    const okHarness = makeHarness({
      now: () => clock,
      sleep: fakeSleep,
      updatePollIntervalMs: 2_000,
      updateTimeoutMs: 10_000,
      overrides: {
        '/execute/DeployStack': () => jsonRes({ _id: { $oid: 'upd-async-ok' }, operation: 'DeployStack', status: 'InProgress', success: false }),
        '/read/GetUpdate': (body) => {
          pollCount += 1;
          return jsonRes({
            _id: { $oid: String(body.id) },
            operation: 'DeployStack',
            status: pollCount >= 2 ? 'Complete' : 'InProgress',
            success: pollCount >= 2,
          });
        },
        '/read/ListContainers': () => jsonRes([
          {
            server_id: 'srv-1',
            server_name: 'jason-server',
            name: 'radarr',
            id: 'cid-new',
            image: 'lscr.io/linuxserver/radarr:latest',
            state: 'running',
            status: 'Up 2 seconds (healthy)',
            health: 'healthy',
            compose_project: 'arr-proj',
          },
        ]),
      },
    });
    const okRes = await okHarness.mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'], reason: 'patch fix' });
    assert.equal(okRes.isError, false);
    const okBody = JSON.parse(okRes.text) as {
      updateId: string;
      status: string;
      success: boolean;
      timedOut?: boolean;
      containers?: Array<{ name: string; status: string; health?: string }>;
    };
    assert.equal(okBody.updateId, 'upd-async-ok');
    assert.equal(okBody.status, 'Complete');
    assert.equal(okBody.success, true);
    assert.equal(okBody.timedOut, undefined);
    assert.deepEqual(sleeps, [2_000, 2_000]);
    assert.equal(okHarness.calls.filter((c) => c.path === '/read/GetUpdate').length, 2);
    assert.equal(okBody.containers?.[0]?.name, 'radarr');
    assert.equal(okBody.containers?.[0]?.status, 'Up 2 seconds (healthy)');
    assert.equal(okHarness.events.some((e) => e.type === 'homelab.stack.deployed' && e.data.status === 'Complete' && e.data.success === true), true);

    const failSleeps: number[] = [];
    const failHarness = makeHarness({
      now: () => clock,
      sleep: async (ms) => { failSleeps.push(ms); clock += ms; },
      updatePollIntervalMs: 2_000,
      updateTimeoutMs: 10_000,
      overrides: {
        '/execute/DeployStack': () => jsonRes({ _id: { $oid: 'upd-async-fail' }, operation: 'DeployStack', status: 'InProgress', success: false }),
        '/read/GetUpdate': (body) => jsonRes({ _id: { $oid: String(body.id) }, operation: 'DeployStack', status: 'Complete', success: false }),
      },
    });
    const failRes = await failHarness.mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'] });
    assert.equal(failRes.isError, false);
    const failBody = JSON.parse(failRes.text) as { status: string; success: boolean; timedOut?: boolean };
    assert.equal(failBody.status, 'Complete');
    assert.equal(failBody.success, false);
    assert.equal(failBody.timedOut, undefined);
    assert.deepEqual(failSleeps, [2_000]);
    assert.equal(failHarness.events.some((e) => e.type === 'homelab.stack.deployed' && e.data.status === 'Complete' && e.data.success === false), true);

    const timeoutSleeps: number[] = [];
    const timeoutHarness = makeHarness({
      now: () => clock,
      sleep: async (ms) => { timeoutSleeps.push(ms); clock += ms; },
      updatePollIntervalMs: 2_000,
      updateTimeoutMs: 6_000,
      overrides: {
        '/execute/DeployStack': () => jsonRes({ _id: { $oid: 'upd-async-slow' }, operation: 'DeployStack', status: 'InProgress', success: false }),
        '/read/GetUpdate': (body) => jsonRes({ _id: { $oid: String(body.id) }, operation: 'DeployStack', status: 'InProgress', success: false }),
      },
    });
    const timeoutRes = await timeoutHarness.mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'] });
    assert.equal(timeoutRes.isError, false);
    const timeoutBody = JSON.parse(timeoutRes.text) as { status: string; success: boolean; timedOut?: boolean };
    assert.equal(timeoutBody.status, 'InProgress');
    assert.equal(timeoutBody.success, false);
    assert.equal(timeoutBody.timedOut, true);
    assert.deepEqual(timeoutSleeps, [2_000, 2_000, 2_000]);
    assert.equal(timeoutHarness.events.some((e) => e.type === 'homelab.stack.deployed' && e.data.timedOut === true && e.data.success === false), true);
  });

  it('retries transient GetUpdate errors in waitForUpdate, propagates 4xx immediately, and omits unmatched containers', async () => {
    let clock = 1_700_000_000_000;
    const retrySleeps: number[] = [];
    let attempt = 0;
    const retryHarness = makeHarness({
      now: () => clock,
      sleep: async (ms) => { retrySleeps.push(ms); clock += ms; },
      updatePollIntervalMs: 2_000,
      updateTimeoutMs: 10_000,
      overrides: {
        '/execute/DeployStack': () => jsonRes({ _id: { $oid: 'upd-transient' }, operation: 'DeployStack', status: 'InProgress', success: false }),
        '/read/GetUpdate': (body) => {
          attempt += 1;
          if (attempt === 1) return jsonRes({ error: 'temporary gateway error' }, 502);
          if (attempt === 2) return Promise.reject(new Error('ECONNRESET'));
          return jsonRes({ _id: { $oid: String(body.id) }, operation: 'DeployStack', status: 'Complete', success: true });
        },
        // Return only an unrelated container in the project so refreshDeployedContainers omits `containers`.
        '/read/ListContainers': () => jsonRes([
          {
            server_id: 'srv-1',
            server_name: 'jason-server',
            name: 'sonarr',
            id: 'cid-unrelated',
            image: 'lscr.io/linuxserver/sonarr:latest',
            state: 'running',
            status: 'Up 2 days',
            compose_project: 'arr-proj',
          },
        ]),
      },
    });
    const retryRes = await retryHarness.mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'] });
    assert.equal(retryRes.isError, false);
    const retryBody = JSON.parse(retryRes.text) as { status: string; success: boolean; timedOut?: boolean; containers?: unknown };
    assert.deepEqual([retryBody.status, retryBody.success, retryBody.timedOut, retryBody.containers], ['Complete', true, undefined, undefined]);
    assert.deepEqual(retrySleeps, [2_000, 2_000, 2_000]);

    // Persistent transient errors time out cleanly instead of throwing.
    const persistSleeps: number[] = [];
    const persistHarness = makeHarness({
      now: () => clock,
      sleep: async (ms) => { persistSleeps.push(ms); clock += ms; },
      updatePollIntervalMs: 2_000,
      updateTimeoutMs: 4_000,
      overrides: {
        '/execute/DeployStack': () => jsonRes({ _id: { $oid: 'upd-persist-502' }, operation: 'DeployStack', status: 'InProgress', success: false }),
        '/read/GetUpdate': () => jsonRes({ error: 'komodo restarting' }, 503),
      },
    });
    const persistRes = await persistHarness.mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'] });
    assert.equal(persistRes.isError, false);
    const persistBody = JSON.parse(persistRes.text) as { status: string; success: boolean; timedOut?: boolean };
    assert.deepEqual([persistBody.status, persistBody.success, persistBody.timedOut], ['InProgress', false, true]);
    assert.deepEqual(persistSleeps, [2_000, 2_000]);

    // Non-transient 4xx errors propagate immediately on the first poll without further retries.
    const fourXxSleeps: number[] = [];
    const fourXxHarness = makeHarness({
      now: () => clock,
      sleep: async (ms) => { fourXxSleeps.push(ms); clock += ms; },
      updatePollIntervalMs: 2_000,
      updateTimeoutMs: 10_000,
      overrides: {
        '/execute/DeployStack': () => jsonRes({ _id: { $oid: 'upd-404' }, operation: 'DeployStack', status: 'InProgress', success: false }),
        '/read/GetUpdate': () => jsonRes({ error: 'update not found' }, 404),
      },
    });
    const fourXxRes = await fourXxHarness.mcp.callTool('homelab_apply_safe_update', { stack: 'arr', services: ['radarr'] });
    assert.equal(fourXxRes.isError, true);
    assert.match(fourXxRes.text, /update not found/);
    assert.deepEqual(fourXxSleeps, [2_000]);
  });

  it('returns accurate 400, 404, 405, 422, and 502 error responses', async () => {
    const { client } = makeHarness({
      overrides: {
        '/read/GetStack': (body) =>
          body.stack === 'missing'
            ? jsonRes({ error: 'stack not found' }, 404)
            : body.stack === 'broken'
              ? jsonRes({ error: 'database offline' }, 500)
              : defaultKomodoHandlers()['/read/GetStack']!(body, {} as KomodoCall),
        '/execute/BackupCoreDatabase': () => Promise.reject(new Error('ECONNREFUSED')),
      },
    });

    // 400 Bad Request
    assert.equal((await client.get('/stacks/%E0%A4%A')).status, 400);
    assert.equal((await client.get('/containers/radarr/logs?tail=0')).status, 400);
    assert.equal((await client.get('/containers/radarr/logs?tail=501')).status, 400);
    assert.equal((await client.get('/updates?page=-1')).status, 400);
    assert.equal((await client.patch('/stacks/stk-1', '{bad-json')).status, 400);

    // 404 Not Found
    assert.equal((await client.get('/unknown-route')).status, 404);
    assert.equal((await client.post('/containers/radarr/destroy')).status, 404);
    assert.equal((await client.get('/stacks/missing')).status, 404);

    // 405 Method Not Allowed
    assert.equal((await client.post('/overview')).status, 405);
    assert.equal((await client.get('/backup')).status, 405);
    assert.equal((await client.del('/stacks/stk-1')).status, 405);
    assert.equal((await client.get('/mcp')).status, 405);

    // 422 Unprocessable Entity (closed bodies + type checks)
    assert.equal((await client.patch('/stacks/stk-1', { environment: 'EVIL=1' })).status, 422);
    assert.equal((await client.patch('/stacks/stk-1', {})).status, 422);
    assert.equal((await client.patch('/stacks/stk-1', { autoUpdate: 'yes' })).status, 422);
    assert.equal((await client.post('/stacks/stk-1/deploy', { extra: 1 })).status, 422);
    assert.equal((await client.post('/stacks/stk-1/deploy', { services: [123] })).status, 422);
    assert.equal((await client.post('/containers/radarr/restart', { server: '' })).status, 422);

    // 502 Bad Gateway (Komodo 5xx + network outage)
    assert.equal((await client.get('/stacks/broken')).status, 502);
    assert.equal((await client.post('/backup')).status, 502);

    // 503 when no server is available and defaultServer is unset
    const emptyServers = makeHarness({ overrides: { '/read/ListServers': () => jsonRes([]) } });
    assert.equal((await emptyServers.client.get('/containers/radarr/logs')).status, 503);
  });

  it('authenticates Komodo webhooks and enforces 503/405/401/400 boundaries', async () => {
    const unconfigured = makeHarness({ env: DEFAULT_ENV });
    assert.equal((await unconfigured.client.post('/webhook', { data: { type: 'Test', data: {} } })).status, 503);

    const { client, events } = makeHarness({ env: { ...DEFAULT_ENV, HOMELAB_WEBHOOK_SECRET: 'komodo-secret-123' } });
    assert.equal((await client.get('/webhook')).status, 405);
    assert.equal((await client.post('/webhook', { data: { type: 'Test', data: {} } })).status, 401);
    assert.equal((await client.post('/webhook?token=wrong', { data: { type: 'Test', data: {} } })).status, 401);
    assert.equal((await client.post('/webhook?token=komodo-secret-123', { level: 'OK' })).status, 400);

    // Query token, query secret, Bearer header, and X-Komodo-Webhook-Secret header all authenticate.
    for (const [path, headers] of [
      ['/webhook?token=komodo-secret-123', {}],
      ['/webhook?secret=komodo-secret-123', {}],
      ['/webhook', { authorization: 'Bearer komodo-secret-123' }],
      ['/webhook', { 'x-komodo-webhook-secret': 'komodo-secret-123' }],
    ] as Array<[string, Record<string, string>]>) {
      const res = await client.post(path, { level: 'OK', resolved: false, data: { type: 'Test', data: { name: 'quack' } } }, headers);
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { ok: true, action: 'ignored', alertType: 'Test' });
    }
    assert.equal(events.length, 0);
  });

  it('coalesces Komodo update bursts into one homelab.updates.detected event and respects max wait cap', async () => {
    const clock = makeFakeClock();
    const { client, events } = makeHarness({
      env: { ...DEFAULT_ENV, HOMELAB_WEBHOOK_SECRET: 'sec' },
      now: clock.now,
      setTimer: clock.setTimer,
      webhookDebounceMs: 60_000,
      webhookMaxWaitMs: 150_000,
    });

    const r1 = await client.post('/webhook?token=sec', {
      level: 'OK',
      resolved: true,
      data: {
        type: 'StackAutoUpdated',
        data: { id: 'stk-torrent', name: 'torrent', server_name: 'jason-server', images: ['lscr.io/linuxserver/sonarr:latest'] },
      },
    });
    assert.equal(r1.status, 202);
    assert.equal(events.length, 0);

    clock.advance(40_000);
    // Duplicate stack auto-update merges images; resolved=true StackImageUpdateAvailable (Komodo v2.4 behavior) is kept.
    await client.post('/webhook?token=sec', {
      level: 'OK',
      resolved: true,
      data: {
        type: 'StackAutoUpdated',
        data: { id: 'stk-torrent', name: 'torrent', server_name: 'jason-server', images: ['lscr.io/linuxserver/radarr:latest'] },
      },
    });
    await client.post('/webhook?token=sec', {
      level: 'OK',
      resolved: true,
      data: {
        type: 'StackImageUpdateAvailable',
        data: { id: 'stk-plex', name: 'plex', server_name: 'jason-server', service: 'plex', image: 'lscr.io/linuxserver/plex:latest' },
      },
    });
    await client.post('/webhook?token=sec', {
      level: 'OK',
      resolved: true,
      data: {
        type: 'StackImageUpdateAvailable',
        data: { id: 'stk-plex', name: 'plex', server_name: 'jason-server', service: 'plex', image: 'lscr.io/linuxserver/plex:latest' },
      },
    });

    // Sliding debounce pushed flush to t=100s; nothing emitted at t=80s.
    clock.advance(40_000);
    assert.equal(events.length, 0);

    clock.advance(20_000);
    assert.equal(events.length, 1);
    const ev = events[0]!;
    assert.equal(ev.type, 'homelab.updates.detected');
    assert.equal(ev.data.autoUpdatedCount, 1);
    assert.equal(ev.data.pendingUpdateCount, 1);
    assert.equal(ev.data.alertCount, 4);
    assert.deepEqual(ev.data.autoUpdatedStacks, ['torrent']);
    assert.deepEqual(ev.data.pendingStacks, ['plex']);
    assert.equal(ev.data.summary, 'Auto-updated: torrent; Pending: plex (plex)');
    const autoList = ev.data.autoUpdated as Array<{ stack: string; images: string[] }>;
    assert.deepEqual(autoList[0]?.images, ['lscr.io/linuxserver/sonarr:latest', 'lscr.io/linuxserver/radarr:latest']);

    // Verify max wait cap prevents starvation under continuous alerts.
    await client.post('/webhook?token=sec', { data: { type: 'StackImageUpdateAvailable', data: { name: 'api', service: 'postgres', image: 'pg:16' } } });
    clock.advance(50_000);
    await client.post('/webhook?token=sec', { data: { type: 'StackImageUpdateAvailable', data: { name: 'api', service: 'redis', image: 'redis:7' } } });
    clock.advance(50_000);
    await client.post('/webhook?token=sec', { data: { type: 'StackImageUpdateAvailable', data: { name: 'api', service: 'worker', image: 'auth:1' } } });
    clock.advance(50_000);
    assert.equal(events.length, 2);
    assert.equal(events[1]!.data.pendingUpdateCount, 3);
  });

  it('handles StackStateChange grace/cancellation, StackUnhealthy, ServerUnreachable, zero-window emits, and stop() cleanup', async () => {
    const clock = makeFakeClock();
    const { app, client, events } = makeHarness({
      env: { ...DEFAULT_ENV, HOMELAB_WEBHOOK_SECRET: 'sec' },
      now: clock.now,
      setTimer: clock.setTimer,
      unhealthyGraceMs: 60_000,
    });

    // Brief deploy flicker: running -> unhealthy -> running within 20s emits nothing.
    const flicker = await client.post('/webhook?token=sec', {
      level: 'WARNING',
      resolved: true,
      data: { type: 'StackStateChange', data: { id: 'stk-q', name: 'quack', server_name: 'jason-server', from: 'running', to: 'unhealthy' } },
    });
    assert.equal(flicker.status, 202);
    clock.advance(20_000);
    const recover = await client.post('/webhook?token=sec', {
      level: 'WARNING',
      resolved: true,
      data: { type: 'StackStateChange', data: { id: 'stk-q', name: 'quack', server_name: 'jason-server', from: 'unhealthy', to: 'running' } },
    });
    assert.equal(recover.status, 200);
    clock.advance(60_000);
    assert.equal(events.length, 0);

    // Benign stop transition cancels a pending unhealthy timer so stale alerts never fire.
    await client.post('/webhook?token=sec', {
      level: 'WARNING',
      resolved: true,
      data: { type: 'StackStateChange', data: { id: 'stk-p', name: 'plex', from: 'running', to: 'unhealthy' } },
    });
    clock.advance(20_000);
    const stopped = await client.post('/webhook?token=sec', {
      level: 'WARNING',
      resolved: true,
      data: { type: 'StackStateChange', data: { id: 'stk-p', name: 'plex', from: 'unhealthy', to: 'stopped' } },
    });
    assert.equal(stopped.status, 200);
    clock.advance(60_000);
    assert.equal(events.length, 0);

    // Sustained unhealthy escalates to dead and emits after grace window.
    await client.post('/webhook?token=sec', {
      level: 'WARNING',
      resolved: true,
      data: { type: 'StackStateChange', data: { id: 'stk-p', name: 'plex', server_name: 'jason-server', from: 'running', to: 'unhealthy' } },
    });
    clock.advance(30_000);
    await client.post('/webhook?token=sec', {
      level: 'CRITICAL',
      resolved: true,
      data: { type: 'StackStateChange', data: { id: 'stk-p', name: 'plex', server_name: 'jason-server', from: 'unhealthy', to: 'dead' } },
    });
    clock.advance(30_000);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, 'homelab.stack.unhealthy');
    assert.deepEqual(events[0]!.data, {
      stackId: 'stk-p',
      stack: 'plex',
      server: 'jason-server',
      from: 'running',
      to: 'dead',
      level: 'CRITICAL',
    });

    // StackUnhealthy (Komodo v2.4 dwell-filtered healthcheck failure) emits immediately when open and ignores resolved close.
    const healthFail = await client.post('/webhook?token=sec', {
      level: 'WARNING',
      resolved: false,
      data: { type: 'StackUnhealthy', data: { id: 'stk-api', name: 'api', server_name: 'jason-server', services: ['authentik-server'] } },
    });
    assert.equal(healthFail.status, 200);
    assert.equal(events.length, 2);
    assert.equal(events[1]!.type, 'homelab.stack.unhealthy');
    assert.deepEqual(events[1]!.data, {
      stackId: 'stk-api',
      stack: 'api',
      server: 'jason-server',
      from: 'unknown',
      to: 'unhealthy',
      services: ['authentik-server'],
      level: 'WARNING',
    });
    const healthResolved = await client.post('/webhook?token=sec', {
      level: 'OK',
      resolved: true,
      data: { type: 'StackUnhealthy', data: { id: 'stk-api', name: 'api', server_name: 'jason-server', services: ['authentik-server'] } },
    });
    assert.equal(healthResolved.status, 200);
    assert.equal(events.length, 2);

    // ServerUnreachable emits immediately when unresolved, ignores when resolved.
    const down = await client.post('/webhook?token=sec', {
      level: 'CRITICAL',
      resolved: false,
      data: { type: 'ServerUnreachable', data: { id: 'srv-1', name: 'jason-server', region: 'home', err: { error: 'connection refused' } } },
    });
    assert.equal(down.status, 200);
    assert.equal(events.length, 3);
    assert.equal(events[2]!.type, 'homelab.server.unreachable');
    assert.deepEqual(events[2]!.data, {
      serverId: 'srv-1',
      server: 'jason-server',
      region: 'home',
      error: 'connection refused',
      level: 'CRITICAL',
    });

    const backUp = await client.post('/webhook?token=sec', {
      level: 'OK',
      resolved: true,
      data: { type: 'ServerUnreachable', data: { id: 'srv-1', name: 'jason-server' } },
    });
    assert.equal(backUp.status, 200);
    assert.equal(events.length, 3);

    // Pending timers are cleared on app.stop() with no emissions afterwards.
    await client.post('/webhook?token=sec', { data: { type: 'StackAutoUpdated', data: { name: 'torrent', images: ['sonarr:latest'] } } });
    await client.post('/webhook?token=sec', { data: { type: 'StackStateChange', data: { name: 'api', from: 'running', to: 'unhealthy' } } });
    assert.equal(clock.pendingCount(), 2);
    await app.stop?.();
    assert.equal(clock.pendingCount(), 0);
    clock.advance(600_000);
    assert.equal(events.length, 3);

    // Zero debounce/grace windows emit immediately with 200 and schedule no timers.
    const immediateClock = makeFakeClock();
    const immediate = makeHarness({
      env: { ...DEFAULT_ENV, HOMELAB_WEBHOOK_SECRET: 'sec' },
      now: immediateClock.now,
      setTimer: immediateClock.setTimer,
      webhookDebounceMs: 0,
      unhealthyGraceMs: 0,
    });
    const immUpdate = await immediate.client.post('/webhook?token=sec', {
      data: { type: 'StackAutoUpdated', data: { name: 'torrent', images: ['sonarr:latest'] } },
    });
    assert.equal(immUpdate.status, 200);
    assert.deepEqual(immUpdate.json, { ok: true, action: 'emitted', alertType: 'StackAutoUpdated' });
    const immHealth = await immediate.client.post('/webhook?token=sec', {
      level: 'WARNING',
      data: { type: 'StackStateChange', data: { name: 'plex', from: 'running', to: 'unhealthy' } },
    });
    assert.equal(immHealth.status, 200);
    assert.deepEqual(immHealth.json, { ok: true, action: 'emitted', alertType: 'StackStateChange' });
    assert.equal(immediateClock.pendingCount(), 0);
    assert.deepEqual(immediate.events.map((e) => e.type), ['homelab.updates.detected', 'homelab.stack.unhealthy']);
  });

  it('fetches Komodo update details with stage logs while redacting compose config secrets and truncating oversized output', async () => {
    const hugeStderr = `${'x'.repeat(5_000)}TAIL_REGISTRY_RATE_LIMIT_ERROR`;
    const { client, mcp } = makeHarness({
      overrides: {
        '/read/GetUpdate': (body) => {
          if (body.id === 'missing') return jsonRes({ error: 'update not found' }, 404);
          if (body.id === 'upd-empty') {
            return jsonRes({ _id: { $oid: 'upd-empty' }, operation: 'BackupCoreDatabase', status: 'Complete', success: true, start_ts: 100 });
          }
          return jsonRes({
            _id: { $oid: String(body.id) },
            operation: 'DeployStackService',
            target: { type: 'Stack', id: 'stk-1' },
            status: 'Complete',
            success: false,
            operator: '000000000000000000000004',
            start_ts: 1_798_531_240_274,
            end_ts: 1_798_531_244_565,
            no_op: false,
            logs: [
              {
                stage: 'Service/s',
                command: '',
                stdout: 'Execution requested for Stack service/s radarr',
                stderr: '',
                success: true,
                start_ts: 1_798_531_240_276,
                end_ts: 1_798_531_240_276,
              },
              {
                stage: 'Compose Config',
                command: 'docker compose -p torrent -f compose.yaml --env-file .env config',
                stdout: `services:\n  gluetun:\n    environment:\n      WIREGUARD_PRIVATE_KEY: ${SECRET_VALUE}\n`,
                stderr: 'warning: minor compose warning',
                success: true,
                start_ts: 1_798_531_240_281,
                end_ts: 1_798_531_240_413,
              },
              {
                stage: 'Stack Config',
                command: 'docker stack config -c compose.yaml',
                stdout: `services:\n  api:\n    environment:\n      TOKEN: ${SECRET_VALUE}\n`,
                stderr: '',
                success: true,
                start_ts: 1_798_531_240_414,
                end_ts: 1_798_531_240_415,
              },
              {
                stage: 'Custom Check',
                command: 'docker compose -p torrent config --services',
                stdout: `LEAKED=${SECOND_SECRET}`,
                stderr: '',
                success: true,
                start_ts: 1_798_531_240_415,
                end_ts: 1_798_531_240_416,
              },
              {
                stage: 'Compose Pull',
                command: 'docker compose -p torrent pull -- radarr',
                stdout: '',
                stderr: hugeStderr,
                success: false,
                start_ts: 1_798_531_240_416,
                end_ts: 1_798_531_244_108,
              },
            ],
          });
        },
      },
    });

    const httpRes = await client.get('/updates/upd-radarr-fail');
    assert.equal(httpRes.status, 200);
    const detail = httpRes.json as {
      id: string;
      operation: string;
      targetType: string;
      targetId: string;
      success: boolean;
      username: string;
      noOp?: boolean;
      logs: Array<{ stage: string; command: string; stdout: string; stderr: string; success: boolean }>;
    };
    assert.equal(detail.id, 'upd-radarr-fail');
    assert.equal(detail.operation, 'DeployStackService');
    assert.equal(detail.targetType, 'Stack');
    assert.equal(detail.targetId, 'stk-1');
    assert.equal(detail.success, false);
    assert.equal(detail.username, '000000000000000000000004');
    assert.equal(detail.noOp, false);
    assert.equal(detail.logs.length, 5);
    assert.equal(detail.logs[0]!.stdout, 'Execution requested for Stack service/s radarr');
    assert.match(detail.logs[1]!.stdout, /redacted/i);
    assert.equal(detail.logs[1]!.stderr, 'warning: minor compose warning');
    assert.match(detail.logs[2]!.stdout, /redacted/i);
    assert.match(detail.logs[3]!.stdout, /redacted/i);
    assert.equal(httpRes.text.includes(SECRET_VALUE), false);
    assert.equal(httpRes.text.includes(SECOND_SECRET), false);
    assert.match(detail.logs[4]!.stderr, /^\.\.\.\[truncated\]\n/);
    assert.match(detail.logs[4]!.stderr, /TAIL_REGISTRY_RATE_LIMIT_ERROR$/);
    assert.equal(detail.logs[4]!.success, false);

    const mcpRes = await mcp.callTool('homelab_get_update', { id: 'upd-radarr-fail' });
    assert.equal(mcpRes.isError, false);
    assert.equal(mcpRes.text.includes(SECRET_VALUE), false);
    assert.equal(mcpRes.text.includes(SECOND_SECRET), false);
    assert.match(mcpRes.text, /TAIL_REGISTRY_RATE_LIMIT_ERROR/);

    const emptyRes = await mcp.callTool('homelab_get_update', { id: 'upd-empty' });
    assert.equal(emptyRes.isError, false);
    assert.deepEqual((JSON.parse(emptyRes.text) as { logs: unknown[] }).logs, []);

    const badArgRes = await mcp.callTool('homelab_get_update', { id: '   ' });
    assert.equal(badArgRes.isError, true);
    assert.match(badArgRes.text, /id is required/);

    const missingRes = await client.get('/updates/missing');
    assert.equal(missingRes.status, 404);

    const wrongMethod = await client.post('/updates/upd-radarr-fail', {});
    assert.equal(wrongMethod.status, 405);
  });
});
