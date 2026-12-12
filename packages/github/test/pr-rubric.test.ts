import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { manifest as judgeManifest, type Verdict } from '@quack/judge';
import { Artifacts, latestSealed, pendingApprovals } from '@quack/sdk';
import { buildModels, openSession, parseDeployment } from '@quack/session';
import {
  detectCiGaming,
  githubSessionExtensions,
  PR_KIND,
  prCodeVerdict,
  prDescriptionProblems,
} from '../src/index.ts';
import { answerApproval, cleanup, fakeService, listen, remotes, sh, tmp } from './fixtures.ts';

after(cleanup);

const DEFECT_RE = /contradicted by the diff|out-of-scope refactors|clear defect that would break/;
const ISSUE = { owner: 'acme', repo: 'widgets', number: 12, title: 'Add cache TTL', body: 'Return 42 from app.ts with tests.', author: 'dev', state: 'open', labels: ['bug'], baseRef: 'main' };

async function fakeClef(answerFn: (instructions: string, item?: Record<string, unknown>) => number, calls: string[]) {
  return `${await listen(
    createServer((req, res) => {
      void (async () => {
        let raw = '';
        for await (const c of req) raw += c;
        const { state, questions } = JSON.parse(raw) as { state: { asks?: string[]; items?: Record<string, unknown>[] }; questions: Record<string, { instructions: string }> };
        const resolveText = (inst: string) => {
          const m = /About items\[(\d+)\]: answer asks\[(\d+)\]\./.exec(inst);
          if (m) return { text: state.asks?.[Number(m[2])] ?? inst, item: state.items?.[Number(m[1])] };
          const m2 = /About items\[(\d+)\]: (.*)/.exec(inst);
          if (m2) return { text: m2[2]!, item: state.items?.[Number(m2[1])] };
          return { text: inst, item: undefined };
        };
        const answers = Object.fromEntries(Object.entries(questions).map(([q, { instructions }]) => {
          const { text, item } = resolveText(instructions);
          calls.push(text);
          return [q, { type: 'noul', noul: answerFn(text, item) }];
        }));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers, usage: { input_tokens: 200, output_tokens: 0 } }));
      })();
    }),
  )}/v1`;
}

function fauxJudge(decide: (question: string) => { choice: 'yes' | 'no'; confidence: number; reason: string }) {
  const judge = fauxProvider({ provider: 'judge', models: [{ id: 'j' }] });
  const answer: FauxResponseStep = (c) => {
    const text = (c.messages.at(-1) as { content: string }).content;
    const batch = [...text.matchAll(/^- q(\d+): (.*)$/gm)].map((m) => [`q${m[1]}`, decide(m[2]!)]);
    return fauxAssistantMessage(JSON.stringify(batch.length ? Object.fromEntries(batch) : decide(text)));
  };
  judge.setResponses(Array.from({ length: 50 }, () => answer));
  return judge;
}

