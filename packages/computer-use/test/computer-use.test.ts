import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { afterEach, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  assertAllowedAndroidTarget,
  assertAllowedTargetUrl,
  buildPlaytestPrompt,
  computerUseSessionExtensions,
  computerUseSettingsProblems,
  createAndroidDriver,
  createComputerUseApp,
  createPlaywrightDriver,
  inferGameLabel,
  manifest,
  parseAllowedHosts,
  parseComputerActions,
  playtestReportKind,
  playtestSessionKey,
  resolveComputerDriver,
  resolveComputerDrivers,
  type ComputerDriver,
  type ComputerSessionSummary,
} from '../src/index.ts';

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

async function listen(handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<unknown> | void) {
  const srv = createServer((req, res) => { void handler(req, res); });
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

const SAMPLE_SESSION: ComputerSessionSummary = {
  id: 'player-1',
  url: 'http://games:3000/games/quackstorm',
  title: 'Quackstorm',
  width: 1280,
  height: 720,
  preset: 'desktop',
  actionCount: 2,
  errorCounts: { console: 0, page: 0, network: 0 },
};

const TINY_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

function mockDriver(overrides: Partial<ComputerDriver> = {}): ComputerDriver {
  const sessions = new Map<string, ComputerSessionSummary>([[SAMPLE_SESSION.id, SAMPLE_SESSION]]);
  return {
    kind: 'browser',
    health: async () => ({ ok: true, driver: 'playwright', activeSessions: sessions.size, maxSessions: 4 }),
    listSessions: async () => ({ sessions: [...sessions.values()], maxSessions: 4 }),
    openSession: async (input) => {
      const id = input.id ?? 'session-1';
      const s: ComputerSessionSummary = {
        id,
        url: input.url,
        title: 'Game',
        width: input.width ?? (input.preset === 'mobile' ? 390 : 1280),
        height: input.height ?? (input.preset === 'mobile' ? 844 : 720),
        preset: input.preset ?? 'desktop',
      };
      sessions.set(id, s);
      return {
        session: s,
        screenshot: { mimeType: 'image/jpeg', base64: TINY_JPEG_B64 },
        domHints: [{ tag: 'canvas', id: 'game-canvas', x: 0, y: 0, width: 1280, height: 720, centerX: 640, centerY: 360, isCanvas: true }],
        recentErrors: { consoleErrors: [], pageErrors: [], networkErrors: [] },
      };
    },
    runActions: async (id) => ({
      session: sessions.get(id) ?? SAMPLE_SESSION,
      screenshot: { mimeType: 'image/jpeg', base64: TINY_JPEG_B64 },
      newErrors: { consoleErrors: [], pageErrors: [], networkErrors: [] },
    }),
    screenshot: async (id) => ({
      session: sessions.get(id) ?? SAMPLE_SESSION,
      screenshot: { mimeType: 'image/jpeg', base64: TINY_JPEG_B64 },
    }),
    screenshotBinary: async () => ({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), mimeType: 'image/jpeg' }),
    getLogs: async (id) => ({
      session: sessions.get(id) ?? SAMPLE_SESSION,
      console: [{ type: 'info', text: 'Game booted' }],
      pageErrors: [],
      networkErrors: [],
      actions: [{ action: { type: 'click', x: 640, y: 360 }, durationMs: 12 }],
    }),
    getDomHints: async (id) => ({
      session: sessions.get(id) ?? SAMPLE_SESSION,
      elements: [{ tag: 'button', text: 'Start', x: 540, y: 320, width: 200, height: 50, centerX: 640, centerY: 345 }],
    }),
    closeSession: async (id) => {
      sessions.delete(id);
      return { ok: true, closed: id };
    },
    ...overrides,
  };
}

