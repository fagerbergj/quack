import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { obj, str } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Approvals, Artifacts, createAutoApprover, gated, modelWait, registerAutoApprover } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { snapshotFrames } from '../src/index.ts';
import { escalateTool, fauxSession, openLive, serveSession } from './helpers.ts';
import { nextFrame, runEnded } from './ws-helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

test('shutdown closes the server while a page holds its live socket open', async () => {
  const live = await openLive({ dir: dirs.make('quack-live-') });
  assert.equal((await nextFrame(live.ws, () => true)).type, 'view');
  const closed = new Promise((r) => live.ws.addEventListener('close', r));
  await live.server.shutdown();
  await closed;
  await live.session.close();
});

test('a session queued for a model slot sends a waiting frame on connect and on each change, and /ping reports it', async () => {
  const { session } = await fauxSession({ dir: dirs.make('quack-live-') });
  const { base, openWs, stop } = await serveSession(session);
  modelWait.set({ since: 1000, ahead: 2, provider: 'local' });
  const ws = openWs();
  try {
    assert.deepEqual((await nextFrame(ws, (f) => f.type === 'waiting')).waiting, { since: 1000, ahead: 2, provider: 'local' });
    const ping = await fetch(`${base}/ping`).then((r) => r.json());
    assert.deepEqual(ping.waiting, { since: 1000, ahead: 2, provider: 'local' });
    assert.equal(ping.note, 'Waiting for model capacity (2 ahead)');
    const cleared = nextFrame(ws, (f) => f.type === 'waiting' && f.waiting === null);
    modelWait.set(null);
    await cleared;
    assert.equal((await fetch(`${base}/ping`).then((r) => r.json())).waiting, undefined);
  } finally {
    ws.close();
    await stop();
    await session.close();
  }
});

test('streams the conversation view, then the run, and accepts input over the socket', async () => {
  const live = await openLive({ dir: dirs.make('quack-live-'), responses: [fauxAssistantMessage('Paris')] });
  try {
    assert.equal((await nextFrame(live.ws, () => true)).type, 'view');

    const bad = nextFrame(live.ws, (f) => f.type === 'error');
    live.ws.send(JSON.stringify({ type: 'input', input: '' }));
    assert.match((await bad).error, /non-empty/);

    const ended = nextFrame(live.ws, runEnded());
    const accepted = nextFrame(live.ws, (f) => f.type === 'accepted');
    live.ws.send(JSON.stringify({ type: 'input', input: 'Capital of France?', requestId: 'live-1' }));
    assert.equal((await accepted).submissionId !== undefined, true);
    assert.match(JSON.stringify((await ended).items), /Paris/);
  } finally {
    await live.stop();
  }
});

test('a failed submit is an error frame, and the session keeps streaming', async () => {
  const live = await openLive({ dir: dirs.make('quack-live-'), responses: [fauxAssistantMessage('still here')] });
  try {
    await nextFrame(live.ws, () => true);

    const submit = live.session.submit.bind(live.session);
    live.session.submit = async () => { throw new Error('storage unavailable'); };
    const failed = nextFrame(live.ws, (f) => f.type === 'error');
    live.ws.send(JSON.stringify({ type: 'input', input: 'hello' }));
    assert.equal((await failed).error, 'storage unavailable');

    live.session.submit = submit;
    const tooLong = nextFrame(live.ws, (f) => f.type === 'error');
    live.ws.send(JSON.stringify({ type: 'input', input: 'x'.repeat((1 << 20) + 1) }));
    assert.equal((await tooLong).error, 'input is too long');

    const ended = nextFrame(live.ws, runEnded());
    live.ws.send(JSON.stringify({ type: 'input', input: 'are you there?', requestId: 'live-2' }));
    assert.match(JSON.stringify((await ended).items), /still here/);
  } finally {
    await live.stop();
  }
});

