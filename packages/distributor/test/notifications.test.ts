import assert from 'node:assert/strict';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { num, obj, str } from '@earendil-works/pi-schema';
import { createCatalog, eventsRoute, fileJournal, sqliteCatalog, type CatalogEvent } from '@quack/catalog';
import { manifests } from '@quack/runtime/catalog';
import { gated, inProcessFetch, pendingApprovals, raiseAlert, resolveApproval, setDefaultSessionTitle } from '@quack/sdk';
import { createFakeClock, createJsonClient, tempDirs } from '@quack/sdk/testing';
import { openSession, sessionFacts, startLifecycleSender } from '@quack/session';
import { artifactLabelFrom, openNotifications as openPush } from '../src/notifications.ts';

const dirs = tempDirs();
const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  dirs.cleanup();
});

const NOW = 1_000_000_000;
const sub = (n: number) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: 'p', auth: 'a' } });

type SentPayload = { title: string; body: string; url: string; tag?: string; session?: string; ask?: { id: string; type: 'approval' | 'question' } };
type PushOpts = Parameters<typeof openPush>[0];

function pushClient(push: ReturnType<typeof openPush>) {
  return createJsonClient('http://push.test', { fetch: inProcessFetch((req, res) => void push.routes(req, res)) });
}

async function setup(opts: {
  failWith?: (endpoint: string) => number | undefined;
  subscribe?: number[];
  pushOpts?: Partial<PushOpts>;
} = {}) {
  const dir = opts.pushOpts?.dataDir ?? dirs.make('quack-push-');
  const clock = createFakeClock(NOW);
  const sent: Array<{ endpoint: string; payload: SentPayload }> = [];
  const push = openPush({
    dataDir: dir,
    now: clock.now,
    title: async () => 'Review #2095',
    send: async (s, payload) => {
      const statusCode = opts.failWith?.(s.endpoint);
      if (statusCode) throw Object.assign(new Error('push service said no'), { statusCode });
      sent.push({ endpoint: s.endpoint, payload: JSON.parse(payload) });
    },
    ...opts.pushOpts,
  });
  let closed = false;
  const close = () => { if (!closed) { closed = true; push.close(); } };
  cleanups.push(close);
  const api = pushClient(push);
  for (const n of opts.subscribe ?? []) await api.post('/push/subscribe', { subscription: sub(n) });
  return { dir, push, sent, api, clock, close };
}

let seq = 0;
const ev = (type: string, data: unknown, at = NOW) => ({ seq: ++seq, id: `${type}:${seq}`, at, type, data }) as CatalogEvent;
const approval = (id: string, at = NOW) => ev('ask.opened', { id, type: 'approval', createdAt: at, toolCall: { tool: 'post', args: {} } }, at);
const resolved = (id: string) => ev('ask.resolved', { id, choice: 'approve', by: { kind: 'tailnet' } });
const ended = (outcome: string, run = 1) => ev('run.ended', { run, outcome, failedSteps: [] });

test('a new pending approval sends one plain-words push to each subscription, and a replay sends none', async () => {
  const { push, sent } = await setup({ subscribe: [1, 2] });
  await push.notify('github:o/r#1', [approval('a1')]);
  await push.notify('github:o/r#1', [approval('a1')]);
  assert.deepEqual(sent.map((s) => s.endpoint).sort(), ['https://push.example/1', 'https://push.example/2']);
  assert.deepEqual(sent[0]!.payload, {
    title: 'Approval waiting: Review #2095', body: '', url: '#/s/github%3Ao%2Fr%231',
    tag: 'ask:github:o/r#1:a1', session: 'github:o/r#1', ask: { id: 'a1', type: 'approval' },
  });
});

test('an ask opened and resolved or cancelled in the same batch (e.g. auto-approved) sends no push', async () => {
  const { push, sent } = await setup({ subscribe: [1] });
  const cancelled = ev('ask.cancelled', { id: 'a2', run: 1 });
  await push.notify('s', [approval('a1'), resolved('a1'), approval('a2'), cancelled, approval('a3')]);
  assert.deepEqual(sent.map((s) => s.payload.tag), ['ask:s:a3']);
});