test('policy validates settings, parses allowedHosts, blocks metadata/trailing-dot/non-http schemes, and DNS-verifies public URLs', async () => {
  assert.deepEqual(computerUseSettingsProblems(undefined), []);
  assert.deepEqual(computerUseSettingsProblems({
    driver: 'browser',
    url: 'http://computer-use:3010',
    allowedHosts: 'games, games:3000',
    allowPublicUrls: false,
    defaultGrid: false,
  }), []);
  assert.ok(computerUseSettingsProblems({ driver: 'ios', url: 'ftp://x', allowPublicUrls: 'yes', extra: 1 }).length >= 4);

  const hosts = parseAllowedHosts('Games., games:3000\nhttps://games.jasonfagerberg.duckdns.org/play, localhost');
  assert.deepEqual(hosts, ['games', 'games:3000', 'games.jasonfagerberg.duckdns.org', 'localhost']);

  assert.equal(await assertAllowedTargetUrl('http://games:3000/games/quackstorm', { allowedHosts: hosts, allowPublicUrls: false }), 'http://games:3000/games/quackstorm');
  assert.equal(await assertAllowedTargetUrl('https://games.jasonfagerberg.duckdns.org/games/blackjack', { allowedHosts: hosts, allowPublicUrls: false }), 'https://games.jasonfagerberg.duckdns.org/games/blackjack');

  await assert.rejects(() => assertAllowedTargetUrl('file:///etc/passwd', { allowedHosts: hosts, allowPublicUrls: true }), /http:\/\/ or https:\/\//);
  await assert.rejects(() => assertAllowedTargetUrl('javascript:alert(1)', { allowedHosts: hosts, allowPublicUrls: true }), /http:\/\/ or https:\/\//);
  await assert.rejects(() => assertAllowedTargetUrl('data:text/html,hi', { allowedHosts: hosts, allowPublicUrls: true }), /http:\/\/ or https:\/\//);
  await assert.rejects(() => assertAllowedTargetUrl('http://169.254.169.254/latest/meta-data/', { allowedHosts: ['169.254.169.254'], allowPublicUrls: true }), /cloud metadata/);
  await assert.rejects(() => assertAllowedTargetUrl('http://metadata.google.internal/computeMetadata/v1/', { allowedHosts: ['metadata.google.internal'], allowPublicUrls: true }), /cloud metadata/);
  // Trailing-dot bypass regression checks
  await assert.rejects(() => assertAllowedTargetUrl('http://metadata.google.internal./computeMetadata/v1/', { allowedHosts: ['metadata.google.internal'], allowPublicUrls: true }), /cloud metadata/);
  await assert.rejects(() => assertAllowedTargetUrl('http://localhost./secret', { allowedHosts: ['games:3000'], allowPublicUrls: true }), /not a public host/);
  await assert.rejects(() => assertAllowedTargetUrl('https://example.com', { allowedHosts: hosts, allowPublicUrls: false }), /not in allowedHosts/);

  // Public URLs require DNS resolution to public IPs; private/loopback DNS records are blocked.
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const loopbackLookup = async () => [{ address: '127.0.0.1', family: 4 }];
  const rfc1918Lookup = async () => [{ address: '10.0.0.1', family: 4 }];
  assert.equal(await assertAllowedTargetUrl('https://example.com/game', { allowedHosts: ['games:3000'], allowPublicUrls: true, lookup: publicLookup }), 'https://example.com/game');
  await assert.rejects(() => assertAllowedTargetUrl('https://rebind.example/game', { allowedHosts: ['games:3000'], allowPublicUrls: true, lookup: loopbackLookup }), /non-public address/);
  await assert.rejects(() => assertAllowedTargetUrl('https://internal.example/game', { allowedHosts: ['games:3000'], allowPublicUrls: true, lookup: rfc1918Lookup }), /non-public address/);
  await assert.rejects(() => assertAllowedTargetUrl('http://10.0.0.5:8080/', { allowedHosts: ['games:3000'], allowPublicUrls: true, lookup: publicLookup }), /not a public host/);
  await assert.rejects(() => assertAllowedTargetUrl('http://komodo-core:9120/', { allowedHosts: ['games:3000'], allowPublicUrls: true, lookup: publicLookup }), /not a public host/);
});

test('parseComputerActions validates action unions, caps at 20, and enforces URL policy on navigate', async () => {
  const policy = { allowedHosts: ['games:3000'], allowPublicUrls: false };
  const parsed = await parseComputerActions([
    { type: 'click', x: 100, y: 200 },
    { type: 'drag', fromX: 10, fromY: 20, toX: 300, toY: 400, steps: 12, durationMs: 250 },
    { type: 'hold', x: 50, y: 60, durationMs: 500 },
    { type: 'key_hold', key: 'Space', durationMs: 300 },
    { type: 'navigate', url: 'http://games:3000/games/battleship' },
    { type: 'reload' },
  ], policy);
  assert.equal(parsed.length, 6);
  await assert.rejects(() => parseComputerActions([{ type: 'navigate', url: 'https://evil.example/' }], policy), /not in allowedHosts/);
  await assert.rejects(() => parseComputerActions([], policy), /1 to 20/);
  await assert.rejects(() => parseComputerActions(Array.from({ length: 21 }, () => ({ type: 'reload' })), policy), /1 to 20/);
});

test('createPlaywrightDriver sends Bearer auth (except /health) and resolves future android driver seam cleanly', async () => {
  const seen: Array<{ method: string; url: string; auth: string | null }> = [];
  const sidecarUrl = await listen((req, res) => {
    seen.push({ method: req.method ?? 'GET', url: req.url ?? '/', auth: req.headers.authorization ?? null });
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, driver: 'playwright', activeSessions: 1, maxSessions: 4 }));
      return;
    }
    if (req.url === '/sessions' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sessions: [SAMPLE_SESSION], maxSessions: 4 }));
      return;
    }
    if (req.url?.startsWith('/sessions/player-1/screenshot') && !req.url.includes('encoding=base64')) {
      res.writeHead(200, { 'content-type': 'image/jpeg' }).end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'session not found' }));
  });

  const driver = createPlaywrightDriver({ baseUrl: sidecarUrl, apiToken: 'secret-tok' });
  const health = await driver.health();
  assert.equal(health.ok, true);
  assert.equal(seen[0]?.auth, null, '/health should not require auth header');

  const list = await driver.listSessions();
  assert.equal(list.sessions.length, 1);
  assert.equal(seen[1]?.auth, 'Bearer secret-tok');

  const bin = await driver.screenshotBinary('player-1', { fresh: true, grid: false, format: 'jpeg' });
  assert.equal(bin.mimeType, 'image/jpeg');
  assert.equal(bin.buffer.length, 4);

  const androidRes = resolveComputerDriver({ driver: 'android' }, {});
  assert.equal(androidRes.driver, undefined);
  assert.match(androidRes.reason ?? '', /COMPUTER_USE_ANDROID_URL/);

  const androidResolved = resolveComputerDriver({ driver: 'android', androidUrl: sidecarUrl }, {});
  assert.equal(androidResolved.driver?.kind, 'android');

  const both = resolveComputerDrivers(
    { url: sidecarUrl, androidUrl: sidecarUrl },
    { COMPUTER_USE_API_TOKEN: 'secret-tok' },
  );
  assert.equal(both.defaultKind, 'browser');
  assert.equal(both.drivers.browser?.kind, 'browser');
  assert.equal(both.drivers.android?.kind, 'android');
});

