import assert from 'node:assert/strict';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { contentText, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { DEFAULT_RESTART_LIMIT, defineExtension, defineTool, GenerationTask, hook, InboxDoc, ROOT_CONVERSATION_ID, wrapTool } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { obj } from '@earendil-works/pi-schema';
import { Artifacts, artifactsExtension, hasPendingWork, rootOnlyExtension, rootOnlyTool, type ArtifactKind } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { openSession } from '@quack/session';
import { subagentExtension } from '../src/index.ts';
import { childConversations, makeFauxModels } from './helpers.ts';

const dirs = tempDirs();
const root = dirs.make('quack-subagent-async-');
after(() => dirs.cleanup());

let n = 0;
const nextDir = () => join(root, `s${n++}`);

const openWithStep = (step: unknown, extensions: unknown[], opts: { dir?: string; count?: number; instructions?: string } = {}) => {
  const { models, model } = makeFauxModels(step, { count: opts.count });
  return openSession({ dir: opts.dir ?? nextDir(), models, agent: { model, ...(opts.instructions && { instructions: opts.instructions }), extensions: extensions as never } });
};

test('parent continues working while a subagent is still running, then receives the subagent result before finishing', async () => {
  const events: string[] = [];
  let releaseChild!: () => void;
  const childHold = new Promise<void>((r) => (releaseChild = r));

  const parentWork = defineTool({
    name: 'parent_work', description: 'parent own work', parameters: obj({}, { open: true }),
    async execute() { events.push('parent-worked'); releaseChild(); return { output: [{ type: 'text', text: 'edge cases checked' }] }; },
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
    if (parentTurn === 1) { events.push('parent-spawned'); return fauxAssistantMessage(fauxToolCall('subagent', { task: 'slow-child' }), { stopReason: 'toolUse' }); }
    if (parentTurn === 2) return fauxAssistantMessage(fauxToolCall('parent_work', {}), { stopReason: 'toolUse' });
    if (!all.includes('independent perspective: LGTM')) return fauxAssistantMessage('waiting for subagent');
    events.push('parent-answered');
    return fauxAssistantMessage('combined: edge cases checked + independent perspective: LGTM');
  };

  const session = await openWithStep(step, [subagentExtension(), defineExtension({ name: 'work', tools: [parentWork] })]);
  const result = await session.submit('review pr', 'r1', true);
  await session.close();

  assert.deepEqual([result.status, (result as { answer: string }).answer], ['done', 'combined: edge cases checked + independent perspective: LGTM']);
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

  const session = await openWithStep(step, [CodingTools, artifactsExtension([reviewKind]), subagentExtension()], {
    count: 12,
    instructions: 'You review one pull request and post one review. Write artifacts/review.md and call submit_review.',
  });
  await session.submit('parent task', 'r1', true);
  const artifacts = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
  await session.close();

  assert.equal(childTools.length, 1);
  assert.ok(!childTools[0]!.includes('submit_review') && !childTools[0]!.includes('subagent'));
  assert.ok(!childSystem[0]!.includes('Write artifacts/review.md and call submit_review'));
  assert.equal(artifacts?.kinds['test.review']?.versions.length ?? 0, 0);
});

test('a subagent that finishes while the parent runs a tool delivers its result at the postTools boundary without a yield', async () => {
  const parentWork = defineTool({
    name: 'parent_work', description: 'waits until child result is queued', parameters: obj({}, { open: true }),
    async execute(_args, api, ctx) {
      const hasResult = (v: { items?: ReadonlyArray<{ mode: string; entry?: { kind?: string } }> } | null | undefined) =>
        Boolean(v?.items?.some((i) => i.mode === 'write' && i.entry?.kind === 'subagent.result'));
      const watch = (await api.watchDoc(InboxDoc, api.conversationId, ctx))!;
      try {
        if (!hasResult(watch.value)) await new Promise<void>((resolve) => { watch.start(async () => { if (hasResult(watch.value)) resolve(); }); });
      } finally { await watch.stop(); }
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

  const session = await openWithStep(step, [subagentExtension(), defineExtension({ name: 'work', tools: [parentWork] })], { count: 12 });
  const result = await session.submit('start work', 'r1', true);
  await session.close();

  assert.deepEqual([result.status, sawResultOnTurn3, (result as { answer: string }).answer, parentTurn], ['done', true, 'got fast findings immediately', 3]);
});

test('subagent strips root-only extensions and root-only tools (even wrapped or deferred) while keeping read-only sibling tools', async () => {
  const childTools: string[][] = [];
  const childDeferred: string[][] = [];
  const noop = (name: string, deferred?: boolean) => defineTool({ name, description: name, ...(deferred && { deferred }), parameters: obj({}, { open: true }), async execute() { return { output: [{ type: 'text', text: name }] }; } });
  const deliveryExt = rootOnlyExtension(defineExtension({ name: 'delivery', tools: [noop('checkout_pr'), noop('deliver')] }));
  const wrappedTarget = rootOnlyTool(noop('ask_question'));
  const mixedExt = defineExtension({ name: 'mixed', tools: [noop('read_guide'), wrappedTarget, rootOnlyTool(noop('secret_deferred', true))], wraps: [wrapTool(wrappedTarget, (t) => ({ ...t }))] });

  const step = async (c: { messages: Array<{ role: string; content: unknown; toolsAdded?: Array<{ name: string }> }> }) => {
    const all = JSON.stringify(c.messages);
    if (all.includes('check tools') && !all.includes('parent check')) {
      childTools.push((c.messages[0]!.toolsAdded ?? []).map((t) => t.name));
      return fauxAssistantMessage('checked');
    }
    const last = c.messages.at(-1)!;
    if (last.role === 'user' && contentText(last.content as never) === 'parent check') return fauxAssistantMessage(fauxToolCall('subagent', { task: 'check tools' }), { stopReason: 'toolUse' });
    return fauxAssistantMessage('done');
  };

  const session = await openWithStep(step, [deliveryExt, mixedExt, subagentExtension()], { count: 12 });
  await session.submit('parent check', 'r1', true);
  for (const conv of await childConversations(session)) {
    const handle = await session.harness.conversation(conv.id, BACKGROUND_CONTEXT);
    childDeferred.push((await handle!.agent(BACKGROUND_CONTEXT)).deferred.map((t) => t.name));
  }
  await session.close();

  assert.deepEqual([childTools, childDeferred], [[['read_guide']], [[]]]);
});

test('two subagent.run tasks that fault on restartLimit both reconcile cleanly without ReadAfterWrite or wedging Calls', async () => {
  let hits = 0;
  let bothHit!: () => void;
  let waitBoth = new Promise<void>((r) => (bothHit = r));

  const slowTool = defineTool({
    name: 'slow_work', description: 'blocks until aborted', parameters: obj({}, { open: true }), replay: 'safe',
    async execute(_args, _api, ctx) {
      if (++hits >= 2) bothHit();
      await new Promise<void>((_, reject) => {
        if (ctx.abortSignal?.aborted) reject(ctx.abortSignal.reason);
        else ctx.abortSignal?.addEventListener('abort', () => reject(ctx.abortSignal!.reason), { once: true });
      });
      return { output: [{ type: 'text', text: 'done' }] };
    },
  });

  const step = async (c: { messages: Array<{ role: string; content: unknown }> }) => {
    const all = JSON.stringify(c.messages);
    if (all.includes('will-fault-') && !all.includes('start parent')) return fauxAssistantMessage(fauxToolCall('slow_work', {}), { stopReason: 'toolUse' });
    if (all.includes('ended unexpectedly')) return fauxAssistantMessage('recovered after fault');
    if (all.includes('second run')) return fauxAssistantMessage('second ok');
    if (all.includes('Started subagent')) return fauxAssistantMessage('parent waiting');
    return fauxAssistantMessage([fauxToolCall('subagent', { task: 'will-fault-1' }), fauxToolCall('subagent', { task: 'will-fault-2' })], { stopReason: 'toolUse' });
  };

  let curDir = nextDir();
  const open = (dir: string) => openWithStep(step, [defineExtension({ name: 'slow', tools: [slowTool] }), subagentExtension()], { dir, count: 30 });

  let session = await open(curDir);
  void session.submit('start parent', 'r1');
  await waitBoth;
  for (let i = 0; i < DEFAULT_RESTART_LIMIT; i++) {
    const dest = nextDir();
    await cp(curDir, dest, { recursive: true });
    await session.close();
    curDir = dest;
    hits = 0;
    waitBoth = new Promise<void>((r) => (bothHit = r));
    session = await open(curDir);
    if (i < DEFAULT_RESTART_LIMIT - 1) await waitBoth;
  }
  await session.harness.waitForIdle(BACKGROUND_CONTEXT);
  const runners = (await session.root.commit(async (tx) => (await tx.scanTasks({ conversationId: session.root.id }, 30)).items, BACKGROUND_CONTEXT)).filter((t) => t.kind === 'subagent.run');
  assert.equal(runners.length, 2);
  assert.ok(runners.every((r) => r.state.status === 'terminal' && r.state.outcome.status === 'faulted'));
  const follow = await session.submit('second run', 'r2', true);
  assert.deepEqual([follow.status, (follow as { answer: string }).answer], ['done', 'recovered after fault']);
  assert.equal((await session.submit('second run', 'r3', true)).status, 'done');
  await session.close();
});

test('after a restart with a child still in flight, the parent waits for the child and lets an earlier onYield hook run after', async () => {
  let childHit!: () => void;
  let waitChild = new Promise<void>((r) => (childHit = r));
  let releaseChild!: () => void;
  let childHold = new Promise<void>((r) => (releaseChild = r));
  let allowFinish = false;
  let earlierHookRan = false;

  const step = async (c: { messages: Array<{ role: string; content: unknown }> }, opts?: { signal?: AbortSignal }) => {
    const all = JSON.stringify(c.messages);
    if (all.includes('live-child') && !all.includes('start parent')) {
      childHit();
      await Promise.race([
        childHold,
        new Promise<void>((_, reject) => {
          if (opts?.signal?.aborted) reject(opts.signal.reason);
          else opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true });
        }),
      ]);
      return fauxAssistantMessage('child answer after restart');
    }
    if (all.includes('hook-requested')) return fauxAssistantMessage('final after earlier hook');
    if (all.includes('child answer after restart')) { allowFinish = true; return fauxAssistantMessage('parent incorporates child'); }
    if (all.includes('Started subagent')) return fauxAssistantMessage('parent yields early');
    return fauxAssistantMessage(fauxToolCall('subagent', { task: 'live-child' }), { stopReason: 'toolUse' });
  };

  const earlierExt = () => defineExtension({
    name: 'earlier-gate',
    hooks: [hook(GenerationTask, {
      async onYield(_answer, api, ctx) {
        if (api.conversationId !== ROOT_CONVERSATION_ID || (await hasPendingWork(api, ctx)) || earlierHookRan) return undefined;
        earlierHookRan = true;
        return { kind: 'continue', continue: 'hook-requested' };
      },
    })],
  });

  const dir = nextDir();
  const open = () => openWithStep(step, [earlierExt(), subagentExtension()], { dir });

  let session = await open();
  void session.submit('start parent', 'r1');
  await waitChild;
  await session.close();

  waitChild = new Promise<void>((r) => (childHit = r));
  childHold = new Promise<void>((r) => (releaseChild = r));
  session = await open();
  await waitChild;
  releaseChild();
  await session.harness.waitForIdle(BACKGROUND_CONTEXT);
  const msgs = await session.messages(20);
  assert.deepEqual([allowFinish, earlierHookRan], [true, true]);
  assert.ok(msgs.some((m) => m.role === 'assistant' && m.text === 'final after earlier hook'));
  await session.close();
});

test('sealing an artifact while a background subagent is still running is refused until the subagent finishes', async () => {
  const reviewKind: ArtifactKind = { kind: 'test.review', path: 'artifacts/review.md', tool: 'submit_review' };
  let releaseChild!: () => void;
  const childHold = new Promise<void>((r) => (releaseChild = r));
  let childStarted!: () => void;
  const waitChild = new Promise<void>((r) => (childStarted = r));
  let refusalSeen = '';
  let parentTurn = 0;

  const step = async (c: { messages: Array<{ role: string; content: unknown }> }) => {
    const all = JSON.stringify(c.messages);
    if (all.includes('check-diff-child') && !all.includes('review pr')) {
      childStarted();
      await childHold;
      return fauxAssistantMessage('blocking defect at index.ts:171');
    }
    parentTurn += 1;
    if (parentTurn === 1) return fauxAssistantMessage(fauxToolCall('subagent', { task: 'check-diff-child' }), { stopReason: 'toolUse' });
    if (parentTurn === 2) { await waitChild; return fauxAssistantMessage(fauxToolCall('write', { path: 'artifacts/review.md', content: 'initial approve' }), { stopReason: 'toolUse' }); }
    if (parentTurn === 3) return fauxAssistantMessage(fauxToolCall('submit_review', {}), { stopReason: 'toolUse' });
    if (parentTurn === 4) { refusalSeen = JSON.stringify(c.messages.at(-1)); releaseChild(); return fauxAssistantMessage('waiting for subagent before submitting'); }
    if (parentTurn === 5) return fauxAssistantMessage(fauxToolCall('write', { path: 'artifacts/review.md', content: 'request_changes: index.ts:171' }), { stopReason: 'toolUse' });
    if (parentTurn === 6) return fauxAssistantMessage(fauxToolCall('submit_review', {}), { stopReason: 'toolUse' });
    return fauxAssistantMessage('submitted final review');
  };

  const session = await openWithStep(step, [CodingTools, artifactsExtension([reviewKind]), subagentExtension()], { count: 16 });
  const result = await session.submit('review pr', 'r1', true);
  const artifacts = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
  await session.close();

  assert.equal(result.status, 'done');
  assert.match(refusalSeen, /background work|subagent/i, 'early submit_review should be refused while subagent runs');
  const versions = artifacts?.kinds['test.review']?.versions ?? [];
  assert.deepEqual([versions.length, versions[0]?.content], [1, 'request_changes: index.ts:171']);
});
