import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { SESSION_CALL_HEADER, sourcePath, SourcesDoc, type SourceRecord } from '@quack/sdk';
import { appClient, createFakeClock, jsonRes, makeAppContext } from '@quack/sdk/testing';
import {
  assertAllowedBrowserUrl,
  browserApp,
  browserFetchTool,
  browserScreenshotTool,
  browserSettingsProblems,
  manifest,
} from '../src/index.ts';

const PNG_HDR = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAMPLE_HTML = `<!doctype html><html><head><style>body{color:#111}@media (prefers-color-scheme: dark){body{background:#111;color:#eee}}</style></head><body><h1>Preview</h1></body></html>`;
const PUBLIC_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];
const PRIVATE_LOOKUP = async () => [{ address: '192.168.50.186', family: 4 }];

test('browserSettingsProblems and manifest schema validate Crawl4AI config cleanly', () => {
  assert.deepEqual(browserSettingsProblems(undefined), []);
  assert.deepEqual(browserSettingsProblems({ driver: 'crawl4ai', url: 'http://crawl4ai:11235', allowInternalUrls: false }), []);
  assert.ok(browserSettingsProblems({ driver: 'bogus' }).length > 0);
  assert.ok(browserSettingsProblems({ url: 'ftp://bad' }).length > 0);
  assert.ok(browserSettingsProblems({ allowInternalUrls: 'yes' }).length > 0);
  assert.ok(browserSettingsProblems({ extra: 1 }).length > 0);

  const schemaKeys = new Map((manifest.configSchema ?? []).map((f) => [f.key, f]));
  assert.equal(schemaKeys.get('driver')?.default, 'crawl4ai');
  assert.equal(schemaKeys.get('url')?.kind, 'url');
  assert.equal(schemaKeys.get('apiToken')?.envVar, 'CRAWL4AI_API_TOKEN');
  assert.equal(schemaKeys.get('allowInternalUrls')?.default, false);
});

test('assertAllowedBrowserUrl blocks private/tailnet IPs and embedded credentials unless allowInternalUrls is enabled', async () => {
  assert.equal(await assertAllowedBrowserUrl('https://example.com/docs', { lookup: PUBLIC_LOOKUP }), 'https://example.com/docs');
  await assert.rejects(assertAllowedBrowserUrl('file:///etc/passwd', { lookup: PUBLIC_LOOKUP }), /http/);
  await assert.rejects(assertAllowedBrowserUrl('https://user:pass@example.com', { lookup: PUBLIC_LOOKUP }), /credentials/);
  await assert.rejects(assertAllowedBrowserUrl('http://127.0.0.1:9120', { lookup: PRIVATE_LOOKUP }), /non-public|private/i);
  await assert.rejects(assertAllowedBrowserUrl('http://komodo-core:9120', { lookup: PRIVATE_LOOKUP }), /non-public|private/i);
  assert.equal(
    await assertAllowedBrowserUrl('http://quack-v1:8080/', { allowInternalUrls: true, lookup: PRIVATE_LOOKUP }),
    'http://quack-v1:8080/',
  );
});