test('createPlaywrightDriver normalizes live sidecar payloads (viewport, lastActiveAt, errorCount, flat actions, failure/at)', async () => {
  const sidecarSession = {
    id: 'bj-p1',
    url: 'http://games:3000/games/blackjack',
    title: 'Blackjack',
    viewport: { width: 1280, height: 720 },
    preset: 'desktop',
    lastActiveAt: '2026-11-01T12:00:00Z',
    actionCount: 2,
    errorCount: 3,
  };
  const sidecarUrl = await listen((req, res) => {
    if (req.url === '/sessions' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sessions: [sidecarSession], maxSessions: 4 }));
      return;
    }
    if (req.url === '/sessions/bj-p1/logs' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        session: sidecarSession,
        console: [{ at: '2026-11-01T12:00:01Z', type: 'error', text: 'Failed to join table' }],
        pageErrors: [{ at: '2026-11-01T12:00:02Z', message: 'TypeError: cannot read hand' }],
        networkErrors: [{ at: '2026-11-01T12:00:03Z', url: 'http://games:3000/ws', method: 'GET', failure: 'net::ERR_CONNECTION_REFUSED' }],
        actions: [
          { at: '2026-11-01T12:00:00Z', type: 'click', x: 640, y: 360, durationMs: 15 },
          { at: '2026-11-01T12:00:04Z', action: { type: 'press', key: 'Space' }, durationMs: 8 },
        ],
      }));
      return;
    }
    if (req.url === '/sessions/bj-p1/action' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        session: sidecarSession,
        screenshot: { mimeType: 'image/jpeg', base64: TINY_JPEG_B64 },
        newErrors: {
          consoleErrors: [{ at: '2026-11-01T12:00:05Z', type: 'error', text: 'Audio blocked' }],
          pageErrors: [],
          networkErrors: [{ at: '2026-11-01T12:00:06Z', url: 'http://games:3000/api', method: 'POST', failure: 'timeout' }],
        },
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }));
  });

  const driver = createPlaywrightDriver({ baseUrl: sidecarUrl });
  const list = await driver.listSessions();
  const s = list.sessions[0]!;
  assert.equal(s.width, 1280);
  assert.equal(s.height, 720);
  assert.deepEqual(s.viewport, { width: 1280, height: 720 });
  assert.equal(s.lastActivityAt, '2026-11-01T12:00:00Z');
  assert.equal(s.lastActiveAt, '2026-11-01T12:00:00Z');
  assert.equal(s.errorCount, 3);
  assert.deepEqual(s.errorCounts, { console: 3, page: 0, network: 0 });

  const logs = await driver.getLogs('bj-p1');
  assert.equal(logs.session.width, 1280);
  assert.equal(logs.session.height, 720);
  assert.equal(logs.console[0]?.timestamp, '2026-11-01T12:00:01Z');
  assert.equal(logs.pageErrors[0]?.timestamp, '2026-11-01T12:00:02Z');
  assert.equal(logs.networkErrors[0]?.failureText, 'net::ERR_CONNECTION_REFUSED');
  assert.equal(logs.networkErrors[0]?.timestamp, '2026-11-01T12:00:03Z');
  assert.deepEqual(logs.actions[0], {
    at: '2026-11-01T12:00:00Z',
    action: { type: 'click', x: 640, y: 360 },
    durationMs: 15,
  });
  assert.deepEqual(logs.actions[1], {
    at: '2026-11-01T12:00:04Z',
    action: { type: 'press', key: 'Space' },
    durationMs: 8,
  });

  const act = await driver.runActions('bj-p1', { actions: [{ type: 'click', x: 10, y: 20 }] });
  assert.equal(act.session.width, 1280);
  assert.equal(act.newErrors.consoleErrors[0]?.timestamp, '2026-11-01T12:00:05Z');
  assert.equal(act.newErrors.networkErrors[0]?.failureText, 'timeout');
});

