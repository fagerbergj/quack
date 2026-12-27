import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { num, obj } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { tempDirs } from '@quack/sdk/testing';
import { fauxSession } from './helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

test('a call to a tool the agent lacks gets a result naming the tools it has', async () => {
  const mine = defineTool({ name: 'checkout_task', description: 'x', parameters: obj({ id: num() }, { open: true }), execute: async () => ({ output: [{ type: 'text', text: 'ok' }] }) });
  let seen = '';
  const { session } = await fauxSession({
    dir: dirs.make('quack-unknown-'),
    responses: [fauxAssistantMessage(fauxToolCall('checkout_pr', { id: 1 }), { stopReason: 'toolUse' }), (c) => ((seen = JSON.stringify(c.messages)), fauxAssistantMessage('done'))],
    extensions: [defineExtension({ name: 'mine', tools: [mine] })],
  });
  await session.submit('go', 'k', true);
  assert.match(seen, /Tool checkout_pr is not available\. Your tools: [^"]*checkout_task/);
  await session.close();
});
