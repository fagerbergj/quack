import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { APPROVED_KIND, CONTRACT_KIND } from '@quack/contracts';
import type { Verdict } from '@quack/judge';
import { MOCKUP_APPROVED_KIND as PACKAGE_MOCKUP_APPROVED_KIND, MOCKUP_KIND } from '@quack/mockups';
import { Artifacts, latestSealed, pendingApprovals, type ArtifactsView, type SealedArtifact } from '@quack/sdk';
import { detectCiGaming, detectLeakedArtifacts, parsePrArtifact, PLAN_KIND, PR_KIND, prCodeVerdict, prDescriptionProblems } from '../src/index.ts';
import type { IssueWork } from '../src/issue.ts';
import { CONTRACT_APPROVED_KIND, CONTRACT_SPEC_KIND, isTestFile, MOCKUP_APPROVED_KIND, MOCKUP_SPEC_KIND, type PrDeliveryTarget, prDeclaration, taskContextOf } from '../src/pr-rubric.ts';
import { answerApproval, call, cleanup, fakeClef, fauxJudge, openGithubSession, sh, tmp } from './fixtures.ts';

after(cleanup);

const DEFECT_RE = /contradicted by the diff|out-of-scope refactors|clear defect that would break/;
const ISSUE = { owner: 'acme', repo: 'widgets', number: 12, title: 'Add cache TTL', body: 'Return 42 from app.ts with tests.', author: 'dev', state: 'open', labels: ['bug'], baseRef: 'main' };

test('detectCiGaming and prDescriptionProblems catch skipped tests, CI bypasses, and vague titles', () => {
  const skippedDiff = [
    'diff --git a/test/app.test.ts b/test/app.test.ts', '--- a/test/app.test.ts', '+++ b/test/app.test.ts', '@@ -1,2 +1,2 @@',
    '-test("works", () => {});', '+test.skip("works", () => {});',
    'diff --git a/.github/workflows/ci.yaml b/.github/workflows/ci.yaml', '--- a/.github/workflows/ci.yaml', '+++ b/.github/workflows/ci.yaml', '@@ -5,1 +5,1 @@',
    '-      - run: npm test', '+      - run: npm test || true',
  ].join('\n');
  const gaming = detectCiGaming(skippedDiff);
  assert.equal(gaming.length, 2);
  assert.match(gaming[0]!, /skipped test/);
  assert.match(gaming[1]!, /weakens a CI check/);

  assert.deepEqual(detectCiGaming(['diff --git a/test/app.test.ts b/test/app.test.ts', '--- a/test/app.test.ts', '+++ b/test/app.test.ts', '@@ -1,1 +1,1 @@', '-test.skip("old", () => {})', '+test.skip("old", () => {});'].join('\n')), []);
  assert.equal(detectCiGaming(['diff --git a/test/app.test.ts b/test/app.test.ts', '--- a/test/app.test.ts', '+++ b/test/app.test.ts', '@@ -1,2 +1,3 @@', '-test.skip("old", () => {})', '+test.skip("old", () => {});', '+test.skip("new", () => {});'].join('\n')).length, 1);

  assert.ok(prDescriptionProblems('# Fix bug\n\nDetails here.').some((p) => p.includes('too generic')));
  assert.ok(prDescriptionProblems('# feat(app): add TTL\n').some((p) => p.includes('needs a body')));
  assert.deepEqual(prDescriptionProblems('# feat(app): add TTL\n\nAdds expiration to cache entries.'), []);

  assert.equal(detectLeakedArtifacts(['Artifacts/pr.md'], true).length, 1);
  assert.equal(detectLeakedArtifacts(['Artifacts/scratch.md'], false).length, 1);
  assert.deepEqual(detectLeakedArtifacts(['Artifacts/existing.md'], true), []);

  assert.equal(isTestFile('app/src/androidTest/java/com/example/ShellNavigationTest.kt'), true);
  assert.equal(isTestFile('app/src/test/java/com/example/ThemeTest.kt'), true);
  assert.equal(isTestFile('app/src/main/java/com/example/FooTest.kt'), true);
  assert.equal(isTestFile('app/src/main/java/com/example/FooTests.java'), true);
  assert.equal(isTestFile('app/src/main/java/com/example/Contest.kt'), false);
  assert.equal(isTestFile('app/src/main/java/com/example/Latest.java'), false);
  assert.equal(isTestFile('app/src/main/java/com/example/Theme.kt'), false);
  assert.equal(detectCiGaming(['diff --git a/app/src/androidTest/java/ShellTest.kt b/app/src/androidTest/java/ShellTest.kt', '--- a/app/src/androidTest/java/ShellTest.kt', '+++ b/app/src/androidTest/java/ShellTest.kt', '@@ -1,1 +1,2 @@', '+@Ignore', ' @Test fun works() {}'].join('\n')).length, 1);
  assert.equal(detectCiGaming(['diff --git a/app/src/main/java/FooTests.java b/app/src/main/java/FooTests.java', '--- a/app/src/main/java/FooTests.java', '+++ b/app/src/main/java/FooTests.java', '@@ -1,1 +1,2 @@', '+@Disabled', ' @Test void works() {}'].join('\n')).length, 1);
  assert.equal(detectCiGaming(['diff --git a/app/src/main/java/Contest.kt b/app/src/main/java/Contest.kt', '--- a/app/src/main/java/Contest.kt', '+++ b/app/src/main/java/Contest.kt', '@@ -1,1 +1,2 @@', '+@Ignore', ' fun run() {}'].join('\n')).length, 0);
  assert.match(prDeclaration.checks.logic_tested!.question.instructions, /sandbox|KVM|emulator/i);
  assert.match(prDeclaration.checks.task_fulfilled!.question.instructions, /sandbox|KVM|emulator/i);

  const codeFail = prCodeVerdict({ commitProblems: [], dirtyTree: false, descriptionProblems: [], claimProblems: [], ciGamingProblems: gaming }, '{}');
  assert.deepEqual([codeFail.passed, codeFail.gatesFailed], [false, ['ci_and_test_integrity.no_ci_gaming']]);
});