test('detectCiGaming and prDescriptionProblems catch skipped tests, CI bypasses, and vague titles', () => {
  const skippedDiff = [
    'diff --git a/test/app.test.ts b/test/app.test.ts',
    '--- a/test/app.test.ts',
    '+++ b/test/app.test.ts',
    '@@ -1,2 +1,2 @@',
    '-test("works", () => {});',
    '+test.skip("works", () => {});',
    'diff --git a/.github/workflows/ci.yaml b/.github/workflows/ci.yaml',
    '--- a/.github/workflows/ci.yaml',
    '+++ b/.github/workflows/ci.yaml',
    '@@ -5,1 +5,1 @@',
    '-      - run: npm test',
    '+      - run: npm test || true',
  ].join('\n');
  const gaming = detectCiGaming(skippedDiff);
  assert.equal(gaming.length, 2);
  assert.match(gaming[0]!, /skipped test/);
  assert.match(gaming[1]!, /weakens a CI check/);

  const reformattedSkip = [
    'diff --git a/test/app.test.ts b/test/app.test.ts',
    '--- a/test/app.test.ts',
    '+++ b/test/app.test.ts',
    '@@ -1,1 +1,1 @@',
    '-test.skip("old", () => {})',
    '+test.skip("old", () => {});',
  ].join('\n');
  assert.deepEqual(detectCiGaming(reformattedSkip), []);

  const reformattedAndAddedSkip = [
    'diff --git a/test/app.test.ts b/test/app.test.ts',
    '--- a/test/app.test.ts',
    '+++ b/test/app.test.ts',
    '@@ -1,2 +1,3 @@',
    '-test.skip("old", () => {})',
    '+test.skip("old", () => {});',
    '+test.skip("new", () => {});',
  ].join('\n');
  assert.equal(detectCiGaming(reformattedAndAddedSkip).length, 1);

  assert.ok(prDescriptionProblems('# Fix bug\n\nDetails here.').some((p) => p.includes('too generic')));
  assert.ok(prDescriptionProblems('# feat(app): add TTL\n').some((p) => p.includes('needs a body')));
  assert.deepEqual(prDescriptionProblems('# feat(app): add TTL\n\nAdds expiration to cache entries.'), []);

  const codeFail = prCodeVerdict({
    commitProblems: [], dirtyTree: false, descriptionProblems: [], claimProblems: [], ciGamingProblems: gaming,
  }, '{}');
  assert.equal(codeFail.passed, false);
  assert.deepEqual(codeFail.gatesFailed, ['ci_and_test_integrity.no_ci_gaming']);
});

test('prRubric blocks CI gaming before Clef, escalates PASS_ONLY defects to judge model, then auto-pushes after fix', async () => {
  process.env.QUACK_CLEF_KEY = 'none';
  const { base, head } = await remotes();
  const service = await fakeService(head, {}, ISSUE);
  const clefCalls: string[] = [];
  let stage = 0;

  // Stage 2: Clef flags correctness_and_wiring on app.ts (defect=yes -> 0.96); PASS_ONLY escalates to judge model which confirms defect.
  // Stage 3: Clef passes every check (defect=no -> 0.04, positive=yes -> 0.96).
  const clefUrl = await fakeClef((q, item) => {
    const file = (item?.hunk as { file?: string } | undefined)?.file;
    if (stage === 2 && file === 'app.ts' && /clear defect that would break/.test(q)) return 0.96;
    return DEFECT_RE.test(q) ? 0.04 : 0.96;
  }, clefCalls);

  const judgeCalls: string[] = [];
  const judgeModel = fauxJudge((q) => {
    judgeCalls.push(q);
    if (/clear defect that would break/.test(q)) return { choice: 'yes', confidence: 0.95, reason: 'returns wrong value 0 instead of 42' };
    return { choice: DEFECT_RE.test(q) ? 'no' : 'yes', confidence: 0.95, reason: 'ok' };
  });

  let workspace = '';
  const seen: string[] = [];
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('checkout_task', { repository: 'acme/widgets', number: 12 }), { stopReason: 'toolUse' }),
    async () => {
      stage = 1;
      const repo = join(workspace, 'repo');
      await writeFile(join(repo, 'app.ts'), 'export const a = 0;\n');
      await writeFile(join(repo, 'app.test.ts'), 'test.skip("a", () => {});\n');
      sh(repo, 'add', 'app.ts', 'app.test.ts');
      sh(repo, 'commit', '-qm', 'feat(app): set a');
      await mkdir(join(workspace, 'artifacts'), { recursive: true });
      await writeFile(join(workspace, 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nUpdates constant `a` for issue #12.\n');
      return fauxAssistantMessage(fauxToolCall('deliver', {}), { stopReason: 'toolUse' });
    },
    async (c) => {
      seen.push(JSON.stringify(c.messages.at(-1)));
      assert.equal(clefCalls.length, 0, 'CI gaming code gate stopped before Clef ran');
      stage = 2;
      const repo = join(workspace, 'repo');
      await writeFile(join(repo, 'app.test.ts'), 'test("a", () => {});\n');
      sh(repo, 'commit', '-qam', 'test(app): unskip test');
      return fauxAssistantMessage(fauxToolCall('deliver', {}), { stopReason: 'toolUse' });
    },
    async (c) => {
      seen.push(JSON.stringify(c.messages.at(-1)));
      assert.ok(judgeCalls.length >= 1, 'PASS_ONLY escalated Clef defect flag to judge model');
      assert.equal(service.opened.length, 0, 'failed rubric did not open a PR');
      stage = 3;
      const repo = join(workspace, 'repo');
      await writeFile(join(repo, 'app.ts'), 'export const a = 42;\n');
      sh(repo, 'commit', '-qam', 'fix(app): return 42');
      // Deliberately keep artifacts/pr.md unchanged to prove new headSha triggers fresh judging!
      return fauxAssistantMessage(fauxToolCall('deliver', {}), { stopReason: 'toolUse' });
    },
    (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Delivered.')),
  ]);

  const models = buildModels(parseDeployment({ defaultModel: 'clef/clef', providers: { clef: { baseUrl: clefUrl, api: 'systemone', apiKeyEnv: 'QUACK_CLEF_KEY', models: { clef: { contextWindow: 8192 } } } } }));
  models.setProvider(faux.provider);
  models.setProvider(judgeModel.provider);
  const m = faux.getModel();
  const judge = await judgeManifest.session!({ maxRevisions: 2, decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 }, judgeModel: { provider: 'judge', modelId: 'j' } }, {}, []);
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      extensions: [CodingTools, ...judge, ...githubSessionExtensions({
        serviceUrl: service.url,
        serviceToken: 'svc',
        gitBaseUrl: base,
        prDelivery: { pushMode: 'on_rubric_pass' },
      })],
    },
  });
  workspace = session.workspace;
  try {
    const out = await session.submit('Implement acme/widgets#12', 'pr-judge-1', true);
    assert.equal(out.status, 'done');
    assert.match(seen[0]!, /no_ci_gaming/);
    assert.match(seen[1]!, /correctness_and_wiring/);
    assert.match(seen[1]!, /returns wrong value 0 instead of 42/);
    assert.match(seen[2]!, /opened https:\/\/github\.com\/acme\/widgets\/pull\/13/);
    assert.equal(service.opened.length, 1);

    const doc = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    const pr = latestSealed(doc, PR_KIND)!;
    assert.ok(pr, 'github.pr sealed once after passing');
    const verdict = pr.verdict as unknown as Verdict;
    assert.equal(verdict.passed, true);
    assert.equal(verdict.rubric, 'github.pr@1');
    assert.ok(verdict.checks.some((k) => k.id === 'correctness_and_wiring' && k.met === true));
  } finally {
    await session.close();
  }
});