test('browserApp serves GET /status, POST /screenshot (HTML and URL), and POST /extract with SSRF enforcement', async () => {
  const unconfigured = appClient(browserApp(makeAppContext({ settings: {} })));
  const statusOff = await unconfigured.get<{ configured: boolean; driver: string; allowInternalUrls: boolean }>('/status');
  assert.equal(statusOff.status, 200);
  assert.deepEqual(statusOff.json, { configured: false, driver: 'crawl4ai', allowInternalUrls: false });
  assert.equal((await unconfigured.post('/screenshot', { html: SAMPLE_HTML }, { [SESSION_CALL_HEADER]: 's1' })).status, 503);

  const seen: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  const fakeCrawl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    seen.push({ url, auth: new Headers(init?.headers).get('authorization'), body });
    if (!((body.crawler_config as { params?: { screenshot?: boolean } })?.params?.screenshot)) {
      const targetUrl = (body.urls as string[])[0]!;
      return jsonRes({ results: [{ success: true, url: targetUrl, redirected_url: `${targetUrl}/`, markdown: { fit_markdown: '', raw_markdown: '# Rendered Docs\n\nHydrated SPA content.' } }] });
    }
    const bc = (body.browser_config as { params: { viewport_width: number; viewport_height: number } }).params;
    const png = Buffer.concat([PNG_HDR, Buffer.from(`${bc.viewport_width}x${bc.viewport_height}`)]).toString('base64');
    return jsonRes({ results: [{ success: true, screenshot: png }] });
  };

  const app = browserApp(
    makeAppContext({
      settings: { driver: 'crawl4ai', url: 'http://crawl4ai:11235/', allowInternalUrls: false },
      env: { CRAWL4AI_API_TOKEN: 'tok-browser' },
    }),
    { driverFetch: fakeCrawl, lookup: PUBLIC_LOOKUP },
  );
  const client = appClient(app);

  const statusOn = await client.get<{ configured: boolean; driver: string }>('/status');
  assert.equal(statusOn.json.configured, true);
  assert.equal(statusOn.json.driver, 'crawl4ai');

  // HTML screenshot with dark-mode CSS media emulation and Bearer token.
  const shot = await client.post<{ captures: Array<{ viewport: string; colorScheme: string; mimeType: string; data: string }> }>(
    '/screenshot',
    { html: SAMPLE_HTML, viewports: ['desktop', 'mobile'], colorSchemes: ['light', 'dark'] },
    { [SESSION_CALL_HEADER]: 'impl:acme/repo#1' },
  );
  assert.equal(shot.status, 200);
  assert.equal(shot.json.captures.length, 4);
  assert.equal(seen[0]!.url, 'http://crawl4ai:11235/crawl');
  assert.equal(seen[0]!.auth, 'Bearer tok-browser');
  assert.ok(seen.some((s) => /^raw:.*data-theme="dark".*\(min-width:\s*0px\)/s.test((s.body.urls as string[])[0]!)));

  // URL screenshot + JS-rendered Markdown extraction work for public URLs and reject private ones.
  const urlShot = await client.post<{ captures: unknown[] }>('/screenshot', { url: 'https://example.com', viewports: ['desktop'], waitFor: 'main' });
  assert.equal(urlShot.status, 200);
  assert.equal(urlShot.json.captures.length, 1);
  assert.equal((seen.at(-1)!.body.crawler_config as { params: { wait_for?: string } }).params.wait_for, 'css:main');

  const extracted = await client.post<{ url: string; markdown: string; truncated: boolean }>('/extract', { url: 'https://example.com', maxChars: 20 });
  assert.equal(extracted.status, 200);
  assert.equal(extracted.json.truncated, true);
  assert.match(extracted.json.markdown, /^# Rendered Docs/);

  // Validation and SSRF failures return 400.
  assert.equal((await client.post('/screenshot', {})).status, 400);
  assert.equal((await client.post('/screenshot', { html: SAMPLE_HTML, url: 'https://example.com' })).status, 400);
  assert.equal((await client.post('/screenshot', { url: 'https://example.com', colorSchemes: ['light', 'dark'] })).status, 400);

  // Pre-flight 302 redirect to a private host is blocked before Crawl4AI is called.
  let crawlCallsOnRedirect = 0;
  const redirectApp = appClient(browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' }, env: { CRAWL4AI_API_TOKEN: 'tok' } }),
    {
      driverFetch: async () => { crawlCallsOnRedirect++; return jsonRes({}); },
      lookup: async (h) => (h === 'public.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]),
      probeFetch: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9120/admin' } }),
    },
  ));
  assert.equal((await redirectApp.post('/screenshot', { url: 'https://public.example/jump' })).status, 400);
  assert.equal((await redirectApp.post('/extract', { url: 'https://public.example/jump' })).status, 400);
  assert.equal(crawlCallsOnRedirect, 0);

  // Post-flight Crawl4AI redirect (e.g. JS/meta-refresh) to a private host is rejected before returning bytes.
  const postRedirectApp = appClient(browserApp(
    makeAppContext({ settings: { url: '' }, env: { CRAWL4AI_URL: 'http://crawl4ai:11235', CRAWL4AI_API_TOKEN: 'tok' } }),
    {
      driverFetch: async (_input, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { crawler_config?: { params?: { screenshot?: boolean } } };
        if (!body.crawler_config?.params?.screenshot) {
          return jsonRes({ results: [{ success: true, url: 'https://public.example/meta', redirected_url: 'http://192.168.50.186/secret', markdown: { raw_markdown: 'leaked' } }] });
        }
        return jsonRes({ results: [{ success: true, url: 'https://public.example/meta', redirected_url: 'http://192.168.50.186/secret', screenshot: Buffer.concat([PNG_HDR, Buffer.from('x')]).toString('base64') }] });
      },
      lookup: async (h) => (h === 'public.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '192.168.50.186', family: 4 }]),
    },
  ));
  assert.equal((await postRedirectApp.get<{ configured: boolean }>('/status')).json.configured, true);
  assert.equal((await postRedirectApp.post('/screenshot', { url: 'https://public.example/meta' })).status, 400);
  assert.equal((await postRedirectApp.post('/extract', { url: 'https://public.example/meta' })).status, 400);

  const blockedApp = appClient(browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' }, env: { CRAWL4AI_API_TOKEN: 'tok' } }),
    { driverFetch: fakeCrawl, lookup: PRIVATE_LOOKUP },
  ));
  assert.equal((await blockedApp.post('/extract', { url: 'http://komodo-core:9120' })).status, 400);
  assert.equal((await blockedApp.post('/screenshot', { url: 'http://komodo-core:9120' })).status, 400);
});

