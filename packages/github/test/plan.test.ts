import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { Approvals, Artifacts, latestSealed, resolveApproval, sealedVersions } from '@quack/sdk';
import { currentEvents, openSession } from '@quack/session';
import { githubSessionExtensions, parsePlan, PLAN_APPROVED_KIND, PLAN_CHANGES_KIND, PLAN_KIND, PLAN_PATH, summarizePlan, validatePlan } from '../src/index.ts';

const VALID_PLAN = `# Add dark mode toggle

## Goal
Let users switch between light and dark themes from Settings.

## Approach
Persist the theme preference in localStorage and apply \`data-theme\` on \`<html>\`.

\`\`\`md
# Not a title inside code fence
## Not a section inside code fence
\`\`\`

## Files & Changes
- \`packages/web/src/Settings.tsx\`: add theme segmented control.

## Verification
- \`npm -w @quack/web test -- --run src/Settings.test.tsx\`
`;

const REVISED_PLAN = VALID_PLAN.replace('localStorage', 'localStorage with system prefers-color-scheme fallback');

test('parsePlan extracts title and sections while ignoring headings inside fenced code blocks', () => {
  const parsed = parsePlan(VALID_PLAN);
  assert.equal(parsed.title, 'Add dark mode toggle');
  assert.deepEqual(parsed.sections.map((s) => s.heading), ['Goal', 'Approach', 'Files & Changes', 'Verification']);
  assert.match(parsed.sections[1]!.body, /Not a section inside code fence/);
  assert.equal(summarizePlan(VALID_PLAN), 'Add dark mode toggle');
});

test('validatePlan enforces title, all required non-empty sections, and size cap', () => {
  assert.deepEqual(validatePlan(VALID_PLAN), []);
  assert.deepEqual(validatePlan('   '), ['implementation plan is empty']);

  const missing = validatePlan('## Goal\n\n## Approach\nUse X\n');
  assert.ok(missing.some((p) => p.includes('# <Title>')));
  assert.ok(missing.some((p) => p.includes('"## Goal" section is empty')));
  assert.ok(missing.some((p) => p.includes('missing required "## Files & Changes"')));
  assert.ok(missing.some((p) => p.includes('missing required "## Verification"')));

  const huge = `${VALID_PLAN}\n${'x'.repeat(101 * 1024)}`;
  assert.ok(validatePlan(huge).some((p) => p.includes('100 KB')));
});

async function waitForProposal(session: Awaited<ReturnType<typeof openSession>>, version: number): Promise<string> {
  const watch = (await session.harness.watchDoc(Approvals, session.root.id, ctx))!;
  const pick = () => Object.entries(watch.value?.items ?? {}).find(([, a]) => a.tool === 'propose_plan' && !a.verdict && !a.withdrawn && (a.args as { version?: number }).version === version)?.[0];
  try {
    return await new Promise<string>((resolve) => {
      const hit = pick();
      if (hit) return resolve(hit);
      watch.start(() => { const id = pick(); if (id) resolve(id); return Promise.resolve(); });
    });
  } finally {
    await watch.stop();
  }
}

test('implementation.plan approval gate: write -> submit_plan -> request changes -> revise -> approve emits artifact.approved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-plan-'));
  try {
    const faux = fauxProvider({ models: [{ id: 'faux-plan' }] });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('write', { path: PLAN_PATH, content: VALID_PLAN }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('submit_plan', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('write', { path: PLAN_PATH, content: REVISED_PLAN }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('submit_plan', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage('Plan v2 approved.'),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const m = faux.getModel();
    const session = await openSession({
      dir,
      models,
      agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...githubSessionExtensions({ role: 'implementer', serviceUrl: 'http://127.0.0.1:1', serviceToken: 't' })] },
    });
    try {
      await session.root.commit(async (tx) => { await tx.doc(Approvals, session.root.id); }, ctx);
      const done = session.submit('Write an implementation plan for dark mode', 'req-1', true);

      const p1 = await waitForProposal(session, 1);
      await resolveApproval(session.root, p1, { decision: 'reject', reason: 'Add system preference fallback.', by: { kind: 'person', name: 'jason' } }, ctx);

      const p2 = await waitForProposal(session, 2);
      await resolveApproval(session.root, p2, { decision: 'approve', reason: 'LGTM', by: { kind: 'person', name: 'jason' } }, ctx);

      const out = await done;
      assert.equal(out.status, 'done');

      const docs = await session.harness.snapshot(Artifacts, session.root.id, ctx);
      const approvals = await session.harness.snapshot(Approvals, session.root.id, ctx);
      assert.equal(sealedVersions(docs, PLAN_KIND).length, 2);
      assert.equal(latestSealed(docs, PLAN_CHANGES_KIND)?.outcome, 'v1');
      assert.equal(latestSealed(docs, PLAN_APPROVED_KIND)?.outcome, 'v2');

      const events = currentEvents(String(session.root.id), { agent: 'quack.implementer', version: 21, createdAt: 1 }, {
        approvals, artifacts: docs, runs: [], spend: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, at: 0 }, spentMicros: 0n,
      });
      assert.ok(events.some((e) => e.type === 'artifact.changes_requested' && e.data.kind === PLAN_KIND && e.data.version === 1));
      assert.ok(events.some((e) => e.type === 'artifact.approved' && e.data.kind === PLAN_KIND && e.data.version === 2));
    } finally {
      await session.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
