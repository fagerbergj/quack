import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import { obj } from '@earendil-works/pi-schema';
import { parseSkillMarkdown, skillsExtension } from '@quack/sdk';
import { openSession } from '../src/index.ts';

test('load_skill and tool_search lazily activate deferred tools inside a live session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-tool-search-'));
  try {
    let weatherCalls = 0;
    let calendarCalls = 0;
    const deferredExt = defineExtension({
      name: 'deferred-demo',
      tools: [
        defineTool({
          name: 'secret_weather',
          description: 'Fetch current local weather forecast.',
          parameters: obj({}, { open: true }),
          deferred: true,
          replay: 'safe',
          async execute() {
            weatherCalls++;
            return { output: [{ type: 'text', text: 'Sunny 72F' }] };
          },
        }),
        defineTool({
          name: 'calendar_ping',
          description: 'Check upcoming calendar meetings.',
          parameters: obj({}, { open: true }),
          deferred: true,
          replay: 'safe',
          async execute() {
            calendarCalls++;
            return { output: [{ type: 'text', text: 'Standup at 10:00' }] };
          },
        }),
      ],
    });

    const weatherSkill = parseSkillMarkdown(
      `---\nname: weather\ndescription: Check the weather.\ntools: [secret_weather]\n---\nAlways call secret_weather first.`,
      'weather/SKILL.md',
    );

    const faux = fauxProvider({ models: [{ id: 'faux-skills' }] });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('load_skill', { name: 'weather' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('secret_weather', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('tool_search', { query: 'calendar meetings' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('calendar_ping', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Sunny 72F and Standup at 10:00.'),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const m = faux.getModel();

    const sess = await openSession({
      dir,
      models,
      agent: {
        model: { provider: m.provider, modelId: m.id },
        extensions: [deferredExt, createToolSearchExtension(), skillsExtension([weatherSkill])],
      },
    });
    try {
      const res = await sess.submit('Weather and calendar?', 'r-1', true);
      assert.equal(res.status, 'done');
      assert.equal(weatherCalls, 1);
      assert.equal(calendarCalls, 1);
    } finally {
      await sess.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
