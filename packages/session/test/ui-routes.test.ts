import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { attachVerdict, seal, type ArtifactKind } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { fauxSession, serveSession } from './helpers.ts';
import { nextFrame, runEnded } from './ws-helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const note: ArtifactKind = { kind: 'test.note', path: 'note.md' };

async function serve(extension: ReturnType<typeof defineExtension>, ...responses: FauxResponseStep[]) {
  const { session } = await fauxSession({ dir: dirs.make('quack-ui-routes-'), responses, extensions: [CodingTools, extension] });
  const srv = await serveSession(session);
  return { session, base: srv.base, openWs: srv.openWs, stop: async () => { await srv.stop(); await session.close(); } };
}

test('POST /abort ends a run that is waiting on a tool', async () => {
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  const hang = defineTool({
    name: 'hang',
    description: 'waits until aborted',
    parameters: obj({}, { open: true }),
    execute: async (_a, _api, ctx) => {
      started();
      await new Promise((r) => ctx.abortSignal?.addEventListener('abort', r));
      return { output: [{ type: 'text', text: 'stopped' }] };
    },
  });
  const h = await serve(defineExtension({ name: 'hang', tools: [hang] }), fauxAssistantMessage(fauxToolCall('hang', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('unreachable'));
  const ws = new WebSocket(`${h.base.replace('http', 'ws')}/ws`);
  try {
    await nextFrame(ws, (f) => f.type === 'view');
    const ended = nextFrame(ws, runEnded());
    await fetch(`${h.base}/invocations`, { method: 'POST', body: JSON.stringify({ input: 'go', requestId: 'a-1' }) });
    await running;
    const res = await fetch(`${h.base}/abort`, { method: 'POST' });
    assert.deepEqual([res.status, await res.json()], [200, { aborted: true }]);
    await ended;
    assert.equal((await h.session.standing()).busy, false);
  } finally {
    ws.close();
    await h.stop();
  }
});

test('GET /artifacts lists sealed versions with their verdicts', async () => {
  const submit = defineTool({
    name: 'submit',
    description: 'seal and check',
    parameters: obj({}, { open: true }),
    replay: 'safe',
    execute: async (_a, api, ctx) => {
      const { artifact: sealed } = await seal(api, note, ctx);
      await attachVerdict(api, note.kind, sealed.version, { passed: false, checks: [] }, ctx);
      return { output: [{ type: 'text', text: 'sealed' }] };
    },
  });
  const h = await serve(
    defineExtension({ name: 'note', tools: [submit] }),
    fauxAssistantMessage(fauxToolCall('write', { path: 'note.md', content: 'hello' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('submit', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'),
  );
  try {
    assert.deepEqual(await (await fetch(`${h.base}/artifacts`)).json(), { artifacts: [] });
    await h.session.submit('write it', 'n-1', true);
    const { artifacts } = (await (await fetch(`${h.base}/artifacts`)).json()) as { artifacts: Array<Record<string, unknown>> };
    assert.equal(artifacts.length, 1);
    assert.deepEqual([artifacts[0].kind, artifacts[0].version, artifacts[0].content, artifacts[0].verdict], ['test.note', 1, 'hello', { passed: false, checks: [] }]);
  } finally {
    await h.stop();
  }
});

test('GET /messages returns the newest person and assistant messages, oldest first, capped by limit', async () => {
  const h = await serve(
    defineExtension({ name: 'none' }),
    fauxAssistantMessage(fauxToolCall('noop', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('first answer'),
    fauxAssistantMessage('second answer'),
  );
  try {
    await h.session.submit('first question', 'm-1', true);
    await h.session.submit('second question', 'm-2', true);
    const read = async (query: string) => (await (await fetch(`${h.base}/messages${query}`)).json()) as { messages: Array<{ role: string; text: string }>; hasMore?: boolean };
    const all = await read('');
    assert.deepEqual(all.messages.map((m) => [m.role, m.text]), [['user', 'first question'], ['assistant', 'first answer'], ['user', 'second question'], ['assistant', 'second answer']]);
    assert.equal(all.hasMore, undefined);
    const capped = await read('?limit=2');
    assert.deepEqual(capped.messages.map((m) => m.text), ['second question', 'second answer']);
    assert.equal(capped.hasMore, true);
    assert.equal((await read('?limit=-5')).messages.length, 4);
    assert.equal((await read('?limit=4')).hasMore, undefined);
  } finally {
    await h.stop();
  }
});

test('GET /export returns the transcript with tool calls and results, and the sealed artifacts', async () => {
  const h = await serve(defineExtension({ name: 'none' }), fauxAssistantMessage(fauxToolCall('write', { path: 'a.md', content: 'x' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done'));
  try {
    await h.session.submit('write it', 'e-1', true);
    const body = (await (await fetch(`${h.base}/export`)).json()) as { transcript: Array<{ kind: string }>; artifacts: unknown[] };
    assert.deepEqual(body.transcript.map((e) => e.kind), ['pi.user', 'pi.assistant', 'pi.tool-result', 'pi.assistant']);
    assert.deepEqual(body.artifacts, []);
  } finally {
    await h.stop();
  }
});

test('errors are RFC 9457 problem+json, and an oversized body is 413', async () => {
  const { base, stop } = await serve(defineExtension({ name: 'none' }));
  try {
    const missing = await fetch(`${base}/nope`);
    assert.equal(missing.headers.get('content-type'), 'application/problem+json');
    assert.deepEqual(await missing.json(), { type: 'about:blank', title: 'Not Found', status: 404, detail: 'not found', error: 'not found' });
    const bad = await fetch(`${base}/invocations`, { method: 'POST', body: 'not json' });
    assert.equal(bad.status, 400);
    assert.equal(bad.headers.get('content-type'), 'application/problem+json');
    const big = await fetch(`${base}/invocations`, { method: 'POST', body: JSON.stringify({ input: 'x'.repeat(2 * 1024 * 1024) }) });
    assert.equal(big.status, 413);
    assert.equal((await big.json()).detail, 'body too large');
  } finally {
    await stop();
  }
});

test('a query string does not change which route answers', async () => {
  const { base, stop } = await serve(defineExtension({ name: 'none' }));
  try {
    for (const path of ['/approvals?state=pending', '/failures?x=1', '/meta?x=1', '/ping?x=1', '/messages?limit=2']) {
      assert.equal((await fetch(base + path)).status, 200, path);
    }
    assert.equal((await fetch(`${base}/nope?x=1`)).status, 404);
  } finally {
    await stop();
  }
});
