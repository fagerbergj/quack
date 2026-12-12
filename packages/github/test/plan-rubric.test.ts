import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { manifest as judgeManifest, type Verdict } from '@quack/judge';
import { Approvals, Artifacts, latestSealed, pendingApprovals, resolveApproval } from '@quack/sdk';
import { buildModels, openSession, parseDeployment } from '@quack/session';
import {
  extractPlanPaths,
  githubSessionExtensions,
  hasConcreteVerification,
  PLAN_KIND,
  PLAN_PATH,
} from '../src/index.ts';
import { cleanup, fakeService, listen, remotes, sh, tmp } from './fixtures.ts';

after(cleanup);

const DEFECT_RE = /go beyond what the issue and Goal ask for/;
const ISSUE = { owner: 'acme', repo: 'widgets', number: 12, title: 'Add helper for value', body: 'Add a helper returning 42 and wire it into app.ts.', author: 'dev', state: 'open', labels: ['quack:implement'], baseRef: 'main' };

async function fakeClef(answerFn: (instructions: string, state: Record<string, unknown>) => number, calls: string[]) {
  return `${await listen(
    createServer((req, res) => {
      void (async () => {
        let raw = '';
        for await (const c of req) raw += c;
        const { state, questions } = JSON.parse(raw) as { state: { asks?: string[] } & Record<string, unknown>; questions: Record<string, { instructions: string }> };
        const answers = Object.fromEntries(Object.entries(questions).map(([q, { instructions }]) => {
          const m = /About items\[\d+\]: answer asks\[(\d+)\]\./.exec(instructions);
          const text = m ? (state.asks?.[Number(m[1])] ?? instructions) : instructions;
          calls.push(text);
          return [q, { type: 'noul', noul: answerFn(text, state) }];
        }));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers, usage: { input_tokens: 200, output_tokens: 0 } }));
      })();
    }),
  )}/v1`;
}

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

test('extractPlanPaths and hasConcreteVerification parse paths outside fences/URLs and detect commands or test files', () => {
  const md = [
    'Update `packages/github/src/plan.ts` and see https://example.com/a/b.ts.',
    '```ts',
    'import "./ignored/in/fence.ts";',
    '```',
    '- `packages/github/test/plan.test.ts` (new): add coverage.',
    '- `Dockerfile` and `deploy/Makefile`: update build targets.',
  ].join('\n');
  assert.deepEqual(extractPlanPaths(md), ['packages/github/src/plan.ts', 'packages/github/test/plan.test.ts', 'Dockerfile', 'deploy/Makefile']);
  assert.equal(hasConcreteVerification('Run `npm test` after making changes.'), true);
  assert.equal(hasConcreteVerification('Add unit tests in `packages/github/test/plan.test.ts`.'), true);
  assert.equal(hasConcreteVerification('Make sure everything works and passes.'), false);
});

test('planRubric code gates reject ungrounded paths before Clef runs, then Clef passes revised plan to human approval', async () => {
  process.env.QUACK_CLEF_KEY = 'none';
  const { base, head } = await remotes();
  const service = await fakeService(head, {}, ISSUE);
  const clefCalls: string[] = [];
  const clefUrl = await fakeClef((q) => (DEFECT_RE.test(q) ? 0.04 : 0.96), clefCalls);

  const badPlan = `# Add helper

## Goal
Return 42 from app.ts via a helper.

## Approach
Update src/nonexistent.ts to wire helper.

## Files & Changes
- \`src/nonexistent.ts\`: update existing file to call helper.

## Verification
- \`node --test\`
`;

  const goodPlan = `# Add helper for value

## Goal
Return 42 from \`app.ts\` using a dedicated helper module.

## Approach
Create \`src/helper.ts\` exporting \`value()\` and import \`helper\` inside \`app.ts\` so the existing entry point returns 42.

## Files & Changes
- \`src/helper.ts\` (new): export \`value()\` returning 42.
- \`src/app.ts\`: import \`helper\` from \`src/helper.ts\` and export \`a = value()\`.

## Verification
- \`node --test test/app.test.ts\`
`;

  let workspace = '';
  const seen: string[] = [];
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('checkout_task', { repository: 'acme/widgets', number: 12 }), { stopReason: 'toolUse' }),
    async () => {
      const repo = join(workspace, 'repo');
      await mkdir(join(repo, 'src'), { recursive: true });
      await writeFile(join(repo, 'src', 'app.ts'), 'export const a = 1;\n');
      sh(repo, 'add', 'src/app.ts');
      sh(repo, 'commit', '-qm', 'chore: add src/app.ts');
      await mkdir(join(workspace, 'artifacts'), { recursive: true });
      await writeFile(join(workspace, PLAN_PATH), badPlan);
      return fauxAssistantMessage(fauxToolCall('submit_plan', {}), { stopReason: 'toolUse' });
    },
    async (c) => {
      seen.push(JSON.stringify(c.messages.at(-1)));
      assert.equal(clefCalls.length, 0, 'failed code gate skips Clef calls');
      await writeFile(join(workspace, PLAN_PATH), goodPlan);
      return fauxAssistantMessage(fauxToolCall('submit_plan', {}), { stopReason: 'toolUse' });
    },
    (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Plan v2 approved.')),
  ]);

  const models = buildModels(parseDeployment({ defaultModel: 'clef/clef', providers: { clef: { baseUrl: clefUrl, api: 'systemone', apiKeyEnv: 'QUACK_CLEF_KEY', models: { clef: { contextWindow: 8192 } } } } }));
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const judge = await judgeManifest.session!({ maxRevisions: 2, decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } }, {}, []);
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...judge, ...githubSessionExtensions({ role: 'implementer', serviceUrl: service.url, serviceToken: 'svc', gitBaseUrl: base })] },
  });
  workspace = session.workspace;
  try {
    await session.root.commit(async (tx) => { await tx.doc(Approvals, session.root.id); }, ctx);
    const run = session.submit('Plan acme/widgets#12', 'plan-judge-1', true);
    const p2 = await waitForProposal(session, 2);
    await resolveApproval(session.root, p2, { decision: 'approve', reason: 'LGTM', by: { kind: 'person', name: 'jason' } }, ctx);
    const out = await run;
    assert.equal(out.status, 'done');
    assert.match(seen[0]!, /paths_grounded/);
    assert.ok(clefCalls.length >= 4, 'Clef evaluated atomic checks on v2');
    const doc = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    const v2 = latestSealed(doc, PLAN_KIND)!;
    assert.equal(v2.version, 2);
    const verdict = v2.verdict as unknown as Verdict;
    assert.equal(verdict.passed, true);
    assert.equal(verdict.rubric, 'github.plan@1');
    assert.deepEqual(verdict.gatesFailed, []);
  } finally {
    await session.close();
  }
});

