import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { SESSION_CALL_HEADER, sourcePath, SourcesDoc, type SourceRecord } from '@quack/sdk';
import { appClient, jsonRes, makeAppContext } from '@quack/sdk/testing';
import {
  browserApp,
  browserInteractTool,
  compileBrowserActions,
  compileCrawlHooks,
  manifest,
  parseBrowserActions,
  type BrowserAction,
  type BrowserDriver,
} from '../src/index.ts';

const PUBLIC_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];
const PRIVATE_LOOKUP = async () => [{ address: '192.168.50.186', family: 4 }];

test('parseBrowserActions validates action shapes, bounds, and rejects invalid inputs', () => {
  const valid: BrowserAction[] = [
    { type: 'click', selector: 'button[data-tab="api"]' },
    { type: 'fill', selector: 'input[name="q"]', value: 'crawl4ai' },
    { type: 'select', selector: 'select#version', value: '0.9' },
    { type: 'press', key: 'Enter', selector: 'input[name="q"]' },
    { type: 'press', key: 'Escape' },
    { type: 'scroll', direction: 'down', pixels: 600 },
    { type: 'scroll', direction: 'bottom' },
    { type: 'wait', ms: 1500 },
    { type: 'wait', selector: '.results', ms: 8000 },
    { type: 'extract', selector: 'main article' },
  ];
  assert.deepEqual(parseBrowserActions(valid), valid);

  assert.throws(() => parseBrowserActions([]), /1 to 15/);
  assert.throws(() => parseBrowserActions(Array.from({ length: 16 }, () => ({ type: 'scroll', direction: 'bottom' }))), /1 to 15/);
  assert.throws(() => parseBrowserActions([{ type: 'eval', code: 'alert(1)' }]), /unsupported action type/);
  assert.throws(() => parseBrowserActions([{ type: 'click', selector: '   ' }]), /selector/);
  assert.throws(() => parseBrowserActions([{ type: 'fill', selector: '#q', value: 123 }]), /value/);
  assert.throws(() => parseBrowserActions([{ type: 'press', key: '' }]), /key/);
  assert.throws(() => parseBrowserActions([{ type: 'scroll', direction: 'sideways' }]), /direction/);
  assert.throws(() => parseBrowserActions([{ type: 'scroll', pixels: 0 }]), /pixels/);
  assert.throws(() => parseBrowserActions([{ type: 'wait' }]), /requires "ms" or "selector"/);
  assert.throws(() => parseBrowserActions([{ type: 'wait', ms: 15_001 }]), /between 0 and 15000/);
  assert.throws(() => parseBrowserActions([{ type: 'wait', selector: '.ok', ms: 10_001 }]), /between 0 and 10000/);
  assert.throws(() => parseBrowserActions([{ type: 'wait', ms: 15_000 }, { type: 'wait', ms: 10_001 }]), /total wait across steps exceeds 25000ms/);
  assert.throws(() => parseBrowserActions([{ type: 'wait', selector: '.a' }, { type: 'wait', selector: '.b' }, { type: 'wait', selector: '.c' }]), /total wait across steps exceeds 25000ms/);
  assert.throws(() => parseBrowserActions([{ type: 'extract' }]), /selector/);
});

