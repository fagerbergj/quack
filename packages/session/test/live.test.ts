import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Approvals, Artifacts, createAutoApprover, decide, gated, modelWait, person, registerAutoApprover } from '@quack/sdk';
import { createSessionServer, openSession, snapshotFrames } from '../src/index.ts';
import { nextFrame, runEnded } from './ws-helpers.ts';

test('shutdown closes the server while a page holds its live socket open', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const own = await mkdtemp(join(tmpdir(), 'quack-live-'));
  after(() => rm(own, { recursive: true, force: true }));
  const session = await openSession({ dir: own, models, agent: { model: { provider: m.provider, modelId: m.id } } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
  assert.equal((await nextFrame(ws, () => true)).type, 'view');
  const closed = new Promise((r) => ws.addEventListener('close', r));
  await server.shutdown();
  await closed;
  await session.close();
});

const dir = await mkdtemp(join(tmpdir(), 'quack-live-'));
after(() => rm(dir, { recursive: true, force: true }));

test('a session queued for a model slot sends a waiting frame on connect and on each change, and /ping reports it', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const own = await mkdtemp(join(tmpdir(), 'quack-live-'));
  after(() => rm(own, { recursive: true, force: true }));
  const session = await openSession({ dir: own, models, agent: { model: { provider: m.provider, modelId: m.id } } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  modelWait.set({ since: 1000, ahead: 2, provider: 'local' });
  const ws = new WebSocket(`ws://${base}/ws`);
  assert.deepEqual((await nextFrame(ws, (f) => f.type === 'waiting')).waiting, { since: 1000, ahead: 2, provider: 'local' });
  const ping = await fetch(`http://${base}/ping`).then((r) => r.json());
  assert.deepEqual(ping.waiting, { since: 1000, ahead: 2, provider: 'local' });
  assert.equal(ping.note, 'Waiting for model capacity (2 ahead)');
  const cleared = nextFrame(ws, (f) => f.type === 'waiting' && f.waiting === null);
  modelWait.set(null);
  await cleared;
  assert.equal((await fetch(`http://${base}/ping`).then((r) => r.json())).waiting, undefined);
  ws.close();
  await server.shutdown();
  await session.close();
});

test('streams the conversation view, then the run, and accepts input over the socket', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses([fauxAssistantMessage('Paris')]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({ dir, models, agent: { model: { provider: m.provider, modelId: m.id } } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));

  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
  const snapshot = await nextFrame(ws, () => true);
  assert.equal(snapshot.type, 'view');

  const bad = nextFrame(ws, (f) => f.type === 'error');
  ws.send(JSON.stringify({ type: 'input', input: '' }));
  assert.match((await bad).error, /non-empty/);

  const ended = nextFrame(ws, runEnded());
  const accepted = nextFrame(ws, (f) => f.type === 'accepted');
  ws.send(JSON.stringify({ type: 'input', input: 'Capital of France?', requestId: 'live-1' }));
  assert.equal((await accepted).submissionId !== undefined, true);
  assert.match(JSON.stringify((await ended).items), /Paris/);

  ws.close();
  await new Promise((r) => server.close(r));
  await session.close();
});

test('a failed submit is an error frame, and the session keeps streaming', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses([fauxAssistantMessage('still here')]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({ dir: await mkdtemp(join(tmpdir(), 'quack-live-')), models, agent: { model: { provider: m.provider, modelId: m.id } } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
  await nextFrame(ws, () => true);

  const submit = session.submit.bind(session);
  session.submit = async () => { throw new Error('storage unavailable'); };
  const failed = nextFrame(ws, (f) => f.type === 'error');
  ws.send(JSON.stringify({ type: 'input', input: 'hello' }));
  assert.equal((await failed).error, 'storage unavailable');

  session.submit = submit;
  const tooLong = nextFrame(ws, (f) => f.type === 'error');
  ws.send(JSON.stringify({ type: 'input', input: 'x'.repeat((1 << 20) + 1) }));
  assert.equal((await tooLong).error, 'input is too long');

  const ended = nextFrame(ws, runEnded());
  ws.send(JSON.stringify({ type: 'input', input: 'are you there?', requestId: 'live-2' }));
  assert.match(JSON.stringify((await ended).items), /still here/);
  ws.close();
  await new Promise((r) => server.close(r));
  await session.close();
});

test('an open question rides the socket as a standing frame and clears when answered, with no polling', async () => {
  const escalate = defineTool({
    name: 'escalate', description: 'ask a person', parameters: obj({}, { open: true }), replay: 'safe',
    execute: async (_a, api, c) => {
      const d = await decide(api, { name: 'flex', question: 'Who starts?', options: ['Pollard', 'Stevenson'] }, [person()], c);
      return { output: [{ type: 'text', text: d?.choice ?? 'none' }] };
    },
  });
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses([fauxAssistantMessage(fauxToolCall('escalate', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('Done.')]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({ dir: await mkdtemp(join(tmpdir(), 'quack-live-')), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: 'demo', tools: [escalate] })] } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const quiet = nextFrame(ws, (f) => f.type === 'standing');
  assert.deepEqual(await quiet, { type: 'standing', questions: [], failures: [], approvals: [] });

  const asked = nextFrame(ws, (f) => f.type === 'standing' && f.questions.length === 1);
  await fetch(`http://127.0.0.1:${port}/invocations`, { method: 'POST', body: JSON.stringify({ input: 'go' }) });
  const [question] = (await asked).questions;
  assert.deepEqual([question.question, question.options], ['Who starts?', ['Pollard', 'Stevenson']]);

  const cleared = nextFrame(ws, (f) => f.type === 'standing' && f.questions.length === 0);
  const res = await fetch(`http://127.0.0.1:${port}/questions/${encodeURIComponent(question.id)}`, { method: 'POST', body: JSON.stringify({ choice: 'Pollard', by: 'jf' }) });
  assert.equal(res.status, 200);
  await cleared;

  ws.close();
  await new Promise((r) => server.close(r));
  await session.close();
});

test('a long ledger rides the socket deflated and arrives whole', async () => {
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({ dir: await mkdtemp(join(tmpdir(), 'quack-live-')), models, agent: { model: { provider: m.provider, modelId: m.id } } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
  const versions = Array.from({ length: 20 }, (_, i) => ({ kind: 'demo.note', version: i + 1, hash: `h${i}`, content: JSON.stringify({ doc: 'x'.repeat(50_000) }), sealedAt: i, verdict: null }));
  await nextFrame(ws, (f) => f.type === 'artifacts');
  const sealed = nextFrame(ws, (f) => f.type === 'artifacts' && f.artifacts.length === versions.length);
  await session.root.commit(async (tx) => { (await tx.doc(Artifacts, session.root.id)).kinds['demo.note'] = { versions }; }, BACKGROUND_CONTEXT);
  assert.deepEqual((await sealed).artifacts, versions.map(({ content, ...row }, i) => (i === versions.length - 1 ? { ...row, content } : row)));
  const negotiated = ws.extensions;
  ws.close();
  await new Promise((r) => server.close(r));
  await session.close();
  assert.match(negotiated, /permessage-deflate/);
});

test('the artifacts frame carries content for the newest version of each kind only, and keeps an empty one', async () => {
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({ dir: await mkdtemp(join(tmpdir(), 'quack-live-')), models, agent: { model: { provider: m.provider, modelId: m.id } } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
  await nextFrame(ws, (f) => f.type === 'artifacts');
  const row = (kind: string, version: number, content: string) => ({ kind, version, hash: `${kind}${version}`, content, sealedAt: version, verdict: null, outcome: `v${version}` });
  const kinds = { a: { versions: [row('a', 1, 'old'), row('a', 2, 'new')] }, b: { versions: [row('b', 1, 'old'), row('b', 2, '')] } };
  const sealed = nextFrame(ws, (f) => f.type === 'artifacts' && f.artifacts.length === 4);
  await session.root.commit(async (tx) => { Object.assign((await tx.doc(Artifacts, session.root.id)).kinds, kinds); }, BACKGROUND_CONTEXT);
  const { artifacts } = await sealed;
  assert.deepEqual(artifacts.map((a: Record<string, unknown>) => [a.kind, a.version, 'content' in a ? a.content : 'absent', a.outcome]), [['a', 1, 'absent', 'v1'], ['a', 2, 'new', 'v2'], ['b', 1, 'absent', 'v1'], ['b', 2, '', 'v2']]);
  ws.close();
  await new Promise((r) => server.close(r));
  await session.close();
});

test('a gated call\'s approval and each sealed artifact ride the socket the moment they are committed', async () => {
  const post = gated(defineTool({ name: 'post_comment', description: 'post', parameters: obj({ body: str() }, { open: true }), execute: async () => ({ output: [{ type: 'text', text: 'posted' }] }) }));
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses([fauxAssistantMessage(fauxToolCall('post_comment', { body: 'LGTM' }), { stopReason: 'toolUse' }), fauxAssistantMessage('Done.')]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({ dir: await mkdtemp(join(tmpdir(), 'quack-live-')), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: 'demo', tools: [post] })] } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  assert.deepEqual(await nextFrame(ws, (f) => f.type === 'artifacts'), { type: 'artifacts', artifacts: [] });

  const asked = nextFrame(ws, (f) => f.type === 'standing' && f.approvals.length === 1);
  await fetch(`http://127.0.0.1:${port}/invocations`, { method: 'POST', body: JSON.stringify({ input: 'go' }) });
  const [approval] = (await asked).approvals;
  assert.deepEqual([approval.tool, approval.args], ['post_comment', { body: 'LGTM' }]);
  const cleared = nextFrame(ws, (f) => f.type === 'standing' && f.approvals.length === 0);
  const res = await fetch(`http://127.0.0.1:${port}/approvals/${encodeURIComponent(approval.id)}`, { method: 'POST', body: JSON.stringify({ decision: 'approve' }) });
  assert.equal(res.status, 200);
  await cleared;

  const version = { kind: 'demo.note', version: 1, hash: 'h', content: 'hi', sealedAt: 1, verdict: null };
  const sealed = nextFrame(ws, (f) => f.type === 'artifacts' && f.artifacts.length === 1);
  await session.root.commit(async (tx) => { (await tx.doc(Artifacts, session.root.id)).kinds['demo.note'] = { versions: [version] }; }, BACKGROUND_CONTEXT);
  assert.deepEqual((await sealed).artifacts, [version]);

  ws.close();
  await new Promise((r) => server.close(r));
  await session.close();
});

test('auto-approved verdicts ride the standing frame on live sockets and stopped snapshots, excluding human or withdrawn verdicts', async () => {
  const trash = gated(defineTool({ name: 'gmail_trash', description: 'trash', parameters: obj({ id: str() }, { open: true }), execute: async () => ({ output: [{ type: 'text', text: 'trashed' }] }) }));
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  const call = fauxToolCall('gmail_trash', { id: 'm-1' });
  faux.setResponses([fauxAssistantMessage(call, { stopReason: 'toolUse' }), fauxAssistantMessage('Done.')]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const own = await mkdtemp(join(tmpdir(), 'quack-live-auto-'));
  after(() => rm(own, { recursive: true, force: true }));
  const unregister = registerAutoApprover(createAutoApprover({
    isEnabled: () => true,
    resolver: { id: 'clef/clef', async resolve() { return { choice: 'approve', confidence: 0.96, reason: 'User explicitly requested trashing m-1.' }; } },
  }));
  const session = await openSession({ dir: own, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: 'demo', tools: [trash] })] } });
  const server = createSessionServer(session).listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  try {
    const initial = await nextFrame(ws, (f) => f.type === 'standing');
    assert.equal('autoApproved' in initial, false);

    // Seed non-auto verdicts to verify only `{ kind: 'auto' }` approvals are exposed.
    await session.root.commit(async (tx) => {
      const items = (await tx.doc(Approvals, session.root.id)).items;
      items['human-1'] = { tool: 'gmail_trash', args: {}, requestedAt: 1, verdict: { decision: 'approve', reason: 'ok', by: { kind: 'person', name: 'jason' }, at: 2 }, executing: true, done: true, callId: 'c-human' };
      items['legacy-1'] = { tool: 'gmail_trash', args: {}, requestedAt: 1, verdict: { decision: 'approve', reason: null, by: 'jason', at: 2 }, executing: true, done: true, callId: 'c-legacy' };
      items['rejected-1'] = { tool: 'gmail_trash', args: {}, requestedAt: 1, verdict: { decision: 'reject', reason: 'nope', by: { kind: 'checks' }, at: 2 }, executing: false, done: false, callId: 'c-rej' };
      items['withdrawn-1'] = { tool: 'gmail_trash', args: {}, requestedAt: 1, verdict: { decision: 'approve', reason: '[clef/clef] ok', by: { kind: 'auto' }, at: 2 }, executing: false, done: false, withdrawn: { at: 3, reason: 'steered', supersededBy: null }, callId: 'c-withdrawn' };
    }, BACKGROUND_CONTEXT);

    const gotAuto = nextFrame(ws, (f) => f.type === 'standing' && Array.isArray(f.autoApproved) && f.autoApproved.length === 1);
    const ended = nextFrame(ws, runEnded());
    await fetch(`http://127.0.0.1:${port}/invocations`, { method: 'POST', body: JSON.stringify({ input: 'Please trash m-1' }) });
    const standing = await gotAuto;
    await ended;

    assert.equal(standing.approvals.length, 0);
    assert.equal(standing.autoApproved?.length, 1);
    const [auto] = standing.autoApproved!;
    assert.equal(auto!.callId, call.id);
    assert.equal(auto!.tool, 'gmail_trash');
    assert.equal(auto!.reason, '[clef/clef] User explicitly requested trashing m-1.');
    assert.equal(typeof auto!.at, 'number');

    ws.close();
    await new Promise((r) => server.close(r));
    await session.close();

    // Stopped-session snapshots carry the exact same autoApproved list.
    const frames = await snapshotFrames(own) as Array<{ type: string; autoApproved?: unknown[] }>;
    const snapStanding = frames.find((f) => f.type === 'standing');
    assert.deepEqual(snapStanding?.autoApproved, standing.autoApproved);
  } finally {
    unregister();
    ws.close();
    if (server.listening) await new Promise((r) => server.close(r));
  }
});

test('standing.autoApproved is bounded to the latest 200 entries sorted by verdict timestamp ascending', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const own = await mkdtemp(join(tmpdir(), 'quack-live-cap-'));
  after(() => rm(own, { recursive: true, force: true }));
  const session = await openSession({ dir: own, models, agent: { model: { provider: m.provider, modelId: m.id } } });
  try {
    await session.root.commit(async (tx) => {
      const items = (await tx.doc(Approvals, session.root.id)).items;
      // Insert 210 entries in reverse timestamp order to verify both sorting and capping.
      for (let i = 209; i >= 0; i--) {
        items[`a-${i}`] = { tool: 'gmail_trash', args: {}, requestedAt: 1000 + i, verdict: { decision: 'approve', reason: `r-${i}`, by: { kind: 'auto' }, at: 2000 + i }, executing: true, done: true, callId: `c-${i}` };
      }
    }, BACKGROUND_CONTEXT);
  } finally {
    await session.close();
  }
  const frames = await snapshotFrames(own) as Array<{ type: string; autoApproved?: Array<{ id: string; at: number }> }>;
  const autoApproved = frames.find((f) => f.type === 'standing')?.autoApproved ?? [];
  assert.equal(autoApproved.length, 200);
  assert.deepEqual(autoApproved[0], { id: 'a-10', callId: 'c-10', tool: 'gmail_trash', reason: 'r-10', at: 2010 });
  assert.deepEqual(autoApproved.at(-1), { id: 'a-209', callId: 'c-209', tool: 'gmail_trash', reason: 'r-209', at: 2209 });
});