test('sent rows older than 7 days are pruned and zero subscriptions skips title lookup', async () => {
  let titleCalls = 0;
  const { push, sent, api, clock } = await setup({
    pushOpts: { title: async () => { titleCalls += 1; return 'Job'; } },
  });
  // With zero subscriptions, notify does not query titles or send.
  await push.notify('s', [approval('a0', clock.now())]);
  assert.deepEqual([titleCalls, sent.length], [0, 0]);
  await api.post('/push/subscribe', { subscription: sub(1) });
  await push.notify('s', [approval('a1', clock.now())]);
  assert.deepEqual(sent.map((s) => s.payload.tag), ['ask:s:a1']);
  // Advance past the 7-day sent TTL so a1's sent row is pruned.
  clock.advance(8 * 24 * 3600_000);
  await push.notify('s', [approval('a1', clock.now())]);
  assert.deepEqual(sent.map((s) => s.payload.tag), ['ask:s:a1', 'ask:s:a1']);
});

test('what was sent survives a restart, and resolved or stale events send nothing', async () => {
  const { dir, push, sent, close } = await setup({ subscribe: [1] });
  await push.notify('s', [approval('a1')]);
  close();
  const again = await setup({ pushOpts: { dataDir: dir, send: async (_s, p) => void sent.push({ endpoint: '', payload: JSON.parse(p) }) } });
  await again.push.notify('s', [approval('a1'), resolved('a2'), approval('a3', NOW - 7 * 3600_000), ev('judge.cleared', {})]);
  assert.equal(sent.length, 1);
});

test('questions and failed runs each push once; a later failed run pushes again', async () => {
  const { push, sent } = await setup({ subscribe: [1] });
  const question = ev('ask.opened', { id: 'q1', type: 'question', createdAt: NOW, prompt: { question: 'Ship  it?\nnow', options: ['y'], freeText: false } });
  await push.notify('s', [question, ended('failed', 1), ended('failed', 1), ended('failed', 2)]);
  assert.deepEqual(sent.map((s) => [s.payload.title, s.payload.body]), [
    ['Question waiting: Review #2095', 'Ship it? now'], ['Session failed: Review #2095', ''], ['Session failed: Review #2095', ''],
  ]);
});

test('an approval shows its summary', async () => {
  const { push, sent } = await setup({ subscribe: [1] });
  await push.notify('s', [ev('ask.opened', { id: 'a9', type: 'approval', createdAt: NOW, toolCall: { tool: 'post', args: { summary: 'Post the  review' } } })]);
  assert.equal(sent[0]!.payload.body, 'Post the review');
});

test("a run's end pushes the newest version of each kind as a report, once per version; a failed run's does not", async () => {
  const stored = [{ kind: 'cards', version: 1 }, { kind: 'cards', version: 2 }, { kind: 'review', version: 1 }];
  const { push, sent } = await setup({ subscribe: [1], pushOpts: { title: undefined, artifacts: async () => stored } });
  await push.notify('s', [ev('artifact.sealed', { kind: 'cards', version: 2, hash: 'h', content: 'c' })]);
  assert.equal(sent.length, 0, 'a seal alone is not a report');
  await push.notify('s', [ended('failed', 1)]);
  assert.deepEqual(sent.map((s) => s.payload.title), ['Session failed']);
  await push.notify('s', [ended('succeeded', 2)]);
  await push.notify('s', [ended('succeeded', 3)]);
  stored.push({ kind: 'cards', version: 3 });
  await push.notify('s', [ended('succeeded', 4)]);
  assert.deepEqual(sent.map((s) => s.payload.title), ['Session failed', 'Finished', 'Finished', 'Finished']);
});