test('compileBrowserActions safely escapes quotes, backticks, template expressions, and newlines into valid JS', () => {
  const nastySelector = `a[data-x="foo's\n\u2028\u2029\`bar\`\${process.exit(1)}\\baz"]`;
  const nastyValue = `line1\n"double" 'single' \`tick\` \${alert(1)} \\ end`;
  const nastyKey = `"\`;alert(1)//`;
  const scripts = compileBrowserActions([
    { type: 'click', selector: nastySelector },
    { type: 'fill', selector: '#box', value: nastyValue },
    { type: 'select', selector: '#sel', value: nastyValue },
    { type: 'press', key: nastyKey, selector: '#box' },
    { type: 'scroll', direction: 'up', pixels: 420, selector: '.pane' },
    { type: 'wait', selector: nastySelector, ms: 3000 },
    { type: 'extract', selector: nastySelector },
  ]);
  assert.equal(scripts.length, 7);
  for (const script of scripts) {
    // Every compiled snippet must parse cleanly as a JS expression without syntax breakage.
    assert.doesNotThrow(() => new Script(`(${script})`));
    assert.ok(!script.includes('\u2028') && !script.includes('\u2029'));
  }
  assert.ok(scripts[0]!.includes(JSON.stringify(nastySelector).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')));
  assert.ok(scripts[1]!.includes(JSON.stringify(nastyValue)));
  assert.ok(scripts[3]!.includes(JSON.stringify(nastyKey)));
});

test('compileCrawlHooks uses /crawl declarative hooks only for pure bottom-scroll and timed-wait sequences', () => {
  assert.deepEqual(
    compileCrawlHooks([
      { type: 'scroll', direction: 'bottom' },
      { type: 'wait', ms: 1200 },
    ]),
    [
      { action: 'scroll_to_bottom', params: { max_steps: 1, delay_ms: 250 } },
      { action: 'wait_for_timeout', params: { timeout_ms: 1200 } },
    ],
  );
  assert.equal(compileCrawlHooks([{ type: 'scroll', direction: 'down', pixels: 500 }]), undefined);
  assert.equal(compileCrawlHooks([{ type: 'scroll', direction: 'bottom', selector: '.list' }]), undefined);
  assert.equal(compileCrawlHooks([{ type: 'wait', selector: '.ready', ms: 1000 }]), undefined);
  assert.equal(compileCrawlHooks([{ type: 'click', selector: 'button.next' }]), undefined);
  assert.equal(compileCrawlHooks(Array.from({ length: 11 }, () => ({ type: 'wait', ms: 100 }))), undefined);
  assert.throws(() => compileCrawlHooks([{ type: 'wait', ms: 20_000 }]), /between 0 and 15000/);
  assert.throws(() => compileCrawlHooks([]), /1 to 15/);
});

test('POST /interact runs /crawl hooks fast path, /execute_js path, link deduplication, 403 error, and SSRF checks', async () => {
  // manifest.pages must only expose GET /status so appsGateway rejects unauthenticated POST /interact with 401.
  const isPublicPage = (method: string, path: string) =>
    Boolean(manifest.pages?.some((r) => r.method === method && (typeof r.path === 'string' ? r.path === path : r.path.test(path))));
  assert.equal(isPublicPage('GET', '/status'), true);
  assert.equal(isPublicPage('POST', '/interact'), false);
  assert.equal(isPublicPage('POST', '/screenshot'), false);
  assert.equal(isPublicPage('POST', '/extract'), false);

  const seen: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  let disableExecuteJs = false;
  const fakeCrawl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    seen.push({ url, auth: new Headers(init?.headers).get('authorization'), body });
    if (url.endsWith('/execute_js')) {
      if (disableExecuteJs) {
        return jsonRes({ detail: 'execute_js endpoint is disabled. Set CRAWL4AI_EXECUTE_JS_ENABLED=true to enable.' }, 403);
      }
      const manyLinks = Array.from({ length: 30 }, (_, i) => ({ href: `https://docs.example/p/${i}`, text: `Page ${i}` }));
      return jsonRes({
        success: true,
        url: body.url,
        redirected_url: 'https://docs.example/api?tab=v2',
        markdown: { fit_markdown: '# API v2\n\nFiltered interactive results.', raw_markdown: '# Raw fallback' },
        links: {
          internal: [
            { href: '/p/0', text: 'Duplicate 0' },
            { href: 'javascript:void(0)', text: 'Skip JS' },
            { href: 'mailto:a@b.test', text: 'Skip mailto' },
            ...manyLinks,
          ],
          external: [{ href: 'https://ext.example/spec', text: 'External Spec' }],
        },
      });
    }
    return jsonRes({
      results: [{
        success: true,
        url: (body.urls as string[])[0],
        redirected_url: (body.urls as string[])[0],
        markdown: { fit_markdown: '', raw_markdown: '# Infinite Scroll\n\nLoaded page 2.' },
        links: { internal: [{ href: 'https://docs.example/next', text: 'Next' }], external: [] },
      }],
    });
  };

  const client = appClient(browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' }, env: { CRAWL4AI_API_TOKEN: 'tok-interact' } }),
    { driverFetch: fakeCrawl, lookup: PUBLIC_LOOKUP },
  ));

  // Pure bottom-scroll + timed-wait uses POST /crawl with declarative hooks + cache_mode: bypass.
  const hookRes = await client.post<{ url: string; markdown: string; stepsExecuted: number; links: Array<{ href: string; text: string }> }>(
    '/interact',
    { url: 'https://docs.example/feed', steps: [{ type: 'scroll', direction: 'bottom' }, { type: 'wait', ms: 500 }] },
    { [SESSION_CALL_HEADER]: 's1' },
  );
  assert.equal(hookRes.status, 200);
  assert.equal(seen[0]!.url, 'http://crawl4ai:11235/crawl');
  assert.equal(seen[0]!.auth, 'Bearer tok-interact');
  assert.deepEqual(seen[0]!.body.crawler_config, { type: 'CrawlerRunConfig', params: { cache_mode: 'bypass' } });
  assert.deepEqual(seen[0]!.body.hooks, {
    hooks: [
      { action: 'scroll_to_bottom', params: { max_steps: 1, delay_ms: 250 } },
      { action: 'wait_for_timeout', params: { timeout_ms: 500 } },
    ],
  });
  assert.equal(hookRes.json.stepsExecuted, 2);
  assert.match(hookRes.json.markdown, /Loaded page 2/);
  assert.deepEqual(hookRes.json.links, [{ href: 'https://docs.example/next', text: 'Next' }]);

  // Click/fill/extract actions use POST /execute_js and return fit_markdown + deduplicated links capped at 25.
  const jsRes = await client.post<{ url: string; markdown: string; chars: number; truncated: boolean; stepsExecuted: number; links: Array<{ href: string; text: string }> }>(
    '/interact',
    {
      url: 'https://docs.example/api',
      steps: [
        { type: 'click', selector: 'button[data-tab="v2"]' },
        { type: 'wait', selector: '.v2-panel', ms: 2000 },
        { type: 'extract', selector: '.v2-panel' },
      ],
      maxChars: 15,
    },
    { [SESSION_CALL_HEADER]: 's1' },
  );
  assert.equal(jsRes.status, 200);
  assert.equal(seen[1]!.url, 'http://crawl4ai:11235/execute_js');
  assert.equal(seen[1]!.auth, 'Bearer tok-interact');
  assert.equal((seen[1]!.body.scripts as string[]).length, 3);
  assert.equal(jsRes.json.url, 'https://docs.example/api?tab=v2');
  assert.equal(jsRes.json.truncated, true);
  assert.equal(jsRes.json.markdown.length, 15);
  assert.equal(jsRes.json.stepsExecuted, 3);
  assert.equal(jsRes.json.links.length, 25);
  assert.equal(jsRes.json.links[0]!.href, 'https://docs.example/p/0');
  assert.ok(jsRes.json.links.every((l) => l.href.startsWith('https://')));

  // HTTP 403 from Crawl4AI /execute_js surfaces actionable CRAWL4AI_EXECUTE_JS_ENABLED=true error.
  disableExecuteJs = true;
  const disabledRes = await client.post<{ detail: string }>('/interact', {
    url: 'https://docs.example/api',
    steps: [{ type: 'click', selector: '#next' }],
  });
  assert.equal(disabledRes.status, 502);
  assert.match(disabledRes.json.detail, /CRAWL4AI_EXECUTE_JS_ENABLED=true/);

  // Validation errors return 400.
  assert.equal((await client.post('/interact', { steps: [{ type: 'click', selector: 'a' }] })).status, 400);
  assert.equal((await client.post('/interact', { url: 'https://docs.example', steps: [] })).status, 400);
  assert.equal((await client.post('/interact', { url: 'https://docs.example', steps: [{ type: 'wait', ms: 99999 }] })).status, 400);
  assert.equal((await client.post('/interact', { url: 'https://docs.example', steps: [{ type: 'click', selector: 'a' }], maxChars: 0 })).status, 400);

  // Driver without interact support returns 501.
  const noInteractDriver: BrowserDriver = {
    name: 'crawl4ai',
    screenshot: async () => [],
    extractMarkdown: async () => ({ url: 'https://docs.example', markdown: '', chars: 0, truncated: false }),
  };
  const noInteractApp = appClient(browserApp(makeAppContext({ settings: {} }), { driver: noInteractDriver, lookup: PUBLIC_LOOKUP }));
  assert.equal((await noInteractApp.post('/interact', { url: 'https://docs.example', steps: [{ type: 'click', selector: 'a' }] })).status, 501);

  // Pre-flight SSRF & redirect blocking stop requests before Crawl4AI is invoked.
  let crawlCalls = 0;
  const ssrfPreApp = appClient(browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' }, env: { CRAWL4AI_API_TOKEN: 'tok' } }),
    {
      driverFetch: async () => { crawlCalls++; return jsonRes({}); },
      lookup: async (h) => (h === 'public.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]),
      probeFetch: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9120/secret' } }),
    },
  ));
  assert.equal((await ssrfPreApp.post('/interact', { url: 'https://public.example/jump', steps: [{ type: 'click', selector: 'a' }] })).status, 400);
  assert.equal((await ssrfPreApp.post('/interact', { url: 'http://127.0.0.1:9120', steps: [{ type: 'scroll', direction: 'bottom' }] })).status, 400);
  assert.equal(crawlCalls, 0);

  // Post-flight SSRF redirect blocking rejects private redirected_url on both /execute_js and /crawl hooks paths.
  const ssrfPostApp = appClient(browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' }, env: { CRAWL4AI_API_TOKEN: 'tok' } }),
    {
      driverFetch: async (input) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (u.endsWith('/execute_js')) {
          return jsonRes({ success: true, url: 'https://public.example/js', redirected_url: 'http://192.168.50.186/admin', markdown: { raw_markdown: 'secret' } });
        }
        return jsonRes({ results: [{ success: true, url: 'https://public.example/hook', redirected_url: 'http://192.168.50.186/admin', markdown: { raw_markdown: 'secret' } }] });
      },
      lookup: async (h) => (h === 'public.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '192.168.50.186', family: 4 }]),
    },
  ));
  assert.equal((await ssrfPostApp.post('/interact', { url: 'https://public.example/js', steps: [{ type: 'click', selector: 'a' }] })).status, 400);
  assert.equal((await ssrfPostApp.post('/interact', { url: 'https://public.example/hook', steps: [{ type: 'scroll', direction: 'bottom' }] })).status, 400);

  const blockedApp = appClient(browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' } }),
    { driverFetch: fakeCrawl, lookup: PRIVATE_LOOKUP },
  ));
  assert.equal((await blockedApp.post('/interact', { url: 'http://komodo-core:9120', steps: [{ type: 'click', selector: 'a' }] })).status, 400);
});

