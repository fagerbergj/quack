import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { contentText, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineExtension, defineTool, InboxDoc } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { obj } from '@earendil-works/pi-schema';
import { Artifacts, artifactsExtension, rootOnlyExtension, rootOnlyTool, type ArtifactKind } from '@quack/sdk';
import { openSession } from '@quack/session';
import { subagentExtension } from '../src/index.ts';

const root = await mkdtemp(join(tmpdir(), 'quack-subagent-async-'));
after(() => rm(root, { recursive: true, force: true }));

let n = 0;

test('parent continues working while a subagent is still running, then receives the subagent result before finishing', async () => {
  const events: string[] = [];
  let releaseChild!: () => void;
  const childHold = new Promise<void>((r) => (releaseChild = r));

  const parentWork = defineTool({
    name: 'parent_work',
    description: 'parent own work',
    parameters: obj({}, { open: true }),
    async execute() {
      events.push('parent-worked');
      releaseChild();
      return { output: [{ type: 'text', text: 'edge cases checked' }] };
    },
  });

  let parentTurn = 0;
  const step = async (c: { messages: Array<{ role: string; content: unknown }> }) => {
    const all = JSON.stringify(c.messages);
    if (all.includes('slow-child') && !all.includes('review pr')) {
      events.push('child-started');
      await childHold;
      events.push('child-finished');
      return fauxAssistantMessage('independent perspective: LGTM');
    }
    parentTurn += 1;
    if (parentTurn === 1) {
      events.push('parent-spawned');
      return fauxAssistantMessage(fauxToolCall('subagent', { task: 'slow-child' }), { stopReason: 'toolUse' });
    }
    if (parentTurn === 2) {
      return fauxAssistantMessage(fauxToolCall('parent_work', {}), { stopReason: 'toolUse' });
    }
    if (!all.includes('independent perspective: LGTM')) {
      return fauxAssistantMessage('waiting for subagent');
    }
    events.push('parent-answered');
    return fauxAssistantMessage('combined: edge cases checked + independent perspective: LGTM');
  };

  const faux = fauxProvider({ models: [{ id: 'm' }] });
  faux.setResponses(Array.from({ length: 20 }, () => step as never));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();

  const session = await openSession({
    dir: join(root, `s${n++}`),
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      extensions: [subagentExtension(), defineExtension({ name: 'work', tools: [parentWork] })],
    },
  });
  const result = await session.submit('review pr', 'r1', true);
  await session.close();

  assert.equal(result.status, 'done');
  assert.equal((result as { answer: string }).answer, 'combined: edge cases checked + independent perspective: LGTM');
  assert.ok(events.indexOf('parent-worked') < events.indexOf('child-finished'), `expected parent to work before child finished; got ${events.join(' -> ')}`);
});