test('finished-run pushes use manifest-contributed kind labels and include the artifact summary in the body', async () => {
  const bySession: Record<string, Array<{ kind: string; version: number; summary?: string }>> = {
    'github:o/r#42': [{ kind: 'github.review', version: 1, summary: 'Approve · no findings' }],
    'github:o/r#43': [{ kind: 'github.pr', version: 1, summary: 'Fix push labels' }],
    'research:abc': [{ kind: 'research.report', version: 1, summary: 'South Shore recommends arriving early.' }],
    'contracts:c1': [{ kind: 'contract.spec', version: 1, summary: 'Schema v2' }],
    'remarkable:n1': [{ kind: 'remarkable.transcript', version: 1, summary: 'Architecture · 4 pages' }],
    'sleeper:lg1:13:lineup': [{ kind: 'sleeper.cards', version: 1, summary: '134.2 vs 118.6 projected' }],
    'sleeper:lg1:13:waivers': [{ kind: 'sleeper.cards', version: 1, summary: 'Top add: RB1' }],
    'unknown:x': [{ kind: 'custom.thing', version: 1, summary: 'Done details' }],
  };
  const titles: Record<string, string> = {
    'github:o/r#42': 'Add eval leaderboard', 'github:o/r#43': 'Draft PR', 'research:abc': 'Hospital guidance',
    'contracts:c1': 'Report contract', 'remarkable:n1': 'Weekly notes',
    'sleeper:lg1:13:lineup': 'Week 13 lineup', 'sleeper:lg1:13:waivers': 'Week 13 waivers', 'unknown:x': 'Custom job',
  };
  const { push, sent } = await setup({
    subscribe: [1],
    pushOpts: { title: async (s) => titles[s], artifacts: async (s) => bySession[s] ?? [], artifactLabel: artifactLabelFrom(manifests) },
  });
  for (const s of Object.keys(bySession)) await push.notify(s, [ended('succeeded', 1)]);
  assert.deepEqual(sent.map(({ payload: { title, body } }) => ({ title, body })), [
    { title: 'Review ready: Add eval leaderboard', body: 'Approve · no findings' },
    { title: 'Pull request ready: Draft PR', body: 'Fix push labels' },
    { title: 'Research done: Hospital guidance', body: 'South Shore recommends arriving early.' },
    { title: 'Contract ready: Report contract', body: 'Schema v2' },
    { title: 'Transcribed: Weekly notes', body: 'Architecture · 4 pages' },
    { title: 'Lineup ready: Week 13 lineup', body: '134.2 vs 118.6 projected' },
    { title: 'Waivers ready: Week 13 waivers', body: 'Top add: RB1' },
    { title: 'Finished: Custom job', body: 'Done details' },
  ]);
});

test('a throwing artifactLabel callback falls back to Finished without dropping the push', async () => {
  const { push, sent } = await setup({
    subscribe: [1],
    pushOpts: {
      title: async () => 'Job',
      artifacts: async () => [{ kind: 'x', version: 1, summary: 'Summary line' }],
      artifactLabel: () => { throw new Error('boom'); },
    },
  });
  await push.notify('s', [ended('succeeded', 1)]);
  assert.deepEqual(sent.map(({ payload: { title, body } }) => ({ title, body })), [{ title: 'Finished: Job', body: 'Summary line' }]);
});

test('a 410 or 404 from the push service removes the subscription, other errors keep it', async () => {
  const { push, sent } = await setup({
    subscribe: [1, 2, 3, 4],
    failWith: (e) => (e.endsWith('/1') ? 410 : e.endsWith('/2') ? 404 : e.endsWith('/3') ? 500 : undefined),
  });
  const quiet = console.error;
  console.error = () => {};
  try {
    await push.notify('s', [approval('a1')]);
    await push.notify('s', [approval('a2')]);
  } finally {
    console.error = quiet;
  }
  assert.deepEqual(sent.map((s) => s.endpoint), ['https://push.example/4', 'https://push.example/4']);
});

test('subscribe validates, unsubscribe removes, test pushes to the asking device only, and the keys persist', async () => {
  const { dir, push, sent, api } = await setup();
  assert.equal((await api.post('/push/subscribe', { subscription: { endpoint: 'http://insecure/1', keys: { p256dh: 'p', auth: 'a' } } })).status, 400);
  assert.equal((await api.post('/push/test', { endpoint: sub(1).endpoint })).status, 404);
  await api.post('/push/subscribe', { subscription: sub(1) });
  await api.post('/push/subscribe', { subscription: sub(2) });
  assert.equal((await api.post('/push/test', { endpoint: sub(1).endpoint })).status, 200);
  assert.deepEqual(sent.map((s) => s.endpoint), ['https://push.example/1']);
  await api.post('/push/unsubscribe', { endpoint: sub(1).endpoint });
  await push.notify('s', [approval('a1')]);
  assert.deepEqual(sent.map((s) => s.endpoint), ['https://push.example/1', 'https://push.example/2']);
  const { publicKey } = (await api.get<{ publicKey: string }>('/push/key')).json;
  assert.ok(publicKey.length > 40);
  assert.equal((await stat(join(dir, 'vapid.json'))).mode & 0o077, 0);
  const reopened = openPush({ dataDir: dir });
  cleanups.push(() => reopened.close());
  const key2 = (await pushClient(reopened).get<{ publicKey: string }>('/push/key')).json;
  assert.equal(key2.publicKey, publicKey);
});

