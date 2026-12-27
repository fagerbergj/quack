import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { obj, str } from '@earendil-works/pi-schema';
import { Approvals, pendingApprovals, resolveApproval, type Action, type Approval } from '@quack/sdk';
import { jsonRes, tempDirs } from '@quack/sdk/testing';
import { openSession } from '@quack/session';
import { homeSessionExtensions } from '../src/index.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const JF = { kind: 'person', name: 'jf' } as const;
const started: unknown[] = [];
const ping: Action<ReturnType<typeof obj>> = {
  name: 'ping_thing', summary: 'Pings a thing', params: obj({ thing: str() }, { open: true }),
  async start(params) { started.push(params); return { session: 'thing:1', title: 'Ping thing' }; },
};

type Responses = Parameters<ReturnType<typeof fauxProvider>['setResponses']>[0];
const homeSession = (...responses: Responses) => homeSessionWith(async () => jsonRes({ error: 'no such app' }, 404), ...responses);

async function homeSessionWith(doFetch: typeof fetch, ...responses: Responses) {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return openSession({ dir: dirs.make('quack-home-'), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: homeSessionExtensions([ping], { distributorUrl: 'http://127.0.0.1:1', fetch: doFetch, env: {} }) } });
}

const callStart = () => fauxAssistantMessage(fauxToolCall('start', { action: 'ping_thing', params: { thing: 'x' } }), { stopReason: 'toolUse' });
const openApprovals = (doc: { items: Record<string, Approval> } | null) =>
  Object.entries(doc?.items ?? {}).filter(([, a]) => !a.verdict && !a.withdrawn).map(([id, a]) => ({ id, ...a }));

async function pendingAll(session: Awaited<ReturnType<typeof homeSession>>, count: number) {
  await session.root.commit(async (tx) => { await tx.doc(Approvals, session.root.id); }, BACKGROUND_CONTEXT);
  const watch = (await session.harness.watchDoc(Approvals, session.root.id, BACKGROUND_CONTEXT))!;
  try {
    return await new Promise<Array<Approval & { id: string }>>((resolve) => {
      const hit = () => { const items = openApprovals(watch.value); return items.length >= count ? items : undefined; };
      if (hit()) return resolve(hit()!);
      watch.start(async () => { if (hit()) resolve(hit()!); });
    });
  } finally {
    await watch.stop();
  }
}
const pending = async (session: Awaited<ReturnType<typeof homeSession>>) => (await pendingAll(session, 1))[0]!;

test('parallel starts each keep their own open ask', async () => {
  started.length = 0;
  const call = (thing: string) => fauxToolCall('start', { action: 'ping_thing', params: { thing } });
  const session = await homeSession(fauxAssistantMessage([call('a'), call('b'), call('c')], { stopReason: 'toolUse' }), fauxAssistantMessage('Started all three.'));
  await session.submit('ping a, b and c', 'r4');
  const asks = await pendingAll(session, 3);
  await session.withdrawEnded();
  assert.deepEqual((await pendingApprovals(session.root, BACKGROUND_CONTEXT)).map((a) => a.id), asks.map((a) => a.id));
  assert.ok(asks.every((a) => !a.withdrawn));
  for (const a of asks) await resolveApproval(session.root, a.id, { decision: 'approve', by: JF }, BACKGROUND_CONTEXT);
  assert.equal((await session.submit('ping a, b and c', 'r4', true)).status, 'done');
  assert.deepEqual(started.map((p) => (p as { thing: string }).thing).sort(), ['a', 'b', 'c']);
  await session.close();
});

test('start asks first, showing the summary and filled params, and runs the action only once approved', async () => {
  started.length = 0;
  const session = await homeSession(callStart(), fauxAssistantMessage('Started.'));
  await session.submit('ping x', 'r1');
  const item = await pending(session);
  assert.deepEqual([item.tool, item.args, started], ['start', { action: 'ping_thing', summary: 'Pings a thing: thing x', params: { thing: 'x' } }, []]);
  assert.equal(await resolveApproval(session.root, item.id, { decision: 'approve', by: JF }, BACKGROUND_CONTEXT), true);
  assert.equal((await session.submit('ping x', 'r1', true)).status, 'done');
  assert.deepEqual(started, [{ thing: 'x' }]);
  await session.close();
});

test("an approved start records the session's key with Home's app, which reports its run's end", async () => {
  const posts: string[] = [];
  const recording: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    posts.push(`${url} ${typeof init?.body === 'string' ? init.body : ''}`);
    return jsonRes({ ok: true });
  };
  const session = await homeSessionWith(recording, callStart(), fauxAssistantMessage('Started.'));
  await session.submit('ping x', 'r3');
  await resolveApproval(session.root, (await pending(session)).id, { decision: 'approve', by: JF }, BACKGROUND_CONTEXT);
  assert.equal((await session.submit('ping x', 'r3', true)).status, 'done');
  assert.deepEqual(posts, ['http://127.0.0.1:1/apps/home/started {"key":"thing:1"}']);
  await session.close();
});

test('a rejected start never runs the action', async () => {
  started.length = 0;
  const session = await homeSession(callStart(), fauxAssistantMessage('Ok, not starting.'));
  await session.submit('ping x', 'r2');
  await resolveApproval(session.root, (await pending(session)).id, { decision: 'reject', reason: 'no', by: JF }, BACKGROUND_CONTEXT);
  assert.equal((await session.submit('ping x', 'r2', true)).status, 'done');
  assert.deepEqual(started, []);
  await session.close();
});
