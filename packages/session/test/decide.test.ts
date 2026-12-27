import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { decide, sessionModel } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { fauxSession } from './helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const pickFlex = defineTool({
  name: 'pick_flex', description: 'Choose the flex starter', parameters: obj({}, { open: true }), replay: 'safe',
  execute: async (_args, api, ctx) => {
    const d = await decide(api, { name: 'flex', question: 'Who starts at flex?', options: ['Pollard', 'Stevenson'] }, [sessionModel], ctx);
    return { output: [{ type: 'text', text: d ? `${d.choice} via ${d.resolver}` : 'undecided' }] };
  },
});

test('the default resolver answers on a tool-free fork that sees the whole conversation', async () => {
  let forkRequest: { messages: unknown[]; tools?: unknown[] } | undefined;
  let toolResult = '';
  const { session } = await fauxSession({
    dir: dirs.make('quack-decide-'),
    responses: [
      fauxAssistantMessage(fauxToolCall('pick_flex', {}), { stopReason: 'toolUse' }),
      (context) => ((forkRequest = context as never), fauxAssistantMessage('{"choice": "Pollard", "confidence": 0.7, "reason": "indoor game"}')),
      (context) => ((toolResult = JSON.stringify(context.messages.at(-1))), fauxAssistantMessage('Start Pollard.')),
    ],
    extensions: [defineExtension({ name: 'sleeper-test', tools: [pickFlex] })],
  });

  const done = await session.submit('Stevenson has wind, Pollard plays indoors. Set my flex.', 'flex-1', true);
  assert.equal(done.status === 'done' && done.answer, 'Start Pollard.');
  assert.match(toolResult, /Pollard via session/);

  const sent = JSON.stringify(forkRequest!.messages);
  assert.match(sent, /Pollard plays indoors/, 'the fork sees the original conversation');
  assert.match(sent, /Decision: Who starts at flex\?/);
  const roles = (forkRequest!.messages as Array<{ role: string }>).map((msg) => msg.role);
  assert.ok(!roles.includes('assistant') && !roles.includes('toolResult'), 'the fork ends before the in-flight tool round');
  assert.equal(forkRequest!.tools?.length ?? 0, 0, 'the fork offers no tools');
  await session.close();
});