test('prRubric blocks CI gaming before Clef, escalates PASS_ONLY defects to judge model, then auto-pushes after fix', async () => {
  const clefCalls: string[] = [];
  let stage = 0;
  const clefUrl = await fakeClef((q, item) => {
    const file = (item?.hunk as { file?: string } | undefined)?.file;
    if (stage === 2 && file === 'app.ts' && /clear defect that would break/.test(q)) return 0.96;
    return DEFECT_RE.test(q) ? 0.04 : 0.96;
  }, { calls: clefCalls });

  const judgeCalls: string[] = [];
  const judgeModel = fauxJudge((q) => {
    judgeCalls.push(q);
    if (/clear defect that would break/.test(q)) return { choice: 'yes', confidence: 0.95, reason: 'returns wrong value 0 instead of 42' };
    return { choice: DEFECT_RE.test(q) ? 'no' : 'yes', confidence: 0.95, reason: 'ok' };
  });

  const { session, service, seen } = await openGithubSession({
    issue: ISSUE, clefUrl, judgeModel, prDelivery: { pushMode: 'on_rubric_pass' },
    responses: ({ repo, workspace, seen }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      async () => {
        stage = 1;
        await writeFile(join(repo(), 'app.ts'), 'export const a = 0;\n');
        await writeFile(join(repo(), 'app.test.ts'), 'test.skip("a", () => {});\n');
        sh(repo(), 'add', 'app.ts', 'app.test.ts');
        sh(repo(), 'commit', '-qm', 'feat(app): set a');
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nUpdates constant `a` for issue #12.\n');
        return call('deliver');
      },
      async (c) => {
        seen.push(JSON.stringify(c.messages.at(-1)));
        assert.equal(clefCalls.length, 0);
        stage = 2;
        await writeFile(join(repo(), 'app.test.ts'), 'test("a", () => {});\n');
        sh(repo(), 'commit', '-qam', 'test(app): unskip test');
        return call('deliver');
      },
      async (c) => {
        seen.push(JSON.stringify(c.messages.at(-1)));
        assert.ok(judgeCalls.length >= 1);
        assert.equal(service.opened.length, 0);
        stage = 3;
        await writeFile(join(repo(), 'app.ts'), 'export const a = 42;\n');
        sh(repo(), 'commit', '-qam', 'fix(app): return 42');
        return call('deliver');
      },
      (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Delivered.')),
    ],
  });
  try {
    assert.equal((await session.submit('Implement acme/widgets#12', 'pr-judge-1', true)).status, 'done');
    assert.match(seen[0]!, /no_ci_gaming/);
    assert.match(seen[1]!, /correctness_and_wiring/);
    assert.match(seen[1]!, /returns wrong value 0 instead of 42/);
    assert.match(seen[2]!, /opened https:\/\/github\.com\/acme\/widgets\/pull\/13/);
    assert.equal(service.opened.length, 1);

    const pr = latestSealed(await session.harness.snapshot(Artifacts, session.root.id, ctx), PR_KIND)!;
    const verdict = pr.verdict as unknown as Verdict;
    assert.deepEqual([verdict.passed, verdict.rubric], [true, 'github.pr@2']);
    assert.ok(verdict.checks.some((k) => k.id === 'correctness_and_wiring' && k.met === true));
  } finally {
    await session.close();
  }
});

test('on_rubric_pass escalates to human approval instead of auto-pushing when revision limit is reached with a failing rubric', async () => {
  const clefUrl = await fakeClef((q) => (/fulfill the core requirements/.test(q) || DEFECT_RE.test(q) ? 0.04 : 0.96));
  const { session, service } = await openGithubSession({
    issue: ISSUE, clefUrl, maxRevisions: 0, prDelivery: { pushMode: 'on_rubric_pass' },
    responses: ({ repo, workspace }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      async () => {
        await writeFile(join(repo(), 'app.ts'), 'export const a = 42;\n');
        sh(repo(), 'commit', '-qam', 'feat(app): set a to 42');
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nSets `a` to 42.\n');
        return call('deliver');
      },
      fauxAssistantMessage('Stopped after human rejected.'),
    ],
  });
  try {
    const run = session.submit('Implement acme/widgets#12', 'pr-judge-cap', true);
    const pending = await answerApproval(session, 'reject');
    assert.match(String((pending.args as { summary?: string }).summary ?? ''), /\[rubric failed at limit:.*task_fulfilled/);
    await run;
    assert.equal(service.opened.length, 0);
    assert.deepEqual(await pendingApprovals(session.root, ctx), []);
    assert.equal(latestSealed(await session.harness.snapshot(Artifacts, session.root.id, ctx), PR_KIND), undefined);
  } finally {
    await session.close();
  }
});

test('prRubric checks matches_pr_template when the repository has .github/PULL_REQUEST_TEMPLATE.md', async () => {
  let templateAttempt = 0;
  const clefUrl = await fakeClef((q) => (/pull request `template`/.test(q) ? (++templateAttempt === 1 ? 0.04 : 0.96) : DEFECT_RE.test(q) ? 0.04 : 0.96));
  const { session, seen } = await openGithubSession({
    issue: ISSUE, clefUrl, prDelivery: { pushMode: 'on_rubric_pass' },
    responses: ({ repo, workspace, seen }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      async () => {
        await mkdir(join(repo(), '.github'), { recursive: true });
        await writeFile(join(repo(), '.github', 'PULL_REQUEST_TEMPLATE.md'), '## Summary\n## Rollback Plan\n- [ ] Tests added\n');
        await writeFile(join(repo(), 'app.ts'), 'export const a = 42;\n');
        sh(repo(), 'add', '.github/PULL_REQUEST_TEMPLATE.md', 'app.ts');
        sh(repo(), 'commit', '-qm', 'feat(app): set a to 42');
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nSets `a` to 42.\n');
        return call('deliver');
      },
      async (c) => {
        seen.push(JSON.stringify(c.messages.at(-1)));
        await writeFile(join(workspace(), 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\n## Summary\nSets `a` to 42.\n\n## Rollback Plan\nRevert the commit.\n\n- [x] Tests added\n');
        return call('deliver');
      },
      (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Delivered.')),
    ],
  });
  try {
    assert.equal((await session.submit('Implement acme/widgets#12', 'pr-tpl-1', true)).status, 'done');
    assert.match(seen[0]!, /matches_pr_template/);
    assert.match(seen[1]!, /opened https:\/\/github\.com\/acme\/widgets\/pull\/13/);
    assert.equal(templateAttempt, 2);
  } finally {
    await session.close();
  }
});

const sealedOf = (kind: string, version: number, content: string, summary?: string): SealedArtifact => ({ kind, version, hash: `h-${kind}-${version}`, content, sealedAt: version, verdict: null, ...(summary !== undefined && { summary }) });

const taskTextOf = async (kinds: Record<string, { versions: SealedArtifact[] }>, body = 'Serve schedules.'): Promise<string> => {
  const api = { conversationId: 's1', snapshot: async () => ({ kinds } as unknown as ArtifactsView) } as unknown as ToolExecutionApi;
  const work = { issue: { number: 12, title: 'Add schedule endpoint', body }, branch: 'quack/x', baseSha: 'abc' } as IssueWork;
  return taskContextOf(api, { work } as unknown as PrDeliveryTarget, ctx);
};

test('the PR task context carries the sealed plan and co-artifacts with their approval standing, and the co-artifact kinds match the packages that seal them', async () => {
  assert.deepEqual([CONTRACT_SPEC_KIND, CONTRACT_APPROVED_KIND, MOCKUP_SPEC_KIND, MOCKUP_APPROVED_KIND], [CONTRACT_KIND, APPROVED_KIND, MOCKUP_KIND, PACKAGE_MOCKUP_APPROVED_KIND]);

  const specContent = JSON.stringify({ kind: 'rest', title: 'Sleeper schedule endpoint', version: 3, intent: {}, document: {} });
  const plan = { [PLAN_KIND]: { versions: [sealedOf(PLAN_KIND, 1, '# Plan\nShip the schedule endpoint.')] } };
  const spec = { [CONTRACT_KIND]: { versions: [sealedOf(CONTRACT_KIND, 2, specContent)] } };
  const mockup = { [MOCKUP_KIND]: { versions: [sealedOf(MOCKUP_KIND, 4, '<html><title>Budget Tracker</title></html>', 'Budget Tracker v4')] } };

  const approved = await taskTextOf({
    ...plan, ...spec, ...mockup,
    [APPROVED_KIND]: { versions: [sealedOf(APPROVED_KIND, 1, JSON.stringify({ version: 3, artifact: 2, note: 'Approved version 3', approval: 'ap1' }))] },
    [PACKAGE_MOCKUP_APPROVED_KIND]: { versions: [sealedOf(PACKAGE_MOCKUP_APPROVED_KIND, 1, JSON.stringify({ version: 4, note: 'Approved v4', approval: 'ap2' }))] },
  });
  assert.match(approved, /Issue #12: Add schedule endpoint\nServe schedules\./);
  assert.match(approved, /Approved implementation plan \(v1\):\n# Plan\nShip the schedule endpoint\./);
  assert.match(approved, new RegExp(`Contract spec sealed in this session \\(v2, approved\\):\\n${specContent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(approved, /UI mockup sealed in this session \(v4, approved\): Budget Tracker v4/);

  const pending = await taskTextOf({ ...plan, ...spec, ...mockup });
  assert.match(pending, /Contract spec sealed in this session \(v2, not yet approved\)/);
  assert.match(pending, /UI mockup sealed in this session \(v4, not yet approved\): Budget Tracker v4/);

  assert.match(await taskTextOf({ [MOCKUP_KIND]: { versions: [sealedOf(MOCKUP_KIND, 1, '<html></html>')] } }), /UI mockup sealed in this session \(v1, not yet approved\): see its artifact page in the session/);

  const longIssue = await taskTextOf({ ...plan, ...spec, ...mockup }, 'x'.repeat(5_000));
  for (const pat of [/Approved implementation plan \(v1\)/, /Contract spec sealed in this session \(v2, not yet approved\)/, /UI mockup sealed in this session \(v4, not yet approved\): Budget Tracker v4/]) {
    assert.match(longIssue, pat);
  }
});

test('detectLeakedArtifacts and deliver refuse commits that add Quack session artifacts under artifacts/', async () => {
  assert.equal(detectLeakedArtifacts(['artifacts/pr.md'], true).length, 1);
  assert.equal(detectLeakedArtifacts(['artifacts/plan.md', 'artifacts/doctor-report.json'], true).length, 2);
  assert.equal(detectLeakedArtifacts(['artifacts/notes.txt'], false).length, 1);
  assert.deepEqual(detectLeakedArtifacts(['artifacts/fixture.json'], true), []);
  assert.deepEqual(detectLeakedArtifacts(['src/artifacts/helper.ts'], false), []);

  const codeFail = prCodeVerdict({ commitProblems: [], dirtyTree: false, descriptionProblems: [], claimProblems: [], ciGamingProblems: [], leakedArtifacts: detectLeakedArtifacts(['artifacts/pr.md'], false) }, '{}');
  assert.deepEqual([codeFail.passed, codeFail.gatesFailed], [false, ['git_hygiene.no_session_artifacts']]);

  const clefCalls: string[] = [];
  const clefUrl = await fakeClef((q) => (DEFECT_RE.test(q) ? 0.04 : 0.96), { calls: clefCalls });
  let clefCallsAfterBlock = -1;
  const { session, seen } = await openGithubSession({
    issue: ISSUE, clefUrl, prDelivery: { pushMode: 'on_rubric_pass' },
    responses: ({ repo, workspace, seen }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      async () => {
        await writeFile(join(repo(), 'app.ts'), 'export const a = 42;\n');
        await mkdir(join(repo(), 'artifacts'), { recursive: true });
        await writeFile(join(repo(), 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nSets a to 42.\n');
        sh(repo(), 'add', 'app.ts', 'artifacts/pr.md');
        sh(repo(), 'commit', '-qm', 'feat(app): set a to 42');
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nSets `a` to 42 in `app.ts`.\n');
        return call('deliver');
      },
      async (c) => {
        seen.push(JSON.stringify(c.messages.at(-1)));
        clefCallsAfterBlock = clefCalls.length;
        sh(repo(), 'rm', '-r', 'artifacts');
        sh(repo(), 'commit', '--amend', '--no-edit');
        return call('deliver');
      },
      (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Delivered.')),
    ],
  });
  try {
    assert.equal((await session.submit('Implement acme/widgets#12', 'pr-leak-1', true)).status, 'done');
    assert.equal(clefCallsAfterBlock, 0);
    assert.match(seen[0]!, /artifacts\/pr\.md/);
    assert.match(seen[1]!, /opened https:\/\/github\.com\/acme\/widgets\/pull\/13/);
  } finally {
    await session.close();
  }
});

async function pushMainCommit(bare: string, files: Record<string, string>, message: string): Promise<string> {
  const work = await tmp();
  sh(work, 'clone', '-q', bare, '.');
  sh(work, 'checkout', '-q', 'main');
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(work, rel);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, content);
  }
  sh(work, 'add', '.');
  sh(work, 'commit', '-qm', message);
  sh(work, 'push', '-q', 'origin', 'main');
  return sh(work, 'rev-parse', 'HEAD');
}

test('deliver and prRubric pass cleanly after merging origin/main with non-conventional commits, unrelated main changes, and resolved conflicts', async () => {
  const seenHunks: string[] = [];
  const clefUrl = await fakeClef((q, item) => {
    const file = (item?.hunk as { file?: string } | undefined)?.file;
    if (file) seenHunks.push(file);
    return DEFECT_RE.test(q) ? 0.04 : 0.96;
  });

  const { session, bare, seen } = await openGithubSession({
    clefUrl,
    prDelivery: { pushMode: 'on_rubric_pass' },
    responses: ({ repo, workspace, seen }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 7 }),
      async () => {
        // Advance origin/main with non-conventional commit, a skipped test, an artifacts file, and a conflicting edit in app.ts.
        await pushMainCommit(
          bare,
          {
            'app.ts': 'export const a = 1;\nexport const fromMain = true;\n',
            'unrelated.test.ts': 'test.skip("upstream skip", () => {});\n',
            'artifacts/upstream-note.md': 'main note\n',
          },
          'Merge pull request #99 from acme/hotfix-nonconventional',
        );
        sh(repo(), 'fetch', 'origin', 'main');
        try {
          sh(repo(), 'merge', 'origin/main', '--no-edit');
        } catch {
          // Conflict in app.ts: preserve both PR's a = 2 and main's fromMain = true.
          await writeFile(join(repo(), 'app.ts'), 'export const a = 2;\nexport const fromMain = true;\n');
          sh(repo(), 'add', 'app.ts');
          sh(repo(), 'commit', '-qm', "Merge remote-tracking branch 'origin/main' into bump");
        }
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(
          join(workspace(), 'artifacts', 'pr.md'),
          '# fix(app): bump a to 2\n\nUpdates `a` in `app.ts` to 2 and merges `main` resolving the conflict while preserving `fromMain`.\n',
        );
        return call('deliver');
      },
      (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Delivered after merge.')),
    ],
  });

  try {
    assert.equal((await session.submit('Resolve conflicts on acme/widgets#7', 'pr-merge-1', true)).status, 'done');
    assert.match(seen[0]!, /Pushed [0-9a-f]{40} to bump: https:\/\/github\.com\/acme\/widgets\/pull\/7/);
    // Diff hunks evaluated by Clef must ONLY include the PR's delta (app.ts), never main's unrelated files.
    assert.ok(seenHunks.includes('app.ts'));
    assert.equal(seenHunks.includes('unrelated.test.ts'), false);
    assert.equal(seenHunks.includes('artifacts/upstream-note.md'), false);

    const pr = latestSealed(await session.harness.snapshot(Artifacts, session.root.id, ctx), PR_KIND)!;
    const payload = parsePrArtifact(pr.content)!;
    assert.equal(payload.commits.length, 1);
    assert.match(payload.commits[0]!, /Merge remote-tracking branch 'origin\/main' into bump/);
    assert.doesNotMatch(payload.diffStat, /unrelated\.test\.ts|upstream-note\.md/);
    assert.match(payload.diffStat, /app\.ts/);
  } finally {
    await session.close();
  }
});

test('deliver still rejects non-conventional first-parent commits after merging origin/main', async () => {
  const clefUrl = await fakeClef((q) => (DEFECT_RE.test(q) ? 0.04 : 0.96));
  const { session, bare, seen } = await openGithubSession({
    clefUrl,
    prDelivery: { pushMode: 'on_rubric_pass' },
    responses: ({ repo, workspace, seen }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 7 }),
      async () => {
        await pushMainCommit(bare, { 'other.ts': 'export const other = 1;\n' }, 'upstream nonconventional commit');
        sh(repo(), 'fetch', 'origin', 'main');
        sh(repo(), 'merge', 'origin/main', '--no-edit');
        await writeFile(join(repo(), 'app.ts'), 'export const a = 3;\n');
        sh(repo(), 'commit', '-qam', 'bad follow up commit');
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), 'artifacts', 'pr.md'), '# fix(app): bump a to 3\n\nBumps `a` to 3 after merging main.\n');
        return call('deliver');
      },
      (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Blocked as expected.')),
    ],
  });

  try {
    assert.equal((await session.submit('Update acme/widgets#7', 'pr-merge-bad-1', true)).status, 'done');
    assert.match(seen[0]!, /bad follow up commit/);
    assert.doesNotMatch(seen[0]!, /upstream nonconventional commit/);
  } finally {
    await session.close();
  }
});

test('fetching newer origin/main without merging keeps diffBase at t.from, and conventional merge commits pass', async () => {
  const clefUrl = await fakeClef((q) => (DEFECT_RE.test(q) ? 0.04 : 0.96));
  const { session, bare, head, seen } = await openGithubSession({
    clefUrl,
    prDelivery: { pushMode: 'on_rubric_pass' },
    responses: ({ repo, workspace, seen }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 7 }),
      async () => {
        await pushMainCommit(bare, { 'other.ts': 'export const other = 1;\n' }, 'upstream commit not merged');
        sh(repo(), 'fetch', 'origin', 'main');
        // Commit on PR branch WITHOUT merging origin/main: diffBase must stay at t.from (head).
        await writeFile(join(repo(), 'app.ts'), 'export const a = 5;\n');
        sh(repo(), 'commit', '-qam', 'fix(app): bump a to 5');
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), 'artifacts', 'pr.md'), '# fix(app): bump a to 5\n\nUpdates `a` in `app.ts` to 5.\n');
        return call('deliver');
      },
      (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Delivered without merge.')),
    ],
  });

  try {
    assert.equal((await session.submit('Update acme/widgets#7', 'pr-fetch-only-1', true)).status, 'done');
    assert.match(seen[0]!, /Pushed [0-9a-f]{40} to bump/);
    const pr = latestSealed(await session.harness.snapshot(Artifacts, session.root.id, ctx), PR_KIND)!;
    const payload = parsePrArtifact(pr.content)!;
    assert.equal(payload.baseSha, head);
    assert.doesNotMatch(payload.diffStat, /other\.ts/);
  } finally {
    await session.close();
  }
});
