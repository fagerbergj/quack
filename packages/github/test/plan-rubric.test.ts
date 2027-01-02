import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import type { Verdict } from '@quack/judge';
import { Artifacts, latestSealed, pendingApprovals } from '@quack/sdk';
import { extractPlanPaths, hasConcreteVerification, PLAN_KIND, PLAN_PATH, planInputs } from '../src/index.ts';
import { IssueDoc } from '../src/issue.ts';
import { answerApproval, call, cleanup, fakeClef, openGithubSession, sh } from './fixtures.ts';

after(cleanup);

const DEFECT_RE = /go beyond what the issue and Goal ask for/;
const ISSUE = { owner: 'acme', repo: 'widgets', number: 12, title: 'Add helper for value', body: 'Add a helper returning 42 and wire it into app.ts.', author: 'dev', state: 'open', labels: ['quack:implement'], baseRef: 'main' };
const isPlanV2 = (a: { tool: string; args: unknown }) => a.tool === 'propose_plan' && (a.args as { version?: number }).version === 2;

test('extractPlanPaths and hasConcreteVerification parse paths outside fences/URLs and detect commands or test files', () => {
  const md = [
    'Update `packages/github/src/plan.ts` and see https://example.com/a/b.ts.',
    '```ts', 'import "./ignored/in/fence.ts";', '```',
    '- `packages/github/test/plan.test.ts` (new): add coverage.',
    '- `Dockerfile` and `deploy/Makefile`: update build targets.',
  ].join('\n');
  assert.deepEqual(extractPlanPaths(md), ['packages/github/src/plan.ts', 'packages/github/test/plan.test.ts', 'Dockerfile', 'deploy/Makefile']);
  assert.equal(hasConcreteVerification('Run `npm test` after making changes.'), true);
  assert.equal(hasConcreteVerification('Add unit tests in `packages/github/test/plan.test.ts`.'), true);
  assert.equal(hasConcreteVerification('Run `./gradlew testDebugUnitTest` and `./gradlew lintDebug`.'), true);
  assert.equal(hasConcreteVerification('Run `detekt-cli --config detekt.yml` and `lintdec check`.'), true);
  assert.equal(hasConcreteVerification('```bash\n./gradlew connectedDebugAndroidTest\n```'), true);
  assert.equal(hasConcreteVerification('Add `app/src/androidTest/java/com/example/HomeLogSessionTest.kt`.'), true);
  assert.equal(hasConcreteVerification('Keep `Latest.kt` and `Contest.kt` compiling.'), false);
  assert.equal(hasConcreteVerification('Make sure everything works and passes.'), false);
});

test('planInputs treats new Android/Kotlin test files as non-wiring and accepts Gradle verification', async () => {
  const api = { conversationId: 'conv-android', snapshot: async () => undefined };
  const plan = [
    '# Home: expose Log Session',
    '',
    '## Goal',
    'Expose Log Session on Home.',
    '',
    '## Approach',
    'Add button to HomeScreen.',
    '',
    '## Files & Changes',
    '- `app/src/main/java/com/example/HomeScreen.kt`: add Log Session button.',
    '- `app/src/androidTest/java/com/example/HomeLogSessionTest.kt` (new): verify logging and overwrite dialog.',
    '',
    '## Verification',
    '```bash',
    './gradlew testDebugUnitTest',
    './gradlew connectedDebugAndroidTest',
    '```',
  ].join('\n');
  const inputs = await planInputs('repo')(api as never, { content: plan }, ctx);
  const facts = JSON.parse(inputs.facts!) as { unwiredNewFiles: string[]; hasConcreteVerification: boolean };
  assert.deepEqual(facts.unwiredNewFiles, []);
  assert.equal(facts.hasConcreteVerification, true);
});