test('browser_interact tool posts to /apps/browser/interact, records SourcesDoc, formats truncation and links footer', async () => {
  const storedFiles = new Map<string, string>();
  const sourcesDoc: { sources: SourceRecord[]; found?: Array<{ url: string; at: number }> } = { sources: [], found: [] };
  const fakeApi = {
    now: () => 9_000,
    env: {
      writeFile: async (p: string, text: string) => (storedFiles.set(p, text), { ok: true as const }),
    },
    commit: async <T>(fn: (tx: { doc: (def: unknown) => Promise<typeof sourcesDoc> }) => Promise<T>) =>
      fn({ doc: async (def) => (assert.equal(def, SourcesDoc), sourcesDoc) }),
  };

  let seenAuth: string | null = null;
  let seenBody: Record<string, unknown> | undefined;
  const fullBody = 'A'.repeat(25) + 'TAIL_AFTER_CLICK';
  const tool = browserInteractTool({
    endpoint: { url: 'http://dist.local', token: 'launch-interact-tok' },
    fetch: async (_input, init) => {
      seenAuth = new Headers(init?.headers).get('authorization');
      seenBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
      return jsonRes({
        url: 'https://docs.example/guide?page=2',
        markdown: fullBody,
        chars: fullBody.length,
        truncated: false,
        stepsExecuted: 2,
        links: [
          { href: 'https://docs.example/guide?page=3', text: 'Next page' },
          { href: 'https://docs.example/api', text: '' },
        ],
      });
    },
  });

  const res = await tool.execute(
    {
      url: 'https://docs.example/guide',
      steps: [{ type: 'click', selector: 'a.next' }, { type: 'wait', selector: '.page-2', ms: 3000 }],
      maxChars: 25,
    },
    fakeApi as never,
    ctx,
  );
  assert.equal(res.isError, undefined);
  assert.equal(seenAuth, 'Bearer launch-interact-tok');
  assert.equal((seenBody?.steps as unknown[] | undefined)?.length, 2);
  const text = (res.output?.[0] as { text?: string })?.text ?? '';
  assert.match(text, /^\[s1\] https:\/\/docs\.example\/guide\?page=2\n\nA{25}\n… cut at 25 of 41 characters; read the rest with read_source id "s1" offset 25\n\nLinks:\n- Next page: https:\/\/docs\.example\/guide\?page=3\n- https:\/\/docs\.example\/api$/);
  assert.equal(sourcesDoc.sources.length, 1);
  assert.equal(sourcesDoc.sources[0]!.asked, 'https://docs.example/guide');
  assert.equal(storedFiles.get(sourcePath(sourcesDoc.sources[0]!.hash)), fullBody);

  const errTool = browserInteractTool({
    endpoint: { url: 'http://dist.local', token: 'tok' },
    fetch: async () => jsonRes({ detail: 'Crawl4AI /execute_js is disabled; set CRAWL4AI_EXECUTE_JS_ENABLED=true' }, 502),
  });
  const errRes = await errTool.execute({ url: 'https://docs.example', steps: [{ type: 'click', selector: 'a' }] }, fakeApi as never, ctx);
  assert.equal(errRes.isError, true);
  assert.match((errRes.output?.[0] as { text?: string })?.text ?? '', /CRAWL4AI_EXECUTE_JS_ENABLED=true/);
});