test('subagent child does not inherit artifacts seal tools or parent delivery instructions', async () => {
  const reviewKind: ArtifactKind = { kind: 'test.review', path: 'artifacts/review.md', tool: 'submit_review' };
  const childSystem: string[] = [];
  const childTools: string[][] = [];

  const step = async (c: { messages: Array<{ role: string; content: unknown; toolsAdded?: Array<{ name: string }> }> }) => {
    const all = JSON.stringify(c.messages);
    if (all.includes('inspect diff') && !all.includes('parent task')) {
      const sys = c.messages[0]!;
      childSystem.push(typeof sys.content === 'string' ? sys.content : JSON.stringify(sys.content));
      childTools.push((sys.toolsAdded ?? []).map((t) => t.name));
      return fauxAssistantMessage('child findings');
    }
    const last = c.messages.at(-1)!;
    if (last.role === 'user' && contentText(last.content as never) === 'parent task') {
      return fauxAssistantMessage(fauxToolCall('subagent', { task: 'inspect diff' }), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('parent done');
  };

  const faux = fauxProvider({ models: [{ id: 'm' }] });
  faux.setResponses(Array.from({ length: 12 }, () => step as never));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();

  const session = await openSession({
    dir: join(root, `s${n++}`),
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      instructions: 'You review one pull request and post one review. Write artifacts/review.md and call submit_review.',
      extensions: [CodingTools, artifactsExtension([reviewKind]), subagentExtension()],
    },
  });
  await session.submit('parent task', 'r1', true);
  const artifacts = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
  await session.close();

  assert.equal(childTools.length, 1);
  assert.ok(!childTools[0]!.includes('submit_review'), `child should not have submit_review; got ${childTools[0]!.join(', ')}`);
  assert.ok(!childTools[0]!.includes('subagent'), `child should not have subagent; got ${childTools[0]!.join(', ')}`);
  assert.ok(!childSystem[0]!.includes('Write artifacts/review.md and call submit_review'), `child should not inherit parent delivery prompt; got ${childSystem[0]}`);
  assert.equal(artifacts?.kinds['test.review']?.versions.length ?? 0, 0);
});

test('a subagent that finishes while the parent runs a tool delivers its result at the postTools boundary without a yield', async () => {
  const parentWork = defineTool({
    name: 'parent_work',
    description: 'waits until the fast child result is queued in the inbox, simulating parent tool work',
    parameters: obj({}, { open: true }),
    async execute(_args, api, ctx) {
      const hasResult = (v: { items?: ReadonlyArray<{ mode: string; entry?: { kind?: string } }> } | null | undefined) =>
        Boolean(v?.items?.some((i) => i.mode === 'write' && i.entry?.kind === 'subagent.result'));
      const watch = (await api.watchDoc(InboxDoc, api.conversationId, ctx))!;
      try {
        if (!hasResult(watch.value)) {
          await new Promise<void>((resolve) => { watch.start(async () => { if (hasResult(watch.value)) resolve(); }); });
        }
      } finally {
        await watch.stop();
      }
      return { output: [{ type: 'text', text: 'parent work done' }] };
    },
  });

  let parentTurn = 0;
  let sawResultOnTurn3 = false;
  const step = async (c: { messages: Array<{ role: string; content: unknown }> }) => {
    const all = JSON.stringify(c.messages);
    if (all.includes('fast-child') && !all.includes('start work')) return fauxAssistantMessage('fast findings');
    parentTurn += 1;
    if (parentTurn === 1) return fauxAssistantMessage(fauxToolCall('subagent', { task: 'fast-child' }), { stopReason: 'toolUse' });
    if (parentTurn === 2) return fauxAssistantMessage(fauxToolCall('parent_work', {}), { stopReason: 'toolUse' });
    sawResultOnTurn3 = all.includes('fast findings');
    return fauxAssistantMessage(sawResultOnTurn3 ? 'got fast findings immediately' : 'missed');
  };

  const faux = fauxProvider({ models: [{ id: 'm' }] });
  faux.setResponses(Array.from({ length: 12 }, () => step as never));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();

  const session = await openSession({
    dir: join(root, `s${n++}`),
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      extensions: [subagentExtension(), defineExtension({ name: 'work', tools: [parentWork] })],
    },
  });
  const result = await session.submit('start work', 'r1', true);
  await session.close();

  assert.equal(result.status, 'done');
  assert.equal(sawResultOnTurn3, true);
  assert.equal((result as { answer: string }).answer, 'got fast findings immediately');
  assert.equal(parentTurn, 3, 'parent received child result mid-run with no yield retry');
});

test('subagent strips root-only extensions and root-only tools while keeping read-only sibling tools', async () => {
  const childTools: string[][] = [];
  const noop = (name: string) => defineTool({ name, description: name, parameters: obj({}, { open: true }), async execute() { return { output: [{ type: 'text', text: name }] }; } });
  const deliveryExt = rootOnlyExtension(defineExtension({ name: 'delivery', tools: [noop('checkout_pr'), noop('deliver')] }));
  const mixedExt = defineExtension({ name: 'mixed', tools: [noop('read_guide'), rootOnlyTool(noop('ask_question'))] });

  const step = async (c: { messages: Array<{ role: string; content: unknown; toolsAdded?: Array<{ name: string }> }> }) => {
    const all = JSON.stringify(c.messages);
    if (all.includes('check tools') && !all.includes('parent check')) {
      childTools.push((c.messages[0]!.toolsAdded ?? []).map((t) => t.name));
      return fauxAssistantMessage('checked');
    }
    const last = c.messages.at(-1)!;
    if (last.role === 'user' && contentText(last.content as never) === 'parent check') {
      return fauxAssistantMessage(fauxToolCall('subagent', { task: 'check tools' }), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('done');
  };

  const faux = fauxProvider({ models: [{ id: 'm' }] });
  faux.setResponses(Array.from({ length: 12 }, () => step as never));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();

  const session = await openSession({
    dir: join(root, `s${n++}`),
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [deliveryExt, mixedExt, subagentExtension()] },
  });
  await session.submit('parent check', 'r1', true);
  await session.close();

  assert.equal(childTools.length, 1);
  assert.deepEqual(childTools[0], ['read_guide']);
});