test('browser_screenshot and browser_fetch session tools call /apps/browser/* with launch token and return PNG/Markdown', async () => {
  const fakeCrawl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { urls?: string[]; crawler_config?: { params?: { screenshot?: boolean } } };
    if (!body.crawler_config?.params?.screenshot) {
      return jsonRes({ results: [{ success: true, url: body.urls?.[0], redirected_url: body.urls?.[0], markdown: { raw_markdown: 'Hello rendered page' } }] });
    }
    const png = Buffer.concat([PNG_HDR, Buffer.from('img')]).toString('base64');
    return jsonRes({ results: [{ success: true, screenshot: png }] });
  };
  const client = appClient(browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' }, env: { CRAWL4AI_API_TOKEN: 'tok-host' } }),
    { driverFetch: fakeCrawl, lookup: PUBLIC_LOOKUP },
  ));
  let seenAuth: string | null = null;
  const bridgeFetch: typeof fetch = async (input, init) => {
    seenAuth = new Headers(init?.headers).get('authorization');
    const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url).pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    const r = await client.post(path, body, { [SESSION_CALL_HEADER]: 'impl:acme/repo#1' });
    return jsonRes(r.json, r.status);
  };

  const ep = { url: 'http://dist.local', token: 'launch-tok' };
  const shotTool = browserScreenshotTool({ endpoint: ep, fetch: bridgeFetch });
  const storedFiles = new Map<string, string>();
  const sourcesDoc: { sources: SourceRecord[]; found?: Array<{ url: string; at: number }> } = { sources: [], found: [] };
  let clockMs = 1_000;
  const fakeApi = {
    now: () => (clockMs += 100),
    env: {
      readTextFile: async (p: string) => {
        if (p === 'artifacts/mockup.html') return { ok: true as const, value: SAMPLE_HTML };
        const v = storedFiles.get(p);
        return v !== undefined ? { ok: true as const, value: v } : { ok: false as const, error: 'missing' };
      },
      writeFile: async (p: string, text: string) => {
        storedFiles.set(p, text);
        return { ok: true as const };
      },
    },
    commit: async <T>(fn: (tx: { doc: (def: unknown) => Promise<typeof sourcesDoc> }) => Promise<T>) =>
      fn({ doc: async (def) => (assert.equal(def, SourcesDoc), sourcesDoc) }),
  };
  const shotRes = await shotTool.execute({ path: 'artifacts/mockup.html', viewports: ['desktop'], colorSchemes: ['light', 'dark'] }, fakeApi as never, ctx);
  assert.equal(shotRes.isError, undefined);
  assert.equal(seenAuth, 'Bearer launch-tok');
  const images = (shotRes.output ?? []).filter((b) => b.type === 'image');
  assert.equal(images.length, 2);
  assert.equal(images[0]!.mimeType, 'image/png');

  const badShot = await shotTool.execute({}, fakeApi as never, ctx);
  assert.equal(badShot.isError, true);

  const fetchTool = browserFetchTool({ endpoint: ep, fetch: bridgeFetch });
  const fetchRes = await fetchTool.execute({ url: 'https://example.com' }, fakeApi as never, ctx);
  assert.equal(fetchRes.isError, undefined);
  assert.equal((fetchRes.output?.[0] as { text?: string })?.text, '[s1] https://example.com/\n\nHello rendered page');
  assert.equal(sourcesDoc.sources.length, 1);
  assert.equal(sourcesDoc.sources[0]!.id, 's1');
  assert.equal(sourcesDoc.sources[0]!.asked, 'https://example.com');
  assert.equal(storedFiles.get(sourcePath(sourcesDoc.sources[0]!.hash)), 'Hello rendered page');
});