test('POST /interact falls back from /crawl hooks HTTP 403 to /execute_js and surfaces both flags if both return 403', async () => {
  const calls: string[] = [];
  let disableExecuteJs = false;
  const client = appClient(browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' }, env: { CRAWL4AI_API_TOKEN: 'tok' } }),
    {
      lookup: PUBLIC_LOOKUP,
      driverFetch: async (input, init) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        calls.push(u);
        if (u.endsWith('/crawl')) {
          return jsonRes({ detail: 'Hooks are disabled. Set CRAWL4AI_HOOKS_ENABLED=true to enable.' }, 403);
        }
        if (disableExecuteJs) {
          return jsonRes({ detail: 'execute_js endpoint is disabled. Set CRAWL4AI_EXECUTE_JS_ENABLED=true to enable.' }, 403);
        }
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { url?: string; scripts?: string[] };
        assert.equal(body.scripts?.length, 2);
        return jsonRes({
          success: true,
          url: body.url,
          redirected_url: body.url,
          markdown: { fit_markdown: '# Fallback OK\n\nScrolled via /execute_js.', raw_markdown: '' },
          links: { internal: [], external: [] },
        });
      },
    },
  ));

  const ok = await client.post<{ markdown: string; stepsExecuted: number }>('/interact', {
    url: 'https://docs.example/feed',
    steps: [{ type: 'scroll', direction: 'bottom' }, { type: 'wait', ms: 300 }],
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, ['http://crawl4ai:11235/crawl', 'http://crawl4ai:11235/execute_js']);
  assert.match(ok.json.markdown, /Scrolled via \/execute_js/);
  assert.equal(ok.json.stepsExecuted, 2);

  disableExecuteJs = true;
  const bothOff = await client.post<{ detail: string }>('/interact', {
    url: 'https://docs.example/feed',
    steps: [{ type: 'scroll', direction: 'bottom' }],
  });
  assert.equal(bothOff.status, 502);
  assert.match(bothOff.json.detail, /CRAWL4AI_EXECUTE_JS_ENABLED=true/);
  assert.match(bothOff.json.detail, /CRAWL4AI_HOOKS_ENABLED=true/);
});

