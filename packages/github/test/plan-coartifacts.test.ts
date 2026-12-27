import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { CONTRACT_KIND, contractsSessionExtensions } from '@quack/contracts';
import { manifest as judgeManifest } from '@quack/judge';
import { MOCKUP_KIND, mockupsSessionExtensions } from '@quack/mockups';
import { Artifacts, latestSealed, sealedVersions, SessionTitle } from '@quack/sdk';
import { buildModels, openSession, parseDeployment } from '@quack/session';
import { githubSessionExtensions, PLAN_APPROVED_KIND, PLAN_KIND, PLAN_PATH } from '../src/index.ts';
import { answerApproval, call, cleanup, tmp } from './fixtures.ts';

after(cleanup);

type Msgs = { messages: Array<{ content: unknown }> };
type Step = (c: Msgs) => ReturnType<typeof fauxAssistantMessage>;
const stepCall = (name: string, args: Record<string, unknown> = {}): Step => () => call(name, args);
const msgText = (c: Msgs) => { const m = c.messages.at(-1)!.content; return typeof m === 'string' ? m : (m as Array<{ text?: string }>).map((p) => p.text ?? '').join(''); };

const judgeReply = (prompt: string) => {
  const evalOne = (q: string) => ({ choice: /go beyond what the issue and Goal ask for/.test(q) ? 'no' : 'yes', confidence: 1, reason: 'fine' });
  if (prompt.startsWith('Decision:')) return fauxAssistantMessage(JSON.stringify(evalOne(prompt)));
  if (prompt.startsWith('Evidence:')) return fauxAssistantMessage(JSON.stringify(Object.fromEntries([...prompt.matchAll(/^- (q\d+): ([\s\S]*?)\n  Options:/gm)].map(([, id, q]) => [id, evalOne(q!)]))));
  return undefined;
};

const SPEC = {
  kind: 'json-schema', title: 'Budget settings file', version: 1,
  intent: { purpose: 'The shape of the budget settings file.', audience: 'internal', consumers: ['Budget extension'], nonGoals: [], guarantees: [] },
  document: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false, properties: { currency: { type: 'string' } } },
  choices: [{ id: 'closed', pointer: '/additionalProperties', decision: 'The file is closed: unknown keys are rejected.', why: [{ source: 'guide', text: 'Config files fail loudly on a typo.', ref: 'json-schema#extensibility' }] }],
};

const MOCKUP = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Budget Tracker</title><style>body { font-family: system-ui; background: var(--color-canvas); color: var(--color-ink); }</style></head>
<body><header data-mockup-id="header"><h1>Budget Tracker</h1></header><main data-mockup-id="summary"><p>Spent $1,240 of $2,500 this month.</p></main></body>
</html>`;

const PLAN = `# Add dark mode toggle

## Goal
Let users switch between light and dark themes from Settings.

## Approach
Persist the theme preference in localStorage and apply \`data-theme\` on \`<html>\`; the toggle reuses the existing Settings segmented control.

## Files & Changes
- \`packages/web/src/Settings.tsx\`: add the theme segmented control.

## Verification
- \`npm -w @quack/web test -- --run src/Settings.test.tsx\`
`;

async function runPlanning(script: Step[], prompt: string, toolsToApprove: string[], deferred = false) {
  const prev = process.env.QUACK_SESSION_KEY;
  process.env.QUACK_SESSION_KEY = 'impl:acme/widgets#10';
  const faux = fauxProvider({ models: [{ id: 'stub' }] });
  const queue = [...script];
  faux.setResponses(Array.from({ length: 80 }, () => (c: Msgs) => judgeReply(msgText(c)) ?? queue.shift()!(c)));
  const models = buildModels(parseDeployment({ defaultModel: 'unused/m', providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 1024 } } } } }));
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      extensions: [
        CodingTools,
        ...(await judgeManifest.session!({ maxRevisions: 2 }, {}, [])),
        ...githubSessionExtensions({ serviceUrl: 'http://127.0.0.1:1', serviceToken: 't' }),
        ...(deferred ? contractsSessionExtensions(undefined, { deferred: true }) : contractsSessionExtensions()),
        ...(deferred ? mockupsSessionExtensions({ deferred: true }) : mockupsSessionExtensions()),
      ],
    },
  });
  try {
    const done = session.submit(prompt, 'r-1', true);
    for (const tool of toolsToApprove) {
      await answerApproval(session, 'approve', { match: (a) => a.tool === tool, by: 'jf' });
    }
    const out = await done;
    const docs = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    const title = (await session.harness.snapshot(SessionTitle, session.root.id, ctx))?.title ?? undefined;
    return { out, docs, title };
  } finally {
    await session.close();
    if (prev === undefined) delete process.env.QUACK_SESSION_KEY;
    else process.env.QUACK_SESSION_KEY = prev;
  }
}

test('a plan-only session with contracts and mockups loaded submits its plan without co-artifact yield prompts', async () => {
  const { out, docs } = await runPlanning(
    [stepCall('write', { path: PLAN_PATH, content: PLAN }), stepCall('submit_plan'), () => fauxAssistantMessage('Plan submitted.')],
    'Plan dark mode for acme/widgets#10',
    ['propose_plan'],
    true,
  );
  assert.equal(out.status, 'done');
  assert.equal(sealedVersions(docs, PLAN_KIND).length, 1);
  assert.deepEqual(sealedVersions(docs, CONTRACT_KIND), []);
  assert.deepEqual(sealedVersions(docs, MOCKUP_KIND), []);
});

test('a planning session seals and settles a contract spec and a mockup, then submit_plan still goes through', async () => {
  const { out, docs } = await runPlanning(
    [
      stepCall('write', { path: 'artifacts/spec.json', content: JSON.stringify(SPEC, null, 2) }),
      stepCall('submit_contract'),
      stepCall('write', { path: 'artifacts/mockup.html', content: MOCKUP }),
      stepCall('submit_mockup'),
      stepCall('write', { path: PLAN_PATH, content: PLAN }),
      stepCall('submit_plan'),
      () => fauxAssistantMessage('Co-artifacts approved; plan submitted.'),
    ],
    'Plan the budget tracker with a contract and a mockup',
    ['propose_contract', 'propose_mockup', 'propose_plan'],
  );
  assert.equal(out.status, 'done');
  const spec = latestSealed(docs, CONTRACT_KIND)!;
  assert.deepEqual([spec.version, (spec.verdict as { passed: boolean } | null)?.passed, latestSealed(docs, MOCKUP_KIND)?.version, latestSealed(docs, PLAN_KIND)?.version, latestSealed(docs, PLAN_APPROVED_KIND)?.outcome], [1, true, 1, 1, 'v1']);
});

test('co-artifact seals in a planning session never rename it', async () => {
  const { out, docs, title } = await runPlanning(
    [
      stepCall('write', { path: 'artifacts/spec.json', content: JSON.stringify(SPEC, null, 2) }),
      stepCall('submit_contract'),
      stepCall('write', { path: 'artifacts/mockup.html', content: MOCKUP }),
      stepCall('submit_mockup'),
      () => fauxAssistantMessage('Both co-artifacts are approved.'),
    ],
    'Co-design the budget tracker',
    ['propose_contract', 'propose_mockup'],
  );
  assert.deepEqual([out.status, latestSealed(docs, CONTRACT_KIND)?.version, latestSealed(docs, MOCKUP_KIND)?.version, title], ['done', 1, 1, undefined]);
});