test('createComputerUseApp serves overview, sessions, binary frame proxy with defaultGrid, actions, and playtest launch', async () => {
  const openPayloads: unknown[] = [];
  const frameOpts: unknown[] = [];
  const submitted: Array<{ url: string; body: Record<string, unknown> }> = [];
  const baseDriver = mockDriver();
  const driver = mockDriver({
    openSession: async (input) => {
      openPayloads.push(input);
      return baseDriver.openSession(input);
    },
    screenshotBinary: async (id, opts) => {
      frameOpts.push(opts);
      return baseDriver.screenshotBinary(id, opts);
    },
  });
  const distributorFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === 'POST') {
      submitted.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown> });
      return new Response(JSON.stringify({ submissionId: 'sub-1', status: 'placed' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const app = createComputerUseApp(
    {
      settings: { allowedHosts: 'games, games:3000' },
      env: {},
      distributorUrl: 'http://dist.local',
      fetch: distributorFetch,
    },
    { driver, now: () => 1_700_000_000_000 },
  );
  const appUrl = await listen((req, res) => app.handle(req, res));

  // Overview
  const ov = await (await fetch(`${appUrl}/overview`)).json() as { configured: boolean; defaultGrid: boolean; sessions: ComputerSessionSummary[] };
  assert.equal(ov.configured, true);
  assert.equal(ov.defaultGrid, false, 'defaultGrid must default to false per Anthropic computer-use benchmarks');
  assert.equal(ov.sessions.length, 1);

  // Open session applies defaultGrid=false and rejects disallowed hosts
  const badOpen = await fetch(`${appUrl}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://evil.example/play' }),
  });
  assert.equal(badOpen.status, 400);

  const okOpen = await fetch(`${appUrl}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'player-2', url: 'http://games:3000/games/blackjack', preset: 'mobile' }),
  });
  assert.equal(okOpen.status, 200);
  assert.equal((openPayloads[0] as { grid?: boolean }).grid, false);

  // Binary frame proxy sets Cache-Control: no-store and applies defaultGrid when omitted
  const frameRes = await fetch(`${appUrl}/sessions/player-1/frame?fresh=true`);
  assert.equal(frameRes.status, 200);
  assert.equal(frameRes.headers.get('content-type'), 'image/jpeg');
  assert.equal(frameRes.headers.get('cache-control'), 'no-store');
  assert.equal((frameOpts[0] as { grid?: boolean }).grid, false);

  // Launch playtest session
  const ptRes = await fetch(`${appUrl}/playtest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'http://games:3000/games/quackstorm', notes: 'Test mobile taps' }),
  });
  assert.equal(ptRes.status, 200);
  const ptJson = await ptRes.json() as { sessionKey: string; game: string; created: boolean };
  assert.equal(ptJson.sessionKey, 'playtest:quackstorm');
  assert.equal(ptJson.game, 'Quackstorm');
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0]?.body.skills, ['game-playtest']);
  assert.match(typeof submitted[0]?.body.input === 'string' ? submitted[0].body.input : '', /^Playtest \*\*Quackstorm\*\* at `http:\/\/games:3000\/games\/quackstorm`\./);
  assert.doesNotMatch(typeof submitted[0]?.body.input === 'string' ? submitted[0].body.input : '', /Load the/i);

  // Unconfigured app fails fast with 503 on POST /playtest without calling distributor
  let unconfiguredDistributorCalls = 0;
  const unconfiguredApp = createComputerUseApp({
    settings: { allowedHosts: 'games:3000' },
    env: {},
    distributorUrl: 'http://dist.local',
    fetch: async () => { unconfiguredDistributorCalls++; return new Response('ok'); },
  });
  const unconfiguredUrl = await listen((req, res) => unconfiguredApp.handle(req, res));
  const failPt = await fetch(`${unconfiguredUrl}/playtest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'http://games:3000/games/quackstorm' }),
  });
  assert.equal(failPt.status, 503);
  assert.equal(unconfiguredDistributorCalls, 0);
});

