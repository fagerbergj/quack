import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { afterEach, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  assertAllowedTargetUrl,
  buildPlaytestPrompt,
  computerUseSessionExtensions,
  computerUseSettingsProblems,
  createComputerUseApp,
  createPlaywrightDriver,
  inferGameLabel,
  manifest,
  parseAllowedHosts,
  parseComputerActions,
  playtestReportKind,
  playtestSessionKey,
  resolveComputerDriver,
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

test('policy validates settings, parses allowedHosts, blocks metadata/non-http schemes, and enforces allowlist vs allowPublicUrls', () => {
  assert.deepEqual(computerUseSettingsProblems(undefined), []);
  assert.deepEqual(computerUseSettingsProblems({
    driver: 'browser',
    url: 'http://computer-use:3010',
    allowedHosts: 'games, games:3000',
    allowPublicUrls: false,
    defaultGrid: false,
  }), []);
  assert.ok(computerUseSettingsProblems({ driver: 'ios', url: 'ftp://x', allowPublicUrls: 'yes', extra: 1 }).length >= 4);

  const hosts = parseAllowedHosts('Games, games:3000\nhttps://games.jasonfagerberg.duckdns.org/play, localhost');
  assert.deepEqual(hosts, ['games', 'games:3000', 'games.jasonfagerberg.duckdns.org', 'localhost']);

  assert.equal(assertAllowedTargetUrl('http://games:3000/games/quackstorm', { allowedHosts: hosts, allowPublicUrls: false }), 'http://games:3000/games/quackstorm');
  assert.equal(assertAllowedTargetUrl('https://games.jasonfagerberg.duckdns.org/games/blackjack', { allowedHosts: hosts, allowPublicUrls: false }), 'https://games.jasonfagerberg.duckdns.org/games/blackjack');

  assert.throws(() => assertAllowedTargetUrl('file:///etc/passwd', { allowedHosts: hosts, allowPublicUrls: true }), /http:\/\/ or https:\/\//);
  assert.throws(() => assertAllowedTargetUrl('javascript:alert(1)', { allowedHosts: hosts, allowPublicUrls: true }), /http:\/\/ or https:\/\//);
  assert.throws(() => assertAllowedTargetUrl('data:text/html,hi', { allowedHosts: hosts, allowPublicUrls: true }), /http:\/\/ or https:\/\//);
  assert.throws(() => assertAllowedTargetUrl('http://169.254.169.254/latest/meta-data/', { allowedHosts: ['169.254.169.254'], allowPublicUrls: true }), /cloud metadata/);
  assert.throws(() => assertAllowedTargetUrl('http://metadata.google.internal/computeMetadata/v1/', { allowedHosts: ['metadata.google.internal'], allowPublicUrls: true }), /cloud metadata/);
  assert.throws(() => assertAllowedTargetUrl('https://example.com', { allowedHosts: hosts, allowPublicUrls: false }), /not in allowedHosts/);

  // Public URLs permitted only when allowPublicUrls is true, while private IPs & internal names remain blocked unless allowlisted.
  assert.equal(assertAllowedTargetUrl('https://example.com/game', { allowedHosts: ['games:3000'], allowPublicUrls: true }), 'https://example.com/game');
  assert.throws(() => assertAllowedTargetUrl('http://10.0.0.5:8080/', { allowedHosts: ['games:3000'], allowPublicUrls: true }), /not a public host/);
  assert.throws(() => assertAllowedTargetUrl('http://komodo-core:9120/', { allowedHosts: ['games:3000'], allowPublicUrls: true }), /not a public host/);
});

test('parseComputerActions validates action unions, caps at 20, and enforces URL policy on navigate', () => {
  const policy = { allowedHosts: ['games:3000'], allowPublicUrls: false };
  const parsed = parseComputerActions([
    { type: 'click', x: 100, y: 200 },
    { type: 'drag', fromX: 10, fromY: 20, toX: 300, toY: 400, steps: 12, durationMs: 250 },
    { type: 'hold', x: 50, y: 60, durationMs: 500 },
    { type: 'key_hold', key: 'Space', durationMs: 300 },
    { type: 'navigate', url: 'http://games:3000/games/battleship' },
    { type: 'reload' },
  ], policy);
  assert.equal(parsed.length, 6);
  assert.throws(() => parseComputerActions([{ type: 'navigate', url: 'https://evil.example/' }], policy), /not in allowedHosts/);
  assert.throws(() => parseComputerActions([], policy), /1 to 20/);
  assert.throws(() => parseComputerActions(Array.from({ length: 21 }, () => ({ type: 'reload' })), policy), /1 to 20/);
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
  assert.match(androidRes.reason ?? '', /Android \(ADB\)/);
});

test('createComputerUseApp serves overview, sessions, binary frame proxy, actions, and playtest launch with defaultGrid=false', async () => {
  const openPayloads: unknown[] = [];
  const submitted: Array<{ url: string; body: Record<string, unknown> }> = [];
  const driver = mockDriver({
    openSession: async (input) => {
      openPayloads.push(input);
      return mockDriver().openSession(input);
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

  // Binary frame proxy sets Cache-Control: no-store
  const frameRes = await fetch(`${appUrl}/sessions/player-1/frame?fresh=true&grid=false`);
  assert.equal(frameRes.status, 200);
  assert.equal(frameRes.headers.get('content-type'), 'image/jpeg');
  assert.equal(frameRes.headers.get('cache-control'), 'no-store');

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
  assert.match(typeof submitted[0]?.body.input === 'string' ? submitted[0].body.input : '', /game-playtest/);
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
