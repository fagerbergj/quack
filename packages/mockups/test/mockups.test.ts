import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { buildEvidence, codeResults, score } from '@quack/judge';
import { Approvals, Artifacts, latestSealed, resolveApproval, sealedVersions, SESSION_CALL_HEADER } from '@quack/sdk';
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

test('validateMockupHtml accepts self-contained HTML and catches all policy/structure issues in one pass', () => {
  assert.deepEqual(validateMockupHtml(VALID_V1), []);
  assert.deepEqual(parseMockupMeta(VALID_V1), { title: 'Budget Tracker', description: 'Monthly spending overview and category caps' });
  assert.equal(summarizeMockup(VALID_V1), 'Budget Tracker — Monthly spending overview and category caps');

  const broken = `<html><head><link rel="stylesheet" href="theme.css"><script src="app.js"></script><style>@import "extra.css";</style></head><body><iframe src="x"></iframe><a href="javascript:alert(1)">x</a></body></html>`;
  const problems = validateMockupHtml(broken);
  assert.ok(problems.some((p) => /<title>/i.test(p)));
  assert.ok(problems.some((p) => /<body>/i.test(p)));
  assert.ok(problems.some((p) => /<script src=/i.test(p)));
  assert.ok(problems.some((p) => /external stylesheet/i.test(p)));
  assert.ok(problems.some((p) => /iframe/i.test(p)));
  assert.ok(problems.some((p) => /javascript:/i.test(p)));
});