test('DELETE /sessions and computer_close({ all: true }) keep closing remaining sessions on partial failure', async () => {
  const closedIds: string[] = [];
  const driver = mockDriver({
    listSessions: async () => ({
      sessions: [SAMPLE_SESSION, { ...SAMPLE_SESSION, id: 'player-2' }],
      maxSessions: 4,
    }),
    closeSession: async (id) => {
      if (id === 'player-1') throw new Error('sidecar timeout');
      closedIds.push(id);
      return { ok: true, closed: id };
    },
  });
  const app = createComputerUseApp(
    { settings: { allowedHosts: 'games:3000' }, env: {}, distributorUrl: 'http://dist.local', fetch },
    { driver },
  );
  const appUrl = await listen((req, res) => app.handle(req, res));

  const tools = computerUseSessionExtensions({ endpoint: { url: appUrl, token: 'tok' }, deferred: true })[0]!.tools!;
  const closeTool = tools.find((t) => t.name === 'computer_close')!;
  const res = await closeTool.execute({ all: true } as never, {} as never, BACKGROUND_CONTEXT);
  assert.equal(res.isError, true);
  assert.deepEqual(closedIds, ['player-2']);
  const firstOutput = res.output?.[0];
  assert.ok(firstOutput && firstOutput.type === 'text');
  const payload = JSON.parse(firstOutput.text) as { ok: boolean; closed: string[]; errors: Array<{ id: string; error: string }> };
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.closed, ['player-2']);
  assert.equal(payload.errors.length, 1);
  assert.equal(payload.errors[0]?.id, 'player-1');
  assert.match(payload.errors[0]?.error ?? '', /sidecar timeout/);
});