test('browser_fetch records redirected asked URL, truncation hint, and supports offline QUACK_EVAL_FETCH_PROXY VCR fallback', async () => {
  const storedFiles = new Map<string, string>();
  const sourcesDoc: { sources: SourceRecord[]; found?: Array<{ url: string; at: number }> } = { sources: [], found: [] };
  const fakeApi = {
    now: () => 5_000,
    env: {
      writeFile: async (p: string, text: string) => (storedFiles.set(p, text), { ok: true as const }),
    },
    commit: async <T>(fn: (tx: { doc: (def: unknown) => Promise<typeof sourcesDoc> }) => Promise<T>) =>
      fn({ doc: async (def) => (assert.equal(def, SourcesDoc), sourcesDoc) }),
  };

  const redirectedTool = browserFetchTool({
    endpoint: { url: 'http://dist.local', token: 'tok' },
    fetch: async () => jsonRes({ url: 'https://docs.example/final', markdown: 'A'.repeat(20) + 'B'.repeat(20), chars: 40, truncated: false }),
  });
  const res1 = await redirectedTool.execute({ url: 'https://docs.example/short', maxChars: 20 }, fakeApi as never, ctx);
  assert.equal(res1.isError, undefined);
  const text1 = (res1.output?.[0] as { text?: string })?.text ?? '';
  assert.match(text1, /^\[s1\] https:\/\/docs\.example\/final\n\nA{20}\n… cut at 20 of 40 characters; read the rest with read_source id "s1" offset 20$/);
  assert.equal(sourcesDoc.sources[0]!.asked, 'https://docs.example/short');
  assert.equal(storedFiles.get(sourcePath(sourcesDoc.sources[0]!.hash)), 'A'.repeat(20) + 'B'.repeat(20));

  const seenProxyUrls: string[] = [];
  const prevProxy = process.env.QUACK_EVAL_FETCH_PROXY;
  process.env.QUACK_EVAL_FETCH_PROXY = 'http://127.0.0.1:41999/__fetch';
  try {
    const vcrTool = browserFetchTool({
      fetch: async (input) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seenProxyUrls.push(u);
        return new Response('# Replayed SPA\n\nOffline cassette body', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      },
    });
    const res2 = await vcrTool.execute({ url: 'https://spa.example/docs?tab=api' }, fakeApi as never, ctx);
    assert.equal(res2.isError, undefined);
    assert.equal(seenProxyUrls[0], 'http://127.0.0.1:41999/__fetch?url=https%3A%2F%2Fspa.example%2Fdocs%3Ftab%3Dapi');
    assert.equal((res2.output?.[0] as { text?: string })?.text, '[s2] https://spa.example/docs?tab=api\n\n# Replayed SPA\n\nOffline cassette body');
    assert.equal(sourcesDoc.sources.length, 2);
    assert.equal(storedFiles.get(sourcePath(sourcesDoc.sources[1]!.hash)), '# Replayed SPA\n\nOffline cassette body');
  } finally {
    if (prevProxy === undefined) delete process.env.QUACK_EVAL_FETCH_PROXY;
    else process.env.QUACK_EVAL_FETCH_PROXY = prevProxy;
  }
});

