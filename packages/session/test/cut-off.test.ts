import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { tempDirs } from '@quack/sdk/testing';
import { CUT_OFF_LIMIT } from '../src/cut-off.ts';
import { fauxSession } from './helpers.ts';

const dirs = tempDirs();
const root = dirs.make('quack-cutoff-');
after(() => dirs.cleanup());

async function run(name: string, replies: ReturnType<typeof fauxAssistantMessage>[]) {
  let calls = 0;
  let last = '';
  const { session } = await fauxSession({
    dir: join(root, name),
    responses: replies.map((r) => (c) => (calls++, (last = JSON.stringify(c.messages)), r)),
  });
  await session.submit('go', 'k', true);
  await session.close();
  return { calls, last };
}

const cut = () => fauxAssistantMessage('thinking that ran out', { stopReason: 'length' });

test('a reply cut off at the output cap continues the run instead of ending it', async () => {
  const { calls, last } = await run('once', [cut(), fauxAssistantMessage('done')]);
  assert.equal(calls, 2);
  assert.match(last, /hit the output limit and was cut off/);
});

test('cut-offs past the limit end the run', async () => {
  const { calls } = await run('stuck', [...Array.from({ length: CUT_OFF_LIMIT + 1 }, cut), fauxAssistantMessage('never asked')]);
  assert.equal(calls, CUT_OFF_LIMIT + 1);
});

test('a reply that acts resets the streak, so a later cut-off still continues', async () => {
  const acted = fauxAssistantMessage(fauxToolCall('missing_tool', {}), { stopReason: 'toolUse' });
  const { calls } = await run('reset', [...Array.from({ length: CUT_OFF_LIMIT }, cut), acted, cut(), fauxAssistantMessage('done')]);
  assert.equal(calls, CUT_OFF_LIMIT + 3);
});