test('on_rubric_pass escalates to human approval instead of auto-pushing when revision limit is reached with a failing rubric', async () => {
  process.env.QUACK_CLEF_KEY = 'none';
  const { base, head } = await remotes();
  const service = await fakeService(head, {}, ISSUE);
  const clefCalls: string[] = [];
  // Always fail task_fulfilled so revision limit (maxRevisions: 0 -> first failure hits limit) triggers.
  const clefUrl = await fakeClef((q) => (/fulfill the core requirements/.test(q) ? 0.04 : DEFECT_RE.test(q) ? 0.04 : 0.96), clefCalls);

  let workspace = '';
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('checkout_task', { repository: 'acme/widgets', number: 12 }), { stopReason: 'toolUse' }),
    async () => {
      const repo = join(workspace, 'repo');
      await writeFile(join(repo, 'app.ts'), 'export const a = 42;\n');
      sh(repo, 'commit', '-qam', 'feat(app): set a to 42');
      await mkdir(join(workspace, 'artifacts'), { recursive: true });
      await writeFile(join(workspace, 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nSets `a` to 42.\n');
      return fauxAssistantMessage(fauxToolCall('deliver', {}), { stopReason: 'toolUse' });
    },
    fauxAssistantMessage('Stopped after human rejected.'),
  ]);

  const models = buildModels(parseDeployment({ defaultModel: 'clef/clef', providers: { clef: { baseUrl: clefUrl, api: 'systemone', apiKeyEnv: 'QUACK_CLEF_KEY', models: { clef: { contextWindow: 8192 } } } } }));
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const judge = await judgeManifest.session!({ maxRevisions: 0, decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } }, {}, []);
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      extensions: [CodingTools, ...judge, ...githubSessionExtensions({
        serviceUrl: service.url,
        serviceToken: 'svc',
        gitBaseUrl: base,
        prDelivery: { pushMode: 'on_rubric_pass' },
      })],
    },
  });
  workspace = session.workspace;
  try {
    const run = session.submit('Implement acme/widgets#12', 'pr-judge-cap', true);
    const pending = await answerApproval(session, 'reject');
    assert.match(String((pending.args as { summary?: string }).summary ?? ''), /\[rubric failed at limit:.*task_fulfilled/);
    await run;
    assert.equal(service.opened.length, 0, 'failed rubric at revision limit did not auto-push');
    assert.deepEqual(await pendingApprovals(session.root, ctx), []);
    const doc = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    assert.equal(latestSealed(doc, PR_KIND), undefined);
  } finally {
    await session.close();
  }
});