test('planRubric blocks a plan when Clef flags missing end-to-end wiring and never creates a human approval for it', async () => {
  process.env.QUACK_CLEF_KEY = 'none';
  const { base, head } = await remotes();
  const service = await fakeService(head, {}, ISSUE);
  let round = 0;
  const clefCalls: string[] = [];
  const clefUrl = await fakeClef((q) => {
    if (DEFECT_RE.test(q)) return 0.04;
    if (/wire the change end-to-end/i.test(q) && round === 1) return 0.04;
    return 0.96;
  }, clefCalls);

  const v1 = `# Add helper

## Goal
Return 42 from \`app.ts\`.

## Approach
Add a helper module.

## Files & Changes
- \`app.ts\`: export constant \`a\`.

## Verification
- \`node --test\`
`;
  const v2 = v1.replace('Add a helper module.', 'Add a helper module and wire it directly into `app.ts` entry point.');

  let workspace = '';
  const seen: string[] = [];
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('checkout_task', { repository: 'acme/widgets', number: 12 }), { stopReason: 'toolUse' }),
    async () => {
      round = 1;
      await mkdir(join(workspace, 'artifacts'), { recursive: true });
      await writeFile(join(workspace, PLAN_PATH), v1);
      return fauxAssistantMessage(fauxToolCall('submit_plan', {}), { stopReason: 'toolUse' });
    },
    async (c) => {
      seen.push(JSON.stringify(c.messages.at(-1)));
      round = 2;
      await writeFile(join(workspace, PLAN_PATH), v2);
      return fauxAssistantMessage(fauxToolCall('submit_plan', {}), { stopReason: 'toolUse' });
    },
    fauxAssistantMessage('Done.'),
  ]);

  const models = buildModels(parseDeployment({ defaultModel: 'clef/clef', providers: { clef: { baseUrl: clefUrl, api: 'systemone', apiKeyEnv: 'QUACK_CLEF_KEY', models: { clef: { contextWindow: 8192 } } } } }));
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const judge = await judgeManifest.session!({ maxRevisions: 2, decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } }, {}, []);
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...judge, ...githubSessionExtensions({ role: 'implementer', serviceUrl: service.url, serviceToken: 'svc', gitBaseUrl: base })] },
  });
  workspace = session.workspace;
  try {
    await session.root.commit(async (tx) => { await tx.doc(Approvals, session.root.id); }, ctx);
    const run = session.submit('Plan acme/widgets#12', 'plan-judge-2', true);
    const p2 = await waitForProposal(session, 2);
    assert.deepEqual((await pendingApprovals(session.root, ctx)).map((a) => (a.args as { version?: number }).version), [2], 'v1 never reached human approval');
    await resolveApproval(session.root, p2, { decision: 'approve', reason: 'LGTM', by: { kind: 'person', name: 'jason' } }, ctx);
    const out = await run;
    assert.equal(out.status, 'done');
    assert.match(seen[0]!, /end_to_end_wired/);
  } finally {
    await session.close();
  }
});