test('Mockup Studio session lifecycle: write -> submit -> request changes with review block -> edit in place -> approve', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-mockups-'));
  try {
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
      dir,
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
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('mockupsApp lists Mockup Studio sessions and per-version standing, and designMockup starts mockups:<id>', async () => {
  const routes: Record<string, unknown> = {
    '/sessions?q=key%3Amockups%5C%3A*+AND+-state%3Aarchived&orderBy=createdAt&pageSize=200': {
      sessions: [{ key: 'mockups:m1', title: 'Fallback' }],
      nextPageToken: 'p2',
    },
    '/sessions?q=key%3Amockups%5C%3A*+AND+-state%3Aarchived&orderBy=createdAt&pageSize=200&pageToken=p2': {
      sessions: [{ key: 'mockups:m2', title: 'Page Two' }],
    },
    '/artifacts?q=kind%3Amockup%5C.html&pageSize=200': {
      artifacts: [
        { session: 'mockups:m1', kind: MOCKUP_KIND, version: 2 },
        { session: 's:chat-1', kind: MOCKUP_KIND, version: 1 },
      ],
    },
    '/sessions/s%3Achat-1': { key: 's:chat-1', title: 'Chat Session', state: 'idle' },
    '/sessions/s%3Achat-1/artifacts?q=kind%3Amockup.*&pageSize=1000': {
      artifacts: [{ kind: MOCKUP_KIND, version: 1, content: VALID_V1 }],
    },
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
  };

  const fakeFetch = (async (url: string) => {
    const path = url.replace('http://dist.test', '');
    if (!(path in routes)) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(routes[path]), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;

  const app = mockupsApp({ distributorUrl: 'http://dist.test', dataDir: '/tmp', fetch: fakeFetch, settings: {}, logger: { info() {}, warn() {}, error() {} } } as never);
  const callApp = async (path: string) => {
    let status = 0;
    let body = '';
    const res = {
      writeHead(code: number) { status = code; return res; },
      end(chunk?: string) { if (chunk) body += chunk; },
    } as unknown as ServerResponse;
    await app.handle({ method: 'GET', url: path } as IncomingMessage, res);
    return { status, json: JSON.parse(body) as Record<string, unknown> };
  };

  const list = await callApp('/mockups');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.mockups, [
    { key: 'mockups:m1', title: 'Budget Tracker', draft: 2, proposed: 2, approved: 2, changesRequested: 1, pendingApproval: false },
    { key: 'mockups:m2', title: 'Page Two', pendingApproval: false },
    { key: 's:chat-1', title: 'Budget Tracker', draft: 1, pendingApproval: false },
  ]);

  const one = await callApp('/mockups/mockups%3Am1');
  assert.equal(one.status, 200);
  assert.deepEqual(one.json.versions, [
    { version: 1, status: 'changes_requested' },
    { version: 2, status: 'approved' },
  ]);

  const badEscape = await callApp('/mockups/%zz');
  assert.equal(badEscape.status, 404);

  const generalistOne = await callApp('/mockups/s%3Achat-1');
  assert.equal(generalistOne.status, 200);
  assert.deepEqual(generalistOne.json.versions, [{ version: 1, status: 'draft' }]);

  let posted: { url: string; body: Record<string, unknown> } | undefined;
  const startFetch = (async (url: string, init?: RequestInit) => {
    posted = { url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : {} };
    return new Response(JSON.stringify({ status: 'accepted' }), { status: 202 });
  }) as unknown as typeof fetch;
  const started = await designMockup.start({ description: 'Personal finance dashboard. Show monthly caps.' }, { distributorUrl: 'http://dist.test', fetch: startFetch } as never);
  assert.match(started.session, /^mockups:/);
  assert.equal(started.title, 'Personal finance dashboard');
  assert.ok(posted?.url.includes('agent=quack'));
});

test('a session-stamped mockupsApp call reads only the own-session mockup, never the catalog', async () => {
  const routes: Record<string, unknown> = {
    '/sessions/impl%3Aacme%2Fwidgets%2310': { key: 'impl:acme/widgets#10', title: 'Implement acme/widgets#10', state: 'running' },
    '/sessions/impl%3Aacme%2Fwidgets%2310/artifacts?q=kind%3Amockup.*&pageSize=1000': {
      artifacts: [{ kind: MOCKUP_KIND, version: 1, content: VALID_V1 }],
    },
    '/sessions/impl%3Aacme%2Fwidgets%2310/asks?q=tool%3Apropose_mockup&pageSize=1000': { asks: [] },
    '/sessions/review%3Ax/artifacts?q=kind%3Amockup.*&pageSize=1000': { artifacts: [] },
    '/sessions/review%3Ax/asks?q=tool%3Apropose_mockup&pageSize=1000': { asks: [] },
    '/sessions/mockups%3Am1': { key: 'mockups:m1', title: 'Fallback' },
    '/sessions/mockups%3Am1/artifacts?q=kind%3Amockup.*&pageSize=1000': {
      artifacts: [{ kind: MOCKUP_KIND, version: 1, content: VALID_V1 }],
    },
    '/sessions/mockups%3Am1/asks?q=tool%3Apropose_mockup&pageSize=1000': { asks: [] },
  };
  const fakeFetch = (async (url: string) => {
    const path = url.replace('http://dist.test', '');
    if (!(path in routes)) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(routes[path]), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const app = mockupsApp({ distributorUrl: 'http://dist.test', dataDir: '/tmp', fetch: fakeFetch, settings: {}, logger: { info() {}, warn() {}, error() {} } } as never);
  const callApp = async (path: string, session?: string) => {
    let status = 0;
    let body = '';
    const res = {
      writeHead(code: number) { status = code; return res; },
      end(chunk?: string) { if (chunk) body += chunk; },
    } as unknown as ServerResponse;
    await app.handle({ method: 'GET', url: path, headers: session ? { [SESSION_CALL_HEADER]: session } : {} } as IncomingMessage, res);
    return { status, json: JSON.parse(body) as { mockups?: unknown[] } };
  };
  const own = await callApp('/mockups', 'impl:acme/widgets#10');
  assert.equal(own.status, 200);
  assert.deepEqual(own.json.mockups, [{ key: 'impl:acme/widgets#10', title: 'Budget Tracker', draft: 1, pendingApproval: false }]);
  const ownOne = await callApp('/mockups/impl%3Aacme%2Fwidgets%2310', 'impl:acme/widgets#10');
  assert.equal(ownOne.status, 200);
  assert.equal((await callApp('/mockups/mockups%3Am1', 'impl:acme/widgets#10')).status, 404, 'another session mockup is never readable by a session');
  const empty = await callApp('/mockups', 'review:x');
  assert.deepEqual(empty.json.mockups, [], 'a session with no sealed mockup sees an empty list');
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
  const weak = score(mockupRubric, codeResults(mockupRubric, bare, evidence));
  assert.ok(weak.gatesFailed.includes('structure.landmarks_tagged'));
});

test('mockupsApp returns 503 problem+json when the catalog is unavailable', async () => {
  const failingFetch = (async () => new Response('down', { status: 500 })) as unknown as typeof fetch;
  const app = mockupsApp({ distributorUrl: 'http://dist.test', dataDir: '/tmp', fetch: failingFetch, settings: {}, logger: { info() {}, warn() {}, error() {} } } as never);
  let status = 0;
  let body = '';
  const res = {
    writeHead(code: number) { status = code; return res; },
    end(chunk?: string) { if (chunk) body += chunk; },
  } as unknown as ServerResponse;
  await app.handle({ method: 'GET', url: '/mockups', headers: {} } as IncomingMessage, res);
  assert.equal(status, 503);
  assert.match((JSON.parse(body) as { detail: string }).detail, /catalog is unavailable/);
});
