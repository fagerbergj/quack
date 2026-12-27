import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { Approvals, Artifacts, latestSealed, sealedVersions } from '@quack/sdk';
import { currentEvents, openSession } from '@quack/session';
import { githubSessionExtensions, parsePlan, PLAN_APPROVED_KIND, PLAN_CHANGES_KIND, PLAN_KIND, PLAN_PATH, summarizePlan, validatePlan } from '../src/index.ts';
import { answerApproval, call, cleanup, tmp } from './fixtures.ts';

after(cleanup);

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
  for (const snippet of ['# <Title>', '"## Goal" section is empty', 'missing required "## Files & Changes"', 'missing required "## Verification"']) {
    assert.ok(missing.some((p) => p.includes(snippet)), snippet);
  }
  assert.ok(validatePlan(`${VALID_PLAN}\n${'x'.repeat(101 * 1024)}`).some((p) => p.includes('100 KB')));
});

test('implementation.plan approval gate: write -> submit_plan -> request changes -> revise -> approve emits artifact.approved', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-plan' }] });
  faux.setResponses([
    call('write', { path: PLAN_PATH, content: VALID_PLAN }),
    call('submit_plan'),
    call('write', { path: PLAN_PATH, content: REVISED_PLAN }),
    call('submit_plan'),
    fauxAssistantMessage('Plan v2 approved.'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...githubSessionExtensions({ serviceUrl: 'http://127.0.0.1:1', serviceToken: 't' })] },
  });
  try {
    const done = session.submit('Write an implementation plan for dark mode', 'req-1', true);
    const byVersion = (v: number) => (a: { tool: string; args: unknown }) => a.tool === 'propose_plan' && (a.args as { version?: number }).version === v;
    await answerApproval(session, 'reject', { match: byVersion(1), reason: 'Add system preference fallback.', by: 'jason' });
    await answerApproval(session, 'approve', { match: byVersion(2), reason: 'LGTM', by: 'jason' });

    assert.equal((await done).status, 'done');
    const docs = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    const approvals = await session.harness.snapshot(Approvals, session.root.id, ctx);
    assert.deepEqual([sealedVersions(docs, PLAN_KIND).length, latestSealed(docs, PLAN_CHANGES_KIND)?.outcome, latestSealed(docs, PLAN_APPROVED_KIND)?.outcome], [2, 'v1', 'v2']);

    const events = currentEvents(String(session.root.id), { agent: 'quack.implementer', version: 21, createdAt: 1 }, {
      approvals, artifacts: docs, runs: [], spend: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, at: 0 }, spentMicros: 0n,
    });
    assert.ok(events.some((e) => e.type === 'artifact.changes_requested' && e.data.kind === PLAN_KIND && e.data.version === 1));
    assert.ok(events.some((e) => e.type === 'artifact.approved' && e.data.kind === PLAN_KIND && e.data.version === 2));
  } finally {
    await session.close();
  }
});