test('session tools return text-before-image Content blocks, support action shorthand and close all, and register playtest.report', async () => {
  const driver = mockDriver();
  const app = createComputerUseApp(
    { settings: { allowedHosts: 'games:3000' }, env: {}, distributorUrl: 'http://dist.local', fetch },
    { driver },
  );
  const appUrl = await listen((req, res) => app.handle(req, res));

  const exts = computerUseSessionExtensions({ endpoint: { url: appUrl, token: 'tok' }, deferred: true });
  assert.equal(exts.length, 2);
  const tools = exts[0]!.tools!;
  assert.equal(tools.length, 7);
  for (const t of tools) assert.equal(t.deferred, true);

  const byName = new Map(tools.map((t) => [t.name, t]));
  const openRes = await byName.get('computer_open')!.execute(
    { id: 'player-1', url: 'http://games:3000/games/quackstorm', preset: 'desktop' } as never,
    {} as never,
    BACKGROUND_CONTEXT,
  );
  assert.equal(openRes.isError, undefined);
  assert.equal(openRes.output?.[0]?.type, 'text', 'TextContent must precede ImageContent');
  assert.equal(openRes.output?.[1]?.type, 'image');

  // Single-action shorthand
  const actRes = await byName.get('computer_action')!.execute(
    { id: 'player-1', type: 'click', x: 640, y: 360 } as never,
    {} as never,
    BACKGROUND_CONTEXT,
  );
  assert.equal(actRes.isError, undefined);
  assert.equal(actRes.output?.[0]?.type, 'text');
  assert.equal(actRes.output?.[1]?.type, 'image');

  // Close all active sessions
  const closeRes = await byName.get('computer_close')!.execute({ all: true } as never, {} as never, BACKGROUND_CONTEXT);
  assert.equal(closeRes.isError, undefined);
  assert.match(JSON.stringify(closeRes.output), /player-1/);

  // Manifest defaults & artifact validation
  assert.equal(manifest.trust, undefined, 'computer-use must remain private (default trust)');
  assert.equal(manifest.configSchema?.find((f) => f.key === 'defaultGrid')?.default, false);
  assert.ok(manifest.pages?.some((p) => p.method === 'GET' && p.path instanceof RegExp && p.path.test('/sessions/p1/screenshot')));
  assert.ok(manifest.pages?.some((p) => p.method === 'DELETE' && p.path === '/sessions'));
  const validReport = JSON.stringify({
    game: 'Quackstorm',
    url: 'http://games:3000/games/quackstorm',
    verdict: 'pass',
    viewportsTested: ['desktop (1280x720)', 'mobile (390x844)'],
    summary: 'Core game loop works cleanly on desktop and mobile.',
    checks: [{ name: 'Boot', passed: true }],
    bugs: [],
    consoleErrorCount: 0,
    networkErrorCount: 0,
  });
  assert.deepEqual(playtestReportKind.validate!(validReport), []);
  assert.match(playtestReportKind.summarize!(validReport), /Quackstorm: Pass/);
  assert.equal(inferGameLabel('http://games:3000/games/kings-corner').game, 'Kings Corner');
  assert.equal(playtestSessionKey('Kings Corner'), 'playtest:kings-corner');
  assert.match(buildPlaytestPrompt({ url: 'http://games:3000/games/quackstorm', game: 'Quackstorm' }), /deliver_artifact/);
});