test('planInputs renders Branch <branch> instead of Issue #0 for standalone branch work', async () => {
  const work = {
    kind: 'branch' as const,
    branch: 'quack/test-audit-2026-05-03',
    baseSha: 'deadbeef',
    issue: {
      owner: 'acme', repo: 'widgets', number: 0, title: 'chore(test): weekly audit',
      body: 'Clean tautological tests.', author: null, state: 'open', labels: [], baseRef: 'main',
    },
  };
  const api = {
    conversationId: 'conv-1',
    snapshot: async (doc: unknown) => (doc === IssueDoc ? { work } : undefined),
  };
  const plan = '# Clean tests\n\n## Goal\nRemove tautological tests.\n\n## Approach\nDelete mock assertions.\n\n## Files & Changes\n- `app.test.ts`: remove redundant test.\n\n## Verification\n- `node --test`\n';
  const inputs = await planInputs('repo')(api as never, { content: plan }, ctx);
  assert.match(inputs.issue!, /^Branch quack\/test-audit-2026-05-03: chore\(test\): weekly audit/);
  assert.doesNotMatch(inputs.issue!, /Issue #0/);
});

test('planRubric code gates reject ungrounded paths before Clef runs, then Clef passes revised plan to human approval', async () => {
  const clefCalls: string[] = [];
  const clefUrl = await fakeClef((q) => (DEFECT_RE.test(q) ? 0.04 : 0.96), { calls: clefCalls });

  const badPlan = '# Add helper\n\n## Goal\nReturn 42 from app.ts via a helper.\n\n## Approach\nUpdate src/nonexistent.ts to wire helper.\n\n## Files & Changes\n- `src/nonexistent.ts`: update existing file to call helper.\n\n## Verification\n- `node --test`\n';
  const goodPlan = '# Add helper for value\n\n## Goal\nReturn 42 from `app.ts` using a dedicated helper module.\n\n## Approach\nCreate `src/helper.ts` exporting `value()` and import `helper` inside `app.ts` so the existing entry point returns 42.\n\n## Files & Changes\n- `src/helper.ts` (new): export `value()` returning 42.\n- `src/app.ts`: import `helper` from `src/helper.ts` and export `a = value()`.\n\n## Verification\n- `node --test test/app.test.ts`\n';

  const { session, seen } = await openGithubSession({
    issue: ISSUE,
    clefUrl,
    responses: ({ repo, workspace, seen }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      async () => {
        await mkdir(join(repo(), 'src'), { recursive: true });
        await writeFile(join(repo(), 'src', 'app.ts'), 'export const a = 1;\n');
        sh(repo(), 'add', 'src/app.ts');
        sh(repo(), 'commit', '-qm', 'chore: add src/app.ts');
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), PLAN_PATH), badPlan);
        return call('submit_plan');
      },
      async (c) => {
        seen.push(JSON.stringify(c.messages.at(-1)));
        assert.equal(clefCalls.length, 0, 'failed code gate skips Clef calls');
        await writeFile(join(workspace(), PLAN_PATH), goodPlan);
        return call('submit_plan');
      },
      (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Plan v2 approved.')),
    ],
  });
  try {
    const run = session.submit('Plan acme/widgets#12', 'plan-judge-1', true);
    await answerApproval(session, 'approve', { match: isPlanV2, reason: 'LGTM', by: 'jason' });
    assert.equal((await run).status, 'done');
    assert.match(seen[0]!, /paths_grounded/);
    assert.ok(clefCalls.length >= 4);
    const v2 = latestSealed(await session.harness.snapshot(Artifacts, session.root.id, ctx), PLAN_KIND)!;
    const verdict = v2.verdict as unknown as Verdict;
    assert.deepEqual([v2.version, verdict.passed, verdict.rubric, verdict.gatesFailed], [2, true, 'github.plan@1', []]);
  } finally {
    await session.close();
  }
});

test('planRubric blocks a plan when Clef flags missing end-to-end wiring and never creates a human approval for it', async () => {
  let round = 0;
  const clefUrl = await fakeClef((q) => (DEFECT_RE.test(q) || (/wire the change end-to-end/i.test(q) && round === 1) ? 0.04 : 0.96));
  const v1 = '# Add helper\n\n## Goal\nReturn 42 from `app.ts`.\n\n## Approach\nAdd a helper module.\n\n## Files & Changes\n- `app.ts`: export constant `a`.\n\n## Verification\n- `node --test`\n';
  const v2 = v1.replace('Add a helper module.', 'Add a helper module and wire it directly into `app.ts` entry point.');

  const { session, seen } = await openGithubSession({
    issue: ISSUE,
    clefUrl,
    responses: ({ workspace, seen }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      async () => {
        round = 1;
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), PLAN_PATH), v1);
        return call('submit_plan');
      },
      async (c) => {
        seen.push(JSON.stringify(c.messages.at(-1)));
        round = 2;
        await writeFile(join(workspace(), PLAN_PATH), v2);
        return call('submit_plan');
      },
      fauxAssistantMessage('Done.'),
    ],
  });
  try {
    const run = session.submit('Plan acme/widgets#12', 'plan-judge-2', true);
    const pending = await answerApproval(session, 'approve', { match: isPlanV2, reason: 'LGTM', by: 'jason' });
    assert.equal((pending.args as { version?: number }).version, 2);
    assert.deepEqual(await pendingApprovals(session.root, ctx), []);
    assert.equal((await run).status, 'done');
    assert.match(seen[0]!, /end_to_end_wired/);
  } finally {
    await session.close();
  }
});