test('an open question rides the socket as a standing frame and clears when answered, with no polling', async () => {
  const live = await openLive({
    dir: dirs.make('quack-live-'),
    responses: [fauxAssistantMessage(fauxToolCall('escalate', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('Done.')],
    extensions: [defineExtension({ name: 'demo', tools: [escalateTool()] })],
  });
  try {
    assert.deepEqual(await nextFrame(live.ws, (f) => f.type === 'standing'), { type: 'standing', questions: [], failures: [], approvals: [] });

    const asked = nextFrame(live.ws, (f) => f.type === 'standing' && f.questions.length === 1);
    await fetch(`${live.base}/invocations`, { method: 'POST', body: JSON.stringify({ input: 'go' }) });
    const [question] = (await asked).questions;
    assert.deepEqual([question.question, question.options], ['Who starts?', ['Pollard', 'Stevenson']]);

    const cleared = nextFrame(live.ws, (f) => f.type === 'standing' && f.questions.length === 0);
    const res = await fetch(`${live.base}/questions/${encodeURIComponent(question.id)}`, { method: 'POST', body: JSON.stringify({ choice: 'Pollard', by: 'jf' }) });
    assert.equal(res.status, 200);
    await cleared;
  } finally {
    await live.stop();
  }
});

test('a long ledger rides the socket deflated and arrives whole', async () => {
  const live = await openLive({ dir: dirs.make('quack-live-') });
  const versions = Array.from({ length: 20 }, (_, i) => ({ kind: 'demo.note', version: i + 1, hash: `h${i}`, content: JSON.stringify({ doc: 'x'.repeat(50_000) }), sealedAt: i, verdict: null }));
  try {
    await nextFrame(live.ws, (f) => f.type === 'artifacts');
    const sealed = nextFrame(live.ws, (f) => f.type === 'artifacts' && f.artifacts.length === versions.length);
    await live.session.root.commit(async (tx) => { (await tx.doc(Artifacts, live.session.root.id)).kinds['demo.note'] = { versions }; }, BACKGROUND_CONTEXT);
    assert.deepEqual((await sealed).artifacts, versions.map(({ content, ...row }, i) => (i === versions.length - 1 ? { ...row, content } : row)));
    assert.match(live.ws.extensions, /permessage-deflate/);
  } finally {
    await live.stop();
  }
});

test('the artifacts frame carries content for the newest version of each kind only, and keeps an empty one', async () => {
  const live = await openLive({ dir: dirs.make('quack-live-') });
  try {
    await nextFrame(live.ws, (f) => f.type === 'artifacts');
    const row = (kind: string, version: number, content: string) => ({ kind, version, hash: `${kind}${version}`, content, sealedAt: version, verdict: null, outcome: `v${version}` });
    const kinds = { a: { versions: [row('a', 1, 'old'), row('a', 2, 'new')] }, b: { versions: [row('b', 1, 'old'), row('b', 2, '')] } };
    const sealed = nextFrame(live.ws, (f) => f.type === 'artifacts' && f.artifacts.length === 4);
    await live.session.root.commit(async (tx) => { Object.assign((await tx.doc(Artifacts, live.session.root.id)).kinds, kinds); }, BACKGROUND_CONTEXT);
    const { artifacts } = await sealed;
    assert.deepEqual(artifacts.map((a: Record<string, unknown>) => [a.kind, a.version, 'content' in a ? a.content : 'absent', a.outcome]), [['a', 1, 'absent', 'v1'], ['a', 2, 'new', 'v2'], ['b', 1, 'absent', 'v1'], ['b', 2, '', 'v2']]);
  } finally {
    await live.stop();
  }
});

test('a gated call\'s approval and each sealed artifact ride the socket the moment they are committed', async () => {
  const post = gated(defineTool({ name: 'post_comment', description: 'post', parameters: obj({ body: str() }, { open: true }), execute: async () => ({ output: [{ type: 'text', text: 'posted' }] }) }));
  const live = await openLive({
    dir: dirs.make('quack-live-'),
    responses: [fauxAssistantMessage(fauxToolCall('post_comment', { body: 'LGTM' }), { stopReason: 'toolUse' }), fauxAssistantMessage('Done.')],
    extensions: [defineExtension({ name: 'demo', tools: [post] })],
  });
  try {
    assert.deepEqual(await nextFrame(live.ws, (f) => f.type === 'artifacts'), { type: 'artifacts', artifacts: [] });

    const asked = nextFrame(live.ws, (f) => f.type === 'standing' && f.approvals.length === 1);
    await fetch(`${live.base}/invocations`, { method: 'POST', body: JSON.stringify({ input: 'go' }) });
    const [approval] = (await asked).approvals;
    assert.deepEqual([approval.tool, approval.args], ['post_comment', { body: 'LGTM' }]);
    const cleared = nextFrame(live.ws, (f) => f.type === 'standing' && f.approvals.length === 0);
    const res = await fetch(`${live.base}/approvals/${encodeURIComponent(approval.id)}`, { method: 'POST', body: JSON.stringify({ decision: 'approve' }) });
    assert.equal(res.status, 200);
    await cleared;

    const version = { kind: 'demo.note', version: 1, hash: 'h', content: 'hi', sealedAt: 1, verdict: null };
    const sealed = nextFrame(live.ws, (f) => f.type === 'artifacts' && f.artifacts.length === 1);
    await live.session.root.commit(async (tx) => { (await tx.doc(Artifacts, live.session.root.id)).kinds['demo.note'] = { versions: [version] }; }, BACKGROUND_CONTEXT);
    assert.deepEqual((await sealed).artifacts, [version]);
  } finally {
    await live.stop();
  }
});

test('auto-approved verdicts ride the standing frame on live sockets and stopped snapshots, excluding human or withdrawn verdicts', async () => {
  const trash = gated(defineTool({ name: 'gmail_trash', description: 'trash', parameters: obj({ id: str() }, { open: true }), execute: async () => ({ output: [{ type: 'text', text: 'trashed' }] }) }));
  const call = fauxToolCall('gmail_trash', { id: 'm-1' });
  const own = dirs.make('quack-live-auto-');
  const unregister = registerAutoApprover(createAutoApprover({
    isEnabled: () => true,
    resolver: { id: 'clef/clef', async resolve() { return { choice: 'approve', confidence: 0.96, reason: 'User explicitly requested trashing m-1.' }; } },
  }));
  const live = await openLive({
    dir: own,
    responses: [fauxAssistantMessage(call, { stopReason: 'toolUse' }), fauxAssistantMessage('Done.')],
    extensions: [defineExtension({ name: 'demo', tools: [trash] })],
  });
  let stopped = false;
  try {
    const initial = await nextFrame(live.ws, (f) => f.type === 'standing');
    assert.equal('autoApproved' in initial, false);

    await live.session.root.commit(async (tx) => {
      const items = (await tx.doc(Approvals, live.session.root.id)).items;
      items['human-1'] = { tool: 'gmail_trash', args: {}, requestedAt: 1, verdict: { decision: 'approve', reason: 'ok', by: { kind: 'person', name: 'jason' }, at: 2 }, executing: true, done: true, callId: 'c-human' };
      items['legacy-1'] = { tool: 'gmail_trash', args: {}, requestedAt: 1, verdict: { decision: 'approve', reason: null, by: 'jason', at: 2 }, executing: true, done: true, callId: 'c-legacy' };
      items['rejected-1'] = { tool: 'gmail_trash', args: {}, requestedAt: 1, verdict: { decision: 'reject', reason: 'nope', by: { kind: 'checks' }, at: 2 }, executing: false, done: false, callId: 'c-rej' };
      items['withdrawn-1'] = { tool: 'gmail_trash', args: {}, requestedAt: 1, verdict: { decision: 'approve', reason: '[clef/clef] ok', by: { kind: 'auto' }, at: 2 }, executing: false, done: false, withdrawn: { at: 3, reason: 'steered', supersededBy: null }, callId: 'c-withdrawn' };
    }, BACKGROUND_CONTEXT);

    const gotAuto = nextFrame(live.ws, (f) => f.type === 'standing' && Array.isArray(f.autoApproved) && f.autoApproved.length === 1);
    const ended = nextFrame(live.ws, runEnded());
    await fetch(`${live.base}/invocations`, { method: 'POST', body: JSON.stringify({ input: 'Please trash m-1' }) });
    const standing = await gotAuto;
    await ended;

    assert.equal(standing.approvals.length, 0);
    assert.equal(standing.autoApproved?.length, 1);
    const [auto] = standing.autoApproved!;
    assert.equal(auto!.callId, call.id);
    assert.equal(auto!.tool, 'gmail_trash');
    assert.equal(auto!.reason, '[clef/clef] User explicitly requested trashing m-1.');
    assert.equal(typeof auto!.at, 'number');

    stopped = true;
    await live.stop();

    const frames = await snapshotFrames(own) as Array<{ type: string; autoApproved?: unknown[] }>;
    assert.deepEqual(frames.find((f) => f.type === 'standing')?.autoApproved, standing.autoApproved);
  } finally {
    unregister();
    if (!stopped) await live.stop();
  }
});

test('standing.autoApproved is bounded to the latest 200 entries sorted by verdict timestamp ascending', async () => {
  const own = dirs.make('quack-live-cap-');
  const { session } = await fauxSession({ dir: own });
  try {
    await session.root.commit(async (tx) => {
      const items = (await tx.doc(Approvals, session.root.id)).items;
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