test('errors are problem+json: an unknown push route is 404, a missing endpoint 400, an oversized body 413', async () => {
  const { api } = await setup();
  const unknown = await api.post<{ detail: string }>('/push/nope', {});
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get('content-type'), 'application/problem+json');
  assert.equal(unknown.json.detail, 'not found');
  assert.equal((await api.get('/push/subscribe')).status, 404, 'a GET on a POST route is not a route');
  assert.equal((await api.post('/push/unsubscribe', {})).status, 400);
  assert.equal((await api.post('/push/test', { endpoint: 7 })).status, 400);
  assert.equal((await api.post('/push/test', { endpoint: sub(9).endpoint })).status, 404);
  assert.equal((await api.post('/push/subscribe', { subscription: 'x'.repeat(32 * 1024) })).status, 413);
});

// End-to-end harness wiring a real session, catalog, lifecycle sender, and notifications router.
async function lifecyclePushHarness(opts: {
  key: string;
  extensionName: string;
  tool: ReturnType<typeof defineTool>;
  responses: ReturnType<typeof fauxAssistantMessage>[];
  withCatalogTitle?: boolean;
}) {
  const dir = dirs.make('quack-push-e2e-');
  await writeFile(join(dir, 'session-key'), opts.key);
  await writeFile(join(dir, 'created'), String(NOW));
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(opts.responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({
    dir, models, now: () => new Date(NOW),
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: opts.extensionName, tools: [opts.tool] })] },
  });
  const catalog = createCatalog({ store: sqliteCatalog(join(dir, 'catalog.sqlite'), { currency: 'USD' }), journal: fileJournal(join(dir, 'journal')), now: () => NOW, log: () => {} });
  const { push, sent } = await setup({
    subscribe: [1],
    pushOpts: { dataDir: dir, title: opts.withCatalogTitle ? async (k) => (await catalog.getSession(k))?.title : undefined },
  });
  const route = eventsRoute(catalog, (k, events) => push.notify(k, events));
  const fetcher = inProcessFetch(async (req, res) => { if (!(await route(req, res, opts.key))) res.writeHead(404).end(); });
  const sender = await startLifecycleSender(session, { url: 'http://d', token: 't', key: opts.key, facts: () => sessionFacts(dir), fetch: fetcher, setTimer: () => () => {}, now: () => NOW });
  cleanups.push(async () => { await sender.stop(); await session.close(); await catalog.close(); });
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200 && !(await done()); i++) { await sender.flush(); await new Promise((r) => setImmediate(r)); }
  };
  return { key: opts.key, session, catalog, sent, until, pending: async () => (await pendingApprovals(session.root, ctx)).map((a) => a.id) };
}

