import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { AgentDoc, defineExtension, defineTool } from '@earendil-works/pi-durable';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import { obj } from '@earendil-works/pi-schema';
import { ActiveSkills, parseSkillMarkdown, skillsExtension } from '@quack/sdk';
import { createJsonClient, tempDirs } from '@quack/sdk/testing';
import { fauxSession, serveSession } from './helpers.ts';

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

test('first-class skills on POST /invocations inject skill bodies and deferred tools on turn 1, preserve modelTools, survive reopen, and reject invalid names', async () => {
  let weatherCalls = 0;
  let calendarCalls = 0;
  const makeDeferredExt = () => defineExtension({
    name: 'deferred-demo',
    tools: [
      defineTool({ name: 'secret_weather', description: 'Fetch current local weather forecast.', parameters: obj({}, { open: true }), deferred: true, replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: (weatherCalls++, 'Sunny 72F') }] }) }),
      defineTool({ name: 'calendar_ping', description: 'Check upcoming calendar meetings.', parameters: obj({}, { open: true }), deferred: true, replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: (calendarCalls++, 'Standup at 10:00') }] }) }),
      defineTool({ name: 'removed_tool', description: 'A tool explicitly removed from modelTools.', parameters: obj({}, { open: true }), replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: 'noop' }] }) }),
    ],
  });
  const weatherSkill = parseSkillMarkdown(`---\nname: weather\ndescription: Check the weather.\ntools: [secret_weather]\n---\nAlways call secret_weather first.`, 'weather/SKILL.md');
  const calendarSkill = parseSkillMarkdown(`---\nname: calendar\ndescription: Check the calendar.\ntools: [calendar_ping]\n---\nAlways call calendar_ping first.`, 'calendar/SKILL.md');
  const excludedSkill = parseSkillMarkdown(`---\nname: secret-ops\ndescription: Restricted.\n---\nSecret body.`, 'secret-ops/SKILL.md');

  type SeenCtx = { systemPrompt: string; toolNames: string[] };
  const seen: SeenCtx[] = [];
  const capture = (reply: ReturnType<typeof fauxAssistantMessage>) => (c: { messages: Parameters<typeof getCurrentTools>[0] }) => {
    const sections = c.messages.filter((m) => m.role === 'system').map((m) => JSON.stringify((m as { sections?: Record<string, string | null> }).sections ?? {})).join('\n');
    const toolNames = getCurrentTools(c.messages).map((t) => t.name);
    seen.push({ systemPrompt: sections, toolNames });
    return reply;
  };

  const dir = dirs.make('quack-first-class-skills-');
  const makeExtensions = () => [makeDeferredExt(), createToolSearchExtension(), skillsExtension([weatherSkill, calendarSkill, excludedSkill], { exclude: ['secret-ops'] })];
  const { session } = await fauxSession({
    dir,
    model: { id: 'faux-first-class-skills' },
    instructions: 'Base instructions v1.',
    responses: [
      capture(fauxAssistantMessage(fauxToolCall('secret_weather', {}), { stopReason: 'toolUse' })),
      capture(fauxAssistantMessage('It is Sunny 72F.')),
      capture(fauxAssistantMessage(fauxToolCall('calendar_ping', {}), { stopReason: 'toolUse' })),
      capture(fauxAssistantMessage('Standup at 10:00.')),
    ] as never,
    extensions: makeExtensions(),
  });
  const srv = await serveSession(session);
  const client = createJsonClient(srv.base);
  try {
    // Seed an existing modelTools removal to prove skill activation never clobbers prior modelTools state.
    await session.root.commit(async (tx) => {
      const state = await tx.doc(AgentDoc, session.root.id);
      state.modelTools = { remove: ['removed_tool'] };
    }, BACKGROUND_CONTEXT);

    // Malformed, unknown, and excluded skill requests fail with 400 and leave title/meta untouched.
    for (const bad of [
      { input: 'hi', skills: 'weather' },
      { input: 'hi', skills: [''] },
      { input: 'hi', skills: [123] },
      { input: 'hi', skills: ['nonexistent'], title: 'Should Not Stick', meta: { id: 'bad-meta' } },
      { input: 'hi', skills: ['secret-ops'], title: 'Should Not Stick' },
    ]) {
      const res = await client.post('/invocations', bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    assert.deepEqual(await session.meta(), []);

    // Turn 1: activate `weather` structurally via `skills` — body injected, `secret_weather` offered immediately without `load_skill`, `weather` removed from index.
    const r1 = await client.post<{ status: string; answer?: string }>('/invocations', {
      input: 'What is the weather?',
      skills: ['weather'],
      wait: true,
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.status, 'done');
    assert.equal(weatherCalls, 1);
    assert.match(seen[0]!.systemPrompt, /Always call secret_weather first/);
    assert.match(seen[0]!.systemPrompt, /calendar: Check the calendar/);
    assert.doesNotMatch(seen[0]!.systemPrompt, /- weather: Check the weather/);
    assert.ok(seen[0]!.toolNames.includes('secret_weather'), `expected secret_weather on turn 1, got ${JSON.stringify(seen[0]!.toolNames)}`);
    assert.ok(!seen[0]!.toolNames.includes('removed_tool'), 'existing modelTools.remove must be preserved');

    // Turn 2: activate `calendar` (plus duplicate `weather` for idempotency) — preserves `secret_weather` AND `removed_tool` removal, adds `calendar_ping`.
    const r2 = await client.post<{ status: string }>('/invocations', {
      input: 'Any meetings?',
      skills: ['weather', 'calendar'],
      wait: true,
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.status, 'done');
    assert.equal(calendarCalls, 1);
    assert.ok(seen[2]!.toolNames.includes('secret_weather'), 'previously activated tool must stay offered');
    assert.ok(seen[2]!.toolNames.includes('calendar_ping'), 'newly activated tool must be offered immediately');
    assert.ok(!seen[2]!.toolNames.includes('removed_tool'), 'existing modelTools.remove must still be preserved');
    const activeDoc = await session.harness.snapshot(ActiveSkills, session.root.id, BACKGROUND_CONTEXT);
    assert.deepEqual(activeDoc?.names, ['weather', 'calendar']);
  } finally {
    await srv.stop();
    await session.close();
  }

  // Reopen the same session directory (with updated instructions so syncRootAgent runs root.configure) and confirm skills + tools survive.
  const reopenedSeen: SeenCtx[] = [];
  const { session: reopened } = await fauxSession({
    dir,
    model: { id: 'faux-first-class-skills' },
    instructions: 'Base instructions v2.',
    responses: [
      (c: { messages: Parameters<typeof getCurrentTools>[0] }) => {
        reopenedSeen.push({
          systemPrompt: c.messages.filter((m) => m.role === 'system').map((m) => JSON.stringify((m as { sections?: Record<string, string | null> }).sections ?? {})).join('\n'),
          toolNames: getCurrentTools(c.messages).map((t) => t.name),
        });
        return fauxAssistantMessage('Still ready.');
      },
    ] as never,
    extensions: makeExtensions(),
  });
  try {
    const r3 = await reopened.submit('Follow up without skills param', 'r-reopen', true);
    assert.equal(r3.status, 'done');
    assert.match(reopenedSeen[0]!.systemPrompt, /Always call secret_weather first/);
    assert.match(reopenedSeen[0]!.systemPrompt, /Always call calendar_ping first/);
    assert.ok(reopenedSeen[0]!.toolNames.includes('secret_weather'));
    assert.ok(reopenedSeen[0]!.toolNames.includes('calendar_ping'));
    assert.ok(!reopenedSeen[0]!.toolNames.includes('removed_tool'));
  } finally {
    await reopened.close();
  }
});