test('Android driver target validation, side-by-side multi-driver routing, APK policy, and playtest launch', async () => {
  assert.deepEqual(computerUseSettingsProblems({
    driver: 'browser',
    url: 'http://computer-use:3010',
    androidUrl: 'http://computer-use-android:3011',
  }), []);
  assert.ok(computerUseSettingsProblems({ androidUrl: 'ftp://bad' }).length >= 1);

  const policy = { allowedHosts: ['games:3000', 'github.com'], allowPublicUrls: false };
  assert.equal(
    await assertAllowedAndroidTarget('android://com.wit.jasonfagerberg.nightsout', policy),
    'android://com.wit.jasonfagerberg.nightsout',
  );
  assert.equal(
    await assertAllowedAndroidTarget('android://com.wit.jasonfagerberg.nightsout/.main.MainActivity', policy),
    'android://com.wit.jasonfagerberg.nightsout/.main.MainActivity',
  );
  assert.equal(
    await assertAllowedAndroidTarget('http://games:3000/games/quackstorm', policy),
    'http://games:3000/games/quackstorm',
  );
  await assert.rejects(() => assertAllowedAndroidTarget('android://bad;pkg', policy), /invalid Android package/);
  await assert.rejects(() => assertAllowedAndroidTarget('file:///etc/passwd', policy), /android:\/\/|http/);

  const androidOpened: unknown[] = [];
  const androidActions: unknown[] = [];
  const browserClosed: string[] = [];
  const androidClosed: string[] = [];
  const submitted: Array<Record<string, unknown>> = [];

  const browserDriver = mockDriver({
    kind: 'browser',
    closeSession: async (id) => { browserClosed.push(id); return { ok: true, closed: id }; },
  });
  const androidSession: ComputerSessionSummary = {
    id: 'nightsout-1',
    driver: 'android',
    url: 'android://com.wit.jasonfagerberg.nightsout',
    title: 'com.wit.jasonfagerberg.nightsout',
    width: 1080,
    height: 2280,
    preset: 'mobile',
    hasTouch: true,
    actionCount: 0,
    errorCounts: { console: 0, page: 0, network: 0 },
  };
  const androidSessions = new Map<string, ComputerSessionSummary>();
  const androidDriver = mockDriver({
    kind: 'android',
    health: async () => ({ ok: true, driver: 'android', activeSessions: androidSessions.size, maxSessions: 1 }),
    listSessions: async () => ({ sessions: [...androidSessions.values()], maxSessions: 1 }),
    openSession: async (input) => {
      androidOpened.push(input);
      const s = { ...androidSession, id: input.id ?? 'nightsout-1', url: input.url };
      androidSessions.set(s.id, s);
      return {
        session: s,
        screenshot: { mimeType: 'image/jpeg', base64: TINY_JPEG_B64 },
        domHints: [{ tag: 'Button', role: 'button', text: 'Add Drink', x: 100, y: 200, width: 400, height: 120, centerX: 300, centerY: 260 }],
        recentErrors: { consoleErrors: [], pageErrors: [], networkErrors: [] },
      };
    },
    runActions: async (id, input) => {
      androidActions.push({ id, input });
      return {
        session: androidSessions.get(id) ?? androidSession,
        screenshot: { mimeType: 'image/jpeg', base64: TINY_JPEG_B64 },
        newErrors: { consoleErrors: [], pageErrors: [], networkErrors: [] },
      };
    },
    closeSession: async (id) => {
      androidSessions.delete(id);
      androidClosed.push(id);
      return { ok: true, closed: id };
    },
  });

  const app = createComputerUseApp(
    {
      settings: { allowedHosts: 'games:3000, github.com' },
      env: {},
      distributorUrl: 'http://dist.local',
      fetch: async (_url, init) => {
        if (init?.method === 'POST') {
          submitted.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>);
          return new Response(JSON.stringify({ submissionId: 'sub-2', status: 'placed' }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    },
    { drivers: { browser: browserDriver, android: androidDriver }, now: () => 1_700_000_000_000 },
  );
  const appUrl = await listen((req, res) => app.handle(req, res));

  // Open an Android session via package + apkUrl via computer_open tool (no url required).
  const tools = computerUseSessionExtensions({ endpoint: { url: appUrl, token: 'tok' }, deferred: true })[0]!.tools!;
  const byName = new Map(tools.map((t) => [t.name, t]));
  const openRes = await byName.get('computer_open')!.execute(
    {
      id: 'nightsout-1',
      driver: 'android',
      device: 'min',
      package: 'com.wit.jasonfagerberg.nightsout',
      apkUrl: 'https://github.com/fagerbergj/NightsOut/releases/download/v1/app.apk',
      clearData: true,
    } as never,
    {} as never,
    BACKGROUND_CONTEXT,
  );
  assert.equal(openRes.isError, undefined);
  assert.equal(androidOpened.length, 1);
  assert.equal((androidOpened[0] as { url: string }).url, 'android://com.wit.jasonfagerberg.nightsout');
  assert.equal((androidOpened[0] as { device?: string }).device, 'min');
  assert.equal((androidOpened[0] as { clearData?: boolean }).clearData, true);

  // Disallowed apkUrl host is blocked by SSRF policy.
  const badApk = await fetch(`${appUrl}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ package: 'com.wit.jasonfagerberg.nightsout', apkUrl: 'http://169.254.169.254/app.apk' }),
  });
  assert.equal(badApk.status, 400);

  // Overview merges both drivers and tags sessions by driver.
  const ov = await (await fetch(`${appUrl}/overview`)).json() as {
    configured: boolean;
    reachable: boolean;
    drivers: Array<{ kind: string; reachable: boolean }>;
    sessions: ComputerSessionSummary[];
  };
  assert.equal(ov.configured, true);
  assert.equal(ov.reachable, true);
  assert.deepEqual(ov.drivers.map((d) => d.kind), ['browser', 'android']);
  assert.deepEqual(ov.sessions.map((s) => [s.id, s.driver]), [['player-1', 'browser'], ['nightsout-1', 'android']]);

  // Actions on Android session route to Android driver and allow android:// navigate targets.
  const navRes = await byName.get('computer_action')!.execute(
    { id: 'nightsout-1', actions: [{ type: 'press', key: 'Back' }, { type: 'navigate', url: 'android://com.android.settings' }] } as never,
    {} as never,
    BACKGROUND_CONTEXT,
  );
  assert.equal(navRes.isError, undefined);
  assert.equal(androidActions.length, 1);

  // Browser session still rejects android:// navigate targets.
  const badBrowserNav = await fetch(`${appUrl}/sessions/player-1/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ actions: [{ type: 'navigate', url: 'android://com.android.settings' }] }),
  });
  assert.equal(badBrowserNav.status, 400);

  // Android playtest launch auto-detects driver and builds Android prompt.
  const ptRes = await fetch(`${appUrl}/playtest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'android://com.wit.jasonfagerberg.nightsout', game: 'NightsOut' }),
  });
  assert.equal(ptRes.status, 200);
  const ptJson = await ptRes.json() as { sessionKey: string; game: string };
  assert.equal(ptJson.sessionKey, 'playtest:nightsout');
  assert.equal(submitted[0]?.skills, undefined);
  assert.match(typeof submitted[0]?.input === 'string' ? submitted[0].input : '', /Android/i);

  // DELETE /sessions closes sessions across BOTH browser and Android drivers.
  const closeAll = await fetch(`${appUrl}/sessions`, { method: 'DELETE' });
  assert.equal(closeAll.status, 200);
  assert.deepEqual(browserClosed, ['player-1']);
  assert.deepEqual(androidClosed, ['nightsout-1']);

  // createAndroidDriver sets kind === 'android'
  const directAndroid = createAndroidDriver({ baseUrl: 'http://127.0.0.1:9' });
  assert.equal(directAndroid.kind, 'android');
});