test("a contract's approval push names the contract; after a person's rename, a later version's push and the list keep the person's title", async () => {
  const propose = gated(defineTool({ name: 'propose_contract', description: 'put a version up', parameters: obj({ version: num() }, { open: true }), execute: async () => ({ output: [{ type: 'text', text: 'approved' }] }) }));
  const submit = defineTool({
    name: 'submit_contract', description: 'seal and propose', parameters: obj({ title: str(), version: num() }, { open: true }), replay: 'safe',
    async execute(args, api, c) {
      const { title, version } = args as { title: string; version: number };
      await setDefaultSessionTitle(api, title, c);
      return propose.execute({ version } as never, api, c);
    },
  });
  const proposeV = (title: string, version: number) => fauxAssistantMessage(fauxToolCall('submit_contract', { title, version }), { stopReason: 'toolUse' });
  const s = await lifecyclePushHarness({
    key: 'contracts:push', extensionName: 'contracts', tool: submit, withCatalogTitle: true,
    responses: [proposeV('research.report artifact', 1), proposeV('research.report artifact, parsed', 2), fauxAssistantMessage('Done.')],
  });
  const run = s.session.submit('Design the JSON Schema contract (kind json-schema) for the research.report artifact, in its parsed form', undefined, true);
  await s.until(() => s.sent.length > 0);
  assert.deepEqual(s.sent.map((x) => x.payload.title), ['Approval waiting: research.report artifact']);
  await s.catalog.rename(s.key, 'Report contract');
  const [first] = await s.pending();
  await resolveApproval(s.session.root, first!, { decision: 'reject', reason: 'parse it first', by: { kind: 'person', name: 'jf' } }, ctx);
  await s.until(() => s.sent.length > 1);
  assert.deepEqual(s.sent.map((x) => x.payload.title), ['Approval waiting: research.report artifact', 'Approval waiting: Report contract']);
  const [second] = await s.pending();
  await resolveApproval(s.session.root, second!, { decision: 'approve', by: { kind: 'person', name: 'jf' } }, ctx);
  await run;
  const listed = async () => (await s.catalog.listSessions({})).rows.map((r) => r.title);
  await s.until(async () => (await s.catalog.getSession(s.key))?.state === 'idle');
  assert.deepEqual(await listed(), ['Report contract']);
  await s.catalog.rename(s.key, null);
  assert.deepEqual(await listed(), ['research.report artifact, parsed'], 'the newest set title is the default under the rename');
});

test('extension alerts push once per dedupeKey cooldown window across sessions and sanitize unsafe URLs', async () => {
  const { push, sent, clock } = await setup({ subscribe: [1], pushOpts: { title: undefined } });
  const alertEv = (at: number, extra: Record<string, unknown> = {}) => ({
    seq: ++seq, id: `alert:exa:${seq}`, at, type: 'research.alert', extension: true as const,
    data: { title: 'Exa API credits exhausted', body: 'web_search returned HTTP 402', dedupeKey: 'research:exa-402', url: 'https://dashboard.exa.ai/billing', ...extra },
  }) as CatalogEvent;

  await push.notify('sess-1', [alertEv(clock.now())]);
  // A second session hitting the same dedupeKey within 6h does not spam another push.
  await push.notify('sess-2', [alertEv(clock.now() + 60_000)]);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.payload, {
    title: 'Exa API credits exhausted',
    body: 'web_search returned HTTP 402',
    url: 'https://dashboard.exa.ai/billing',
    tag: 'alert:research:exa-402',
    session: 'sess-1',
  });

  // Past the 6h cooldown window, a fresh alert pushes again; an unsafe URL falls back to the session route.
  clock.advance(6 * 3600_000 + 1);
  await push.notify('sess-3', [alertEv(clock.now(), { url: 'javascript:alert(1)' })]);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.payload.url, '#/s/sess-3');
});

test('a session raising an alert via raiseAlert delivers a push through the lifecycle channel', async () => {
  const trigger = defineTool({
    name: 'trigger_alert', description: 'raises an operator alert', parameters: obj({}, { open: true }), replay: 'safe',
    async execute(_args, api, c) {
      await raiseAlert(api, { id: 'research.exa-credits', type: 'research.alert', dedupeKey: 'research:exa-402', title: 'Exa API credits exhausted', body: 'web_search returned HTTP 402', url: 'https://dashboard.exa.ai/billing' }, c);
      return { output: [{ type: 'text', text: 'alerted' }], isError: true };
    },
  });
  const s = await lifecyclePushHarness({
    key: 'research:exa-e2e', extensionName: 'research', tool: trigger,
    responses: [fauxAssistantMessage(fauxToolCall('trigger_alert', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('Done.')],
  });
  await s.session.submit('Run search', undefined, true);
  await s.until(() => s.sent.length > 0);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0]!.payload.title, 'Exa API credits exhausted');
  assert.equal(s.sent[0]!.payload.url, 'https://dashboard.exa.ai/billing');
  assert.equal(s.sent[0]!.payload.tag, 'alert:research:exa-402');
});
