import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import { obj } from '@earendil-works/pi-schema';
import { parseSkillMarkdown, skillsExtension } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { fauxSession } from './helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

test('load_skill and tool_search lazily activate deferred tools inside a live session', async () => {
  let weatherCalls = 0;
  let calendarCalls = 0;
  const deferredExt = defineExtension({
    name: 'deferred-demo',
    tools: [
      defineTool({ name: 'secret_weather', description: 'Fetch current local weather forecast.', parameters: obj({}, { open: true }), deferred: true, replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: (weatherCalls++, 'Sunny 72F') }] }) }),
      defineTool({ name: 'calendar_ping', description: 'Check upcoming calendar meetings.', parameters: obj({}, { open: true }), deferred: true, replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: (calendarCalls++, 'Standup at 10:00') }] }) }),
    ],
  });
  const weatherSkill = parseSkillMarkdown(`---\nname: weather\ndescription: Check the weather.\ntools: [secret_weather]\n---\nAlways call secret_weather first.`, 'weather/SKILL.md');
  const { session } = await fauxSession({
    dir: dirs.make('quack-tool-search-'),
    model: { id: 'faux-skills' },
    responses: [
      fauxAssistantMessage(fauxToolCall('load_skill', { name: 'weather' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('secret_weather', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('tool_search', { query: 'calendar meetings' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('calendar_ping', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Sunny 72F and Standup at 10:00.'),
    ],
    extensions: [deferredExt, createToolSearchExtension(), skillsExtension([weatherSkill])],
  });
  try {
    assert.equal((await session.submit('Weather and calendar?', 'r-1', true)).status, 'done');
    assert.equal(weatherCalls, 1);
    assert.equal(calendarCalls, 1);
  } finally {
    await session.close();
  }
});