test('POST /interact and browser_interact fail cleanly without recording SourcesDoc when Crawl4AI returns HTTP 200 with failed js_execution_result', async () => {
  const app = browserApp(
    makeAppContext({ settings: { url: 'http://crawl4ai:11235' }, env: { CRAWL4AI_API_TOKEN: 'tok' } }),
    {
      lookup: PUBLIC_LOOKUP,
      driverFetch: async () => jsonRes({
        success: true,
        url: 'https://docs.example/app',
        redirected_url: 'https://docs.example/app',
        markdown: { fit_markdown: '# Unchanged page', raw_markdown: '# Unchanged page' },
        js_execution_result: {
          success: false,
          results: [
            { success: true },
            { success: false, error: 'Error: click: selector not found: "#missing"' },
          ],
        },
      }),
    },
  );
  const client = appClient(app);

  const httpRes = await client.post<{ detail: string }>('/interact', {
    url: 'https://docs.example/app',
    steps: [{ type: 'scroll', direction: 'down' }, { type: 'click', selector: '#missing' }],
  });
  assert.equal(httpRes.status, 502);
  assert.match(httpRes.json.detail, /step 2 failed: Error: click: selector not found: "#missing"/);

  const storedFiles = new Map<string, string>();
  const sourcesDoc: { sources: SourceRecord[]; found?: Array<{ url: string; at: number }> } = { sources: [], found: [] };
  const fakeApi = {
    now: () => 1_000,
    env: { writeFile: async (p: string, text: string) => (storedFiles.set(p, text), { ok: true as const }) },
    commit: async <T>(fn: (tx: { doc: (def: unknown) => Promise<typeof sourcesDoc> }) => Promise<T>) =>
      fn({ doc: async (def) => (assert.equal(def, SourcesDoc), sourcesDoc) }),
  };
  const tool = browserInteractTool({
    endpoint: { url: 'http://dist.local', token: 'tok' },
    fetch: async (_input, init) => {
      const r = await client.post('/interact', JSON.parse(typeof init?.body === 'string' ? init.body : '{}'), { [SESSION_CALL_HEADER]: 's1' });
      return jsonRes(r.json, r.status);
    },
  });
  const toolRes = await tool.execute(
    { url: 'https://docs.example/app', steps: [{ type: 'scroll', direction: 'down' }, { type: 'click', selector: '#missing' }] },
    fakeApi as never,
    ctx,
  );
  assert.equal(toolRes.isError, true);
  assert.match((toolRes.output?.[0] as { text?: string })?.text ?? '', /step 2 failed/);
  assert.equal(sourcesDoc.sources.length, 0);
  assert.equal(storedFiles.size, 0);
});
