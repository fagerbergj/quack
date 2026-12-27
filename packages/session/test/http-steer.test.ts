import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { createJsonClient, tempDirs } from '@quack/sdk/testing';
import { fauxSession, serveSession, userTexts } from './helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

test('an HTTP steer joins the running run at its next turn instead of queueing behind it', async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  const hold = defineTool({
    name: 'hold', description: 'hold until released', parameters: obj({}, { open: true }),
    execute: async () => (started(), await held, { output: [{ type: 'text', text: 'held' }] }),
  });
  const turns: string[][] = [];
  const { session } = await fauxSession({
    dir: dirs.make('quack-http-steer-'),
    responses: [() => fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' }), (c: { messages: Array<{ role: string; content: unknown }> }) => (turns.push(userTexts(c)), fauxAssistantMessage('checked both'))] as never,
    extensions: [defineExtension({ name: 'demo', tools: [hold] })],
  });
  const srv = await serveSession(session);
  t.after(async () => { release(); await srv.stop(); await session.close(); });
  const client = createJsonClient(srv.base);

  await client.post('/invocations', { input: 'check the code' });
  await running;
  assert.equal((await client.post('/invocations', { input: 'x', whenBusy: 'later' })).status, 400);
  const steer = await client.post<{ submissionId: string }>('/invocations', { input: 'also check the docs', requestId: 'd-1/steer', whenBusy: 'steer' });
  assert.equal(steer.status, 202, JSON.stringify(steer.json));
  const again = await client.post<{ submissionId: string }>('/invocations', { input: 'also check the docs', requestId: 'd-1/steer', whenBusy: 'steer' });
  assert.equal(again.json.submissionId, steer.json.submissionId);
  release();
  const settled = await (await session.harness.submission(steer.json.submissionId as never, ctx))!.wait(ctx);
  assert.equal(settled.status, 'done');
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.filter((u) => u.includes('also check the docs')).length, 1, `the turn after the tool saw the steer once: ${JSON.stringify(turns)}`);
});
