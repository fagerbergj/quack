import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { buildEvidence, codeResults, score } from '@quack/judge';
import { Approvals, Artifacts, latestSealed, resolveApproval, sealedVersions, SESSION_CALL_HEADER } from '@quack/sdk';
import { appClient, jsonRes, makeAppContext, tempDirs } from '@quack/sdk/testing';
import { openSession } from '@quack/session';
import {
  designMockup,
  mockupDeclaration,
  mockupEvalAdapter,
  mockupRubric,
  MOCKUP_APPROVED_KIND,
  MOCKUP_CHANGES_KIND,
  MOCKUP_KIND,
  MOCKUP_PATH,
  mockupsApp,
  mockupsSessionExtensions,
  parseMockupMeta,
  summarizeMockup,
  validateMockupHtml,
} from '../src/index.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const VALID_V1 = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Budget Tracker</title>
  <meta name="description" content="Monthly spending overview and category caps" />
  <style>body { font-family: system-ui; background: var(--color-canvas); color: var(--color-ink); }</style>
</head>
<body>
  <header data-mockup-id="header"><h1>Budget Tracker</h1></header>
  <main data-mockup-id="summary"><p>Spent $1,240 of $2,500 this month.</p></main>
</body>
</html>`;

const VALID_V2 = VALID_V1.replace('Spent $1,240 of $2,500 this month.', 'Spent $1,240 of $2,500 · 50% remaining.');

const routeFetch = (routes: Record<string, unknown>) =>
  (async (url: string) => {
    const path = url.replace('http://dist.test', '');
    return path in routes ? jsonRes(routes[path]) : new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

const clientFor = (fetch: typeof globalThis.fetch) =>
  appClient(mockupsApp(makeAppContext({ distributorUrl: 'http://dist.test', fetch })));

test('validateMockupHtml accepts self-contained HTML and catches all policy/structure issues in one pass', () => {
  assert.deepEqual(validateMockupHtml(VALID_V1), []);
  assert.deepEqual(parseMockupMeta(VALID_V1), { title: 'Budget Tracker', description: 'Monthly spending overview and category caps' });
  assert.equal(summarizeMockup(VALID_V1), 'Budget Tracker — Monthly spending overview and category caps');

  const broken = '<html><head><link rel="stylesheet" href="theme.css"><script src="app.js"></script><style>@import "extra.css";</style></head><body><iframe src="x"></iframe><a href="javascript:alert(1)">x</a></body></html>';
  const problems = validateMockupHtml(broken);
  for (const pat of [/<title>/i, /<body>/i, /<script src=/i, /external stylesheet/i, /iframe/i, /javascript:/i]) {
    assert.ok(problems.some((p) => pat.test(p)), `expected ${pat}`);
  }
});

test('Mockup Studio session lifecycle: write -> submit -> request changes with review block -> edit in place -> approve', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-mockup' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: MOCKUP_PATH, content: VALID_V1 }), { stopReason: 'toolUse' }),
    // First reply forgets submit_mockup; awaitingMockupApproval must nudge even before any sealed version exists.
    fauxAssistantMessage('Draft ready without submitting.'),
    fauxAssistantMessage(fauxToolCall('submit_mockup', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('edit', {
      path: MOCKUP_PATH,
      edits: [{ oldText: 'Spent $1,240 of $2,500 this month.', newText: 'Spent $1,240 of $2,500 · 50% remaining.' }],
    }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('submit_mockup', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Budget Tracker v2 is approved.'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const sess = await openSession({
    dir: dirs.make('quack-mockups-'),
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...mockupsSessionExtensions()] },
  });
  try {
    await sess.root.commit(async (tx) => { await tx.doc(Approvals, sess.root.id); }, ctx);
    const waitProposal = async (version: number) => {
      const watch = (await sess.harness.watchDoc(Approvals, sess.root.id, ctx))!;
      const pick = () => Object.entries(watch.value?.items ?? {}).find(([, a]) => a.tool === 'propose_mockup' && !a.verdict && !a.withdrawn && (a.args as { version?: number }).version === version)?.[0];
      try {
        return await new Promise<string>((resolve) => {
          const hit = pick();
          if (hit) return resolve(hit);
          watch.start(() => { const id = pick(); if (id) resolve(id); return Promise.resolve(); });
        });
      } finally {
        await watch.stop();
      }
    };

    const who = { kind: 'person' as const, name: 'jason' };
    const run = sess.submit('Mock up a monthly budget tracker', 'r-1', true);
    const id1 = await waitProposal(1);
    const reviewReason = 'Add percentage remaining.\n\n```mockup-review\n[{"anchor":"#summary","label":"summary","body":"Show percent remaining"}]\n```';
    assert.equal(await resolveApproval(sess.root, id1, { decision: 'reject', by: who, reason: reviewReason }, ctx), true);

    const id2 = await waitProposal(2);
    assert.equal(await resolveApproval(sess.root, id2, { decision: 'approve', by: who }, ctx), true);

    const result = await run;
    assert.equal(result.status, 'done');

    const doc = await sess.harness.snapshot(Artifacts, sess.root.id, ctx);
    const htmls = sealedVersions(doc, MOCKUP_KIND);
    assert.equal(htmls.length, 2);
    assert.equal(htmls[1]!.content, VALID_V2);
    assert.equal(sealedVersions(doc, MOCKUP_CHANGES_KIND).length, 1);
    assert.equal(sealedVersions(doc, MOCKUP_APPROVED_KIND).length, 1);
    assert.equal(latestSealed(doc, MOCKUP_APPROVED_KIND)?.outcome, 'v2');
  } finally {
    await sess.close();
  }
});

test('mockupsApp lists Mockup Studio sessions and per-version standing, and designMockup starts mockups:<id>', async () => {
  const client = clientFor(routeFetch({
    '/sessions?q=key%3Amockups%5C%3A*+AND+-state%3Aarchived&orderBy=createdAt&pageSize=200': {
      sessions: [{ key: 'mockups:m1', title: 'Fallback' }],
      nextPageToken: 'p2',
    },
    '/sessions?q=key%3Amockups%5C%3A*+AND+-state%3Aarchived&orderBy=createdAt&pageSize=200&pageToken=p2': {
      sessions: [{ key: 'mockups:m2', title: 'Page Two' }],
    },
    '/artifacts?q=kind%3Amockup%5C.html&pageSize=200': {
      artifacts: [{ session: 'mockups:m1', kind: MOCKUP_KIND, version: 2 }, { session: 's:chat-1', kind: MOCKUP_KIND, version: 1 }],
    },
    '/sessions/s%3Achat-1': { key: 's:chat-1', title: 'Chat Session', state: 'idle' },
    '/sessions/s%3Achat-1/artifacts?q=kind%3Amockup.*&pageSize=1000': { artifacts: [{ kind: MOCKUP_KIND, version: 1, content: VALID_V1 }] },
    '/sessions/s%3Achat-1/asks?q=tool%3Apropose_mockup&pageSize=1000': { asks: [] },
    '/sessions/mockups%3Am1': { key: 'mockups:m1', title: 'Fallback' },
    '/sessions/mockups%3Am1/artifacts?q=kind%3Amockup.*&pageSize=1000': {
      artifacts: [
        { kind: MOCKUP_KIND, version: 1, content: VALID_V1 },
        { kind: MOCKUP_CHANGES_KIND, version: 1, content: JSON.stringify({ version: 1, note: 'Tweak header' }) },
        { kind: MOCKUP_KIND, version: 2, content: VALID_V2 },
        { kind: MOCKUP_APPROVED_KIND, version: 1, content: JSON.stringify({ version: 2, note: 'Approved v2' }) },
      ],
    },
    '/sessions/mockups%3Am1/asks?q=tool%3Apropose_mockup&pageSize=1000': {
      asks: [
        { state: 'resolved', resolution: { choice: 'reject' }, toolCall: { tool: 'propose_mockup', args: { version: 1 } } },
        { state: 'resolved', resolution: { choice: 'approve' }, toolCall: { tool: 'propose_mockup', args: { version: 2 } } },
      ],
    },
    '/sessions/mockups%3Am2/artifacts?q=kind%3Amockup.*&pageSize=1000': { artifacts: [] },
    '/sessions/mockups%3Am2/asks?q=tool%3Apropose_mockup&pageSize=1000': { asks: [] },
  }));

  const list = await client.get('/mockups');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.mockups, [
    { key: 'mockups:m1', title: 'Budget Tracker', draft: 2, proposed: 2, approved: 2, changesRequested: 1, pendingApproval: false },
    { key: 'mockups:m2', title: 'Page Two', pendingApproval: false },
    { key: 's:chat-1', title: 'Budget Tracker', draft: 1, pendingApproval: false },
  ]);

  const one = await client.get('/mockups/mockups%3Am1');
  assert.equal(one.status, 200);
  assert.deepEqual(one.json.versions, [{ version: 1, status: 'changes_requested' }, { version: 2, status: 'approved' }]);
  assert.equal((await client.get('/mockups/%zz')).status, 404);

  const generalistOne = await client.get('/mockups/s%3Achat-1');
  assert.equal(generalistOne.status, 200);
  assert.deepEqual(generalistOne.json.versions, [{ version: 1, status: 'draft' }]);

  let posted: { url: string; body: Record<string, unknown> } | undefined;
  const startFetch = (async (url: string, init?: RequestInit) => {
    posted = { url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : {} };
    return jsonRes({ status: 'accepted' }, 202);
  }) as unknown as typeof fetch;
  const started = await designMockup.start({ description: 'Personal finance dashboard. Show monthly caps.' }, { distributorUrl: 'http://dist.test', fetch: startFetch } as never);
  assert.match(started.session, /^mockups:/);
  assert.equal(started.title, 'Personal finance dashboard');
  assert.ok(posted?.url.includes('agent=quack'));
});

test('a session-stamped mockupsApp call reads only the own-session mockup, never the catalog', async () => {
  const client = clientFor(routeFetch({
    '/sessions/impl%3Aacme%2Fwidgets%2310': { key: 'impl:acme/widgets#10', title: 'Implement acme/widgets#10', state: 'running' },
    '/sessions/impl%3Aacme%2Fwidgets%2310/artifacts?q=kind%3Amockup.*&pageSize=1000': { artifacts: [{ kind: MOCKUP_KIND, version: 1, content: VALID_V1 }] },
    '/sessions/impl%3Aacme%2Fwidgets%2310/asks?q=tool%3Apropose_mockup&pageSize=1000': { asks: [] },
    '/sessions/review%3Ax/artifacts?q=kind%3Amockup.*&pageSize=1000': { artifacts: [] },
    '/sessions/review%3Ax/asks?q=tool%3Apropose_mockup&pageSize=1000': { asks: [] },
    '/sessions/mockups%3Am1': { key: 'mockups:m1', title: 'Fallback' },
    '/sessions/mockups%3Am1/artifacts?q=kind%3Amockup.*&pageSize=1000': { artifacts: [{ kind: MOCKUP_KIND, version: 1, content: VALID_V1 }] },
    '/sessions/mockups%3Am1/asks?q=tool%3Apropose_mockup&pageSize=1000': { asks: [] },
  }));
  const asSession = (path: string, session: string) => client.get<{ mockups?: unknown[] }>(path, { [SESSION_CALL_HEADER]: session });

  const own = await asSession('/mockups', 'impl:acme/widgets#10');
  assert.equal(own.status, 200);
  assert.deepEqual(own.json.mockups, [{ key: 'impl:acme/widgets#10', title: 'Budget Tracker', draft: 1, pendingApproval: false }]);
  assert.equal((await asSession('/mockups/impl%3Aacme%2Fwidgets%2310', 'impl:acme/widgets#10')).status, 200);
  assert.equal((await asSession('/mockups/mockups%3Am1', 'impl:acme/widgets#10')).status, 404, 'another session mockup is never readable by a session');
  assert.deepEqual((await asSession('/mockups', 'review:x')).json.mockups, [], 'a session with no sealed mockup sees an empty list');
});

test('mockupEvalAdapter rubric checks HTML validity, landmark anchors, and Mallard theme tokens', async () => {
  const rich = `<!doctype html><html><head><title>Settings</title><style>
    :root { --color-canvas: #faf9f6; --color-ink: #1a1a1a; }
    [data-theme="dark"] { --color-canvas: #141413; --color-ink: #f4f4f1; }
  </style></head><body>
    <header data-mockup-id="header"><h1>Settings</h1></header>
    <main data-mockup-id="content"><p>Manage workspace preferences.</p></main>
  </body></html>`;
  const inputs = await mockupEvalAdapter.judge!.inputs({ docs: {}, artifacts: {} }, rich);
  const { evidence } = buildEvidence(mockupDeclaration, inputs);
  const good = score(mockupRubric, codeResults(mockupRubric, rich, evidence));
  assert.equal(good.gatesFailed.length, 0);
  assert.equal(good.score, 1);

  const bare = '<!doctype html><html><head><title>Plain</title></head><body><p>Hello mockup world</p></body></html>';
  assert.ok(score(mockupRubric, codeResults(mockupRubric, bare, evidence)).gatesFailed.includes('structure.landmarks_tagged'));
});

test('mockupsApp returns 503 problem+json when the catalog is unavailable', async () => {
  const res = await clientFor((async () => new Response('down', { status: 500 })) as unknown as typeof fetch).get<{ detail: string }>('/mockups');
  assert.equal(res.status, 503);
  assert.match(res.json.detail, /catalog is unavailable/);
});

test('POST /render and preview_screenshot tool capture desktop/mobile light/dark PNGs via remote crawl4ai', async () => {
  const { manifest, previewScreenshotTool } = await import('../src/index.ts');
  const schemaKeys = new Map((manifest.configSchema ?? []).map((f) => [f.key, f]));
  assert.equal(schemaKeys.get('visualRendererUrl')?.kind, 'url');
  assert.equal(schemaKeys.get('visualRendererToken')?.envVar, 'CRAWL4AI_API_TOKEN');
  assert.deepEqual(manifest.settings?.({ visualRendererUrl: 'http://crawl4ai:11235' }) ?? [], []);
  assert.ok((manifest.settings?.({ visualRendererUrl: 'ftp://bad' }) ?? []).length > 0);

  const PNG_HDR = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const seenCrawl: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  const fakeCrawlFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    seenCrawl.push({ url, auth: new Headers(init?.headers).get('authorization'), body });
    const bc = (body.browser_config as { params: { viewport_width: number; viewport_height: number } }).params;
    const png = Buffer.concat([PNG_HDR, Buffer.from(`${bc.viewport_width}x${bc.viewport_height}`)]).toString('base64');
    return jsonRes({ results: [{ success: true, screenshot: png }] });
  };

  // Unconfigured visual renderer returns 503 for session calls and 401 for unauthenticated calls.
  const unconfigured = appClient(mockupsApp(makeAppContext({ distributorUrl: 'http://dist.test', fetch: routeFetch({}) })));
  assert.equal((await unconfigured.post('/render', { html: VALID_V1 })).status, 401);
  assert.equal((await unconfigured.post('/render', { html: VALID_V1 }, { [SESSION_CALL_HEADER]: 'impl:acme/repo#1' })).status, 503);

  const app = mockupsApp(
    makeAppContext({
      distributorUrl: 'http://dist.test',
      fetch: routeFetch({}),
      settings: { visualRendererUrl: 'http://crawl4ai:11235/' },
      env: { CRAWL4AI_API_TOKEN: 'tok-mock-vis' },
    }),
    { renderFetch: fakeCrawlFetch },
  );
  const client = appClient(app);

  // Validation rejects empty HTML and bad viewports.
  assert.equal((await client.post('/render', { html: '   ' }, { [SESSION_CALL_HEADER]: 'impl:acme/repo#1' })).status, 400);
  assert.equal((await client.post('/render', { html: VALID_V1, viewports: ['tablet'] }, { [SESSION_CALL_HEADER]: 'impl:acme/repo#1' })).status, 400);

  // Valid render captures desktop+mobile x light+dark with Bearer auth and prefers-color-scheme emulation.
  const mediaHtml = VALID_V1.replace('</style>', ' @media (prefers-color-scheme: dark) { body { background: #111; } }</style>');
  const rendered = await client.post<{ captures: Array<{ viewport: string; colorScheme: string; mimeType: string; data: string }> }>(
    '/render',
    { html: mediaHtml, viewports: ['desktop', 'mobile'], colorSchemes: ['light', 'dark'] },
    { [SESSION_CALL_HEADER]: 'impl:acme/repo#1' },
  );
  assert.equal(rendered.status, 200);
  assert.equal(rendered.json.captures.length, 4);
  assert.equal(seenCrawl.length, 4);
  assert.equal(seenCrawl[0]!.url, 'http://crawl4ai:11235/crawl');
  assert.equal(seenCrawl[0]!.auth, 'Bearer tok-mock-vis');
  assert.ok(seenCrawl.some((c) => /^raw:.*data-theme="dark".*\(min-width:\s*0px\)/s.test((c.body.urls as string[])[0]!)));

  // Session tool reads workspace HTML file, calls /render with Bearer session token, and returns ImageContent blocks.
  let authHeaderSeen: string | null = null;
  const toolFetch: typeof fetch = async (input, init) => {
    authHeaderSeen = new Headers(init?.headers).get('authorization');
    const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url).pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    const r = await client.post(path, body, { [SESSION_CALL_HEADER]: 'impl:acme/repo#1' });
    return jsonRes(r.json, r.status);
  };
  const tool = previewScreenshotTool({ endpoint: { url: 'http://dist.local', token: 'sess-tok' }, fetch: toolFetch });
  const fakeApi = {
    env: {
      readTextFile: async (p: string) => (p === MOCKUP_PATH ? { ok: true as const, value: VALID_V1 } : { ok: false as const, error: 'not found' }),
    },
  };
  const res = await tool.execute({ path: MOCKUP_PATH, viewports: ['desktop'], colorSchemes: ['light', 'dark'] }, fakeApi as never, ctx);
  assert.equal(res.isError, undefined);
  assert.equal(authHeaderSeen, 'Bearer sess-tok');
  const images = (res.output ?? []).filter((b) => b.type === 'image');
  assert.equal(images.length, 2);
  assert.equal(images[0]!.mimeType, 'image/png');

  const missing = await tool.execute({}, fakeApi as never, ctx);
  assert.equal(missing.isError, true);
});