test('GET /status?probe=1 probes Crawl4AI /health with Bearer token, measures latency, and handles failures without leaking tokens', async () => {
  const clock = createFakeClock('2026-12-30T00:00:00Z');
  const seen: Array<{ url: string; method?: string; auth: string | null }> = [];
  let failHealth = false;
  const app = browserApp(
    makeAppContext({
      settings: { url: 'http://crawl4ai:11235/' },
      env: { CRAWL4AI_API_TOKEN: 'secret-token-xyz' },
    }),
    {
      now: clock.now,
      driverFetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seen.push({ url, method: init?.method, auth: new Headers(init?.headers).get('authorization') });
        clock.advance(18);
        if (failHealth) return new Response('unavailable', { status: 503 });
        return jsonRes({ status: 'ok', version: '0.6.2' });
      },
    },
  );
  const client = appClient(app);

  // Without ?probe=1, no upstream /health call is made.
  const base = await client.get<{ configured: boolean; reachable?: boolean }>('/status');
  assert.equal(base.status, 200);
  assert.equal(base.json.configured, true);
  assert.equal(base.json.reachable, undefined);
  assert.equal(seen.length, 0);

  // With ?probe=1, /health is called with Bearer auth and latency + version are reported.
  const ok = await client.get<{ configured: boolean; driver: string; reachable: boolean; latencyMs: number; version: string }>('/status?probe=1');
  assert.equal(ok.status, 200);
  assert.deepEqual(seen[0], { url: 'http://crawl4ai:11235/health', method: 'GET', auth: 'Bearer secret-token-xyz' });
  assert.deepEqual(
    { configured: ok.json.configured, driver: ok.json.driver, reachable: ok.json.reachable, latencyMs: ok.json.latencyMs, version: ok.json.version },
    { configured: true, driver: 'crawl4ai', reachable: true, latencyMs: 18, version: '0.6.2' },
  );
  assert.ok(!JSON.stringify(ok.json).includes('secret-token-xyz'));

  failHealth = true;
  const bad = await client.get<{ configured: boolean; reachable: boolean; latencyMs: number; error: string }>('/status?probe=1');
  assert.equal(bad.status, 200);
  assert.equal(bad.json.reachable, false);
  assert.equal(bad.json.latencyMs, 18);
  assert.match(bad.json.error, /HTTP 503/);
});

test('POST /screenshot accepts self-contained HTML up to 6 MiB and rejects oversized HTML (400) or bodies (413) while keeping strict sandbox CSP', async () => {
  const capturedTargets: string[] = [];
  const client = appClient(browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' }, env: { CRAWL4AI_API_TOKEN: 'tok' } }),
    {
      lookup: PUBLIC_LOOKUP,
      driverFetch: async (_input, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { urls?: string[] };
        if (body.urls?.[0]) capturedTargets.push(body.urls[0]);
        return jsonRes({ results: [{ success: true, screenshot: Buffer.concat([PNG_HDR, Buffer.from('ok')]).toString('base64') }] });
      },
    },
  ));

  // 2.5 MiB HTML (larger than the old 2 MiB body / 1.5 MiB HTML limits, representative of heavy hydrated React previews).
  const largeHtml = `<!doctype html><html><head><style>/* ${'x'.repeat(2560 * 1024)} */</style></head><body><h1>Large Preview</h1></body></html>`;
  const ok = await client.post<{ captures: unknown[] }>('/screenshot', { html: largeHtml, viewports: ['desktop'], colorSchemes: ['light'] });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.captures.length, 1);
  assert.match(capturedTargets[0] ?? '', /default-src 'none'/);

  // Over 6 MiB HTML is rejected with 400.
  const tooBigHtml = `<!doctype html><html><body>${'a'.repeat(6 * 1024 * 1024 + 64)}</body></html>`;
  const bad = await client.post('/screenshot', { html: tooBigHtml, viewports: ['desktop'], colorSchemes: ['light'] });
  assert.equal(bad.status, 400);

  // Over 8 MiB request body is rejected with 413.
  const overBodyHtml = `<!doctype html><html><body>${'b'.repeat(8 * 1024 * 1024 + 64)}</body></html>`;
  const tooLargeRes = await client.post('/screenshot', { html: overBodyHtml, viewports: ['desktop'], colorSchemes: ['light'] });
  assert.equal(tooLargeRes.status, 413);
});
