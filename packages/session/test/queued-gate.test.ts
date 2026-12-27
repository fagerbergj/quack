import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { defineExtension, defineTool, GenerationTask, hook } from '@earendil-works/pi-durable';
import { Approvals, gated, onWaiting, pendingApprovals, resolveApproval } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { fauxSession } from './helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

type Case = { yieldContinue?: boolean };

const tool = gated(defineTool({
  name: 'submit_contract', description: 'put a version up for approval', parameters: obj({}, { open: true }),
  execute: async () => ({ output: [{ type: 'text', text: 'approved' }] }),
}));

// Like the contracts awaitingApproval hook: asks the run to go on once, which a queued follow-up must win over.
const continueOnce = () => {
  let asked = false;
  return hook(GenerationTask, { onYield: async () => (asked ? undefined : ((asked = true), { kind: 'continue', continue: 'Call submit_contract before you finish.' })) });
};

function openFor(dir: string, c: Case, calls: string[][]) {
  const respond = (context: { messages: Array<{ role: string; content: unknown }> }) => {
    calls.push(context.messages.filter((m) => m.role !== 'assistant').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))));
    return calls.length === 1 ? fauxAssistantMessage(fauxToolCall('submit_contract', {}), { stopReason: 'toolUse' }) : fauxAssistantMessage(`answer ${calls.length}`);
  };
  return fauxSession({
    dir,
    responses: Array.from({ length: 8 }, () => respond) as never,
    extensions: [defineExtension({ name: 'gate', tools: [tool], hooks: c.yieldContinue ? [continueOnce()] : [] })],
  }).then((r) => r.session);
}

const parked = () => new Promise<void>((resolve) => { const off = onWaiting((n) => n > 0 && (off(), resolve())); });
const TEXT = 'also cover pagination';

const CASES: Array<[string, Case]> = [
  ['the model answers after the not-run result', {}],
  ['a yield hook asks the run to continue', { yieldContinue: true }],
];

for (const [label, c] of CASES) {
  test(`a person's follow-up queued behind a gated tool withdraws it and reaches the model exactly once, in the same run: ${label}`, async () => {
    const dir = dirs.make('quack-queued-gate-');
    const calls: string[][] = [];
    const session = await openFor(dir, c, calls);
    const waiting = parked();
    await session.submit('write the contract');
    await waiting;
    const [{ id }] = await pendingApprovals(session.root, ctx);
    const queued = await session.submit(TEXT, undefined, false, 'followUp', [], { kind: 'tailnet' });
    assert.deepEqual(await pendingApprovals(session.root, ctx), [], 'withdrawn in the commit that queued the follow-up');
    const settled = await (await session.harness.submission(queued.submissionId as never, ctx))!.wait(ctx);
    assert.equal(settled.status, 'done', `the follow-up was answered, not dropped: ${JSON.stringify(settled)}`);
    const took = calls.filter((texts) => texts.some((t) => t.includes(TEXT)));
    assert.ok(took.length > 0 && took.every((texts) => texts.filter((t) => t.includes(TEXT)).length === 1), `exactly once: ${JSON.stringify(calls)}`);
    assert.match(JSON.stringify(took[0]), /submit_contract was not run: the request was withdrawn: a person's message.*also cover pagination/, 'read in the turn after the not-run result');
    assert.equal((await session.harness.snapshot(Approvals, session.root.id, ctx))!.items[id]!.withdrawn?.reason, 'steered');
    assert.deepEqual(await session.queued(), []);
    await session.close();
  });
}

// A follow-up no principal sent (a service's, or one queued before this rule) never withdraws, even when a rerun's gate opens the row.
test('a service\'s follow-up queues behind a gated tool, and its row stays pending across a restart until the person decides', async () => {
  const dir = dirs.make('quack-queued-gate-');
  const calls: string[][] = [];
  let session = await openFor(dir, {}, calls);
  const waiting = parked();
  await session.submit('write the contract');
  await waiting;
  const queued = await session.submit(TEXT, undefined, false, 'followUp');
  assert.equal(queued.status, 'queued');
  await session.close();
  const again = parked();
  session = await openFor(dir, {}, calls);
  await again;
  const [{ id }] = await pendingApprovals(session.root, ctx);
  assert.ok(await resolveApproval(session.root, id, { decision: 'approve', by: { kind: 'tailnet' } }, ctx), 'still pending after the rerun reached its gate');
  assert.equal((await (await session.harness.submission(queued.submissionId as never, ctx))!.wait(ctx)).status, 'done');
  assert.ok(calls.every((texts) => !texts.some((t) => t.includes('not run'))), 'the call was never withdrawn');
  await session.close();
});