test('prRubric checks matches_pr_template when the repository has .github/PULL_REQUEST_TEMPLATE.md', async () => {
  process.env.QUACK_CLEF_KEY = 'none';
  const { base, head } = await remotes();
  const service = await fakeService(head, {}, ISSUE);
  const clefCalls: string[] = [];
  let templateAttempt = 0;
  const clefUrl = await fakeClef((q) => {
    if (/pull request `template`/.test(q)) return ++templateAttempt === 1 ? 0.04 : 0.96;
    return DEFECT_RE.test(q) ? 0.04 : 0.96;
  }, clefCalls);

  let workspace = '';
  const seen: string[] = [];
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('checkout_task', { repository: 'acme/widgets', number: 12 }), { stopReason: 'toolUse' }),
    async () => {
      const repo = join(workspace, 'repo');
      await mkdir(join(repo, '.github'), { recursive: true });
      await writeFile(join(repo, '.github', 'PULL_REQUEST_TEMPLATE.md'), '## Summary\n## Rollback Plan\n- [ ] Tests added\n');
      await writeFile(join(repo, 'app.ts'), 'export const a = 42;\n');
      sh(repo, 'add', '.github/PULL_REQUEST_TEMPLATE.md', 'app.ts');
      sh(repo, 'commit', '-qm', 'feat(app): set a to 42');
      await mkdir(join(workspace, 'artifacts'), { recursive: true });
      await writeFile(join(workspace, 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nSets `a` to 42.\n');
      return fauxAssistantMessage(fauxToolCall('deliver', {}), { stopReason: 'toolUse' });
    },
    async (c) => {
      seen.push(JSON.stringify(c.messages.at(-1)));
      await writeFile(join(workspace, 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\n## Summary\nSets `a` to 42.\n\n## Rollback Plan\nRevert the commit.\n\n- [x] Tests added\n');
      return fauxAssistantMessage(fauxToolCall('deliver', {}), { stopReason: 'toolUse' });
    },
    (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Delivered.')),
  ]);

  const models = buildModels(parseDeployment({ defaultModel: 'clef/clef', providers: { clef: { baseUrl: clefUrl, api: 'systemone', apiKeyEnv: 'QUACK_CLEF_KEY', models: { clef: { contextWindow: 8192 } } } } }));
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const judge = await judgeManifest.session!({ maxRevisions: 2, decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } }, {}, []);
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      extensions: [CodingTools, ...judge, ...githubSessionExtensions({
        serviceUrl: service.url,
        serviceToken: 'svc',
        gitBaseUrl: base,
        prDelivery: { pushMode: 'on_rubric_pass' },
      })],
    },
  });
  workspace = session.workspace;
  try {
    const out = await session.submit('Implement acme/widgets#12', 'pr-tpl-1', true);
    assert.equal(out.status, 'done');
    assert.match(seen[0]!, /matches_pr_template/);
    assert.match(seen[1]!, /opened https:\/\/github\.com\/acme\/widgets\/pull\/13/);
    assert.equal(templateAttempt, 2);
  } finally {
    await session.close();
  }
});
