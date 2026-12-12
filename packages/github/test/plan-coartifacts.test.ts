import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { CONTRACT_KIND, contractsSessionExtensions } from '@quack/contracts';
import { manifest as judgeManifest } from '@quack/judge';
import { MOCKUP_KIND, mockupsSessionExtensions } from '@quack/mockups';
import { Approvals, Artifacts, latestSealed, resolveApproval, sealedVersions, SessionTitle } from '@quack/sdk';
import { buildModels, openSession, parseDeployment } from '@quack/session';
import { githubSessionExtensions, PLAN_APPROVED_KIND, PLAN_KIND, PLAN_PATH } from '../src/index.ts';

const dirs: string[] = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

type Msgs = { messages: Array<{ content: unknown }> };
type Step = (c: Msgs) => ReturnType<typeof fauxAssistantMessage>;
const call = (name: string, args: Record<string, unknown>): Step => () => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: 'toolUse' });
const text = (c: Msgs) => { const m = c.messages.at(-1)!.content; return typeof m === 'string' ? m : (m as Array<{ text?: string }>).map((p) => p.text ?? '').join(''); };
const jf = { kind: 'person', name: 'jf' } as const;

// The judge stub: every question passes with a yes, except defect-shaped ones, which pass on a no.
const judgeReply = (p: string) => {
  const answer = (q: string) => ({ choice: /go beyond what the issue and Goal ask for/.test(q) ? 'no' : 'yes', confidence: 1, reason: 'fine' });
  if (p.startsWith('Decision:')) return fauxAssistantMessage(JSON.stringify(answer(p)));
  if (p.startsWith('Evidence:')) return fauxAssistantMessage(JSON.stringify(Object.fromEntries([...p.matchAll(/^- (q\d+): ([\s\S]*?)\n  Options:/gm)].map(([, id, q]) => [id, answer(q)]))));
  return undefined;
};

const SPEC = {
  kind: 'json-schema',
  title: 'Budget settings file',
  version: 1,
  intent: { purpose: 'The shape of the budget settings file.', audience: 'internal', consumers: ['Budget extension'], nonGoals: [], guarantees: [] },
  document: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false, properties: { currency: { type: 'string' } } },
  choices: [
    { id: 'closed', pointer: '/additionalProperties', decision: 'The file is closed: unknown keys are rejected.', why: [{ source: 'guide', text: 'Config files fail loudly on a typo.', ref: 'json-schema#extensibility' }] },
  ],
};

const MOCKUP = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Budget Tracker</title>
  <style>body { font-family: system-ui; background: var(--color-canvas); color: var(--color-ink); }</style>
</head>
<body>
  <header data-mockup-id="header"><h1>Budget Tracker</h1></header>
  <main data-mockup-id="summary"><p>Spent $1,240 of $2,500 this month.</p></main>
</body>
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

// A planning session as the shipped bundle runs it: judge on; `deferred` marks the co-artifact extensions as the bundle defers them.
async function open(script: Step[], deferred = false) {
  const faux = fauxProvider({ models: [{ id: 'stub' }] });
  const queue = [...script];
  faux.setResponses(Array.from({ length: 80 }, () => (c: Msgs) => judgeReply(text(c)) ?? queue.shift()!(c)));
  const models = buildModels(parseDeployment({ defaultModel: 'unused/m', providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 1024 } } } } }));
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const dir = await mkdtemp(join(tmpdir(), 'quack-plan-coartifacts-'));
  dirs.push(dir);
  return openSession({
    dir,
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      extensions: [CodingTools, ...(await judgeManifest.session!({ maxRevisions: 2 }, {}, [])), ...githubSessionExtensions({ serviceUrl: 'http://127.0.0.1:1', serviceToken: 't' }), ...(deferred ? contractsSessionExtensions(undefined, { deferred: true }) : contractsSessionExtensions()), ...(deferred ? mockupsSessionExtensions({ deferred: true }) : mockupsSessionExtensions())],
    },
  });
}

type Open = Awaited<ReturnType<typeof openSession>>;

async function waitForApproval(session: Open, tool: string): Promise<string> {
  const watch = (await session.harness.watchDoc(Approvals, session.root.id, ctx))!;
  const pick = () => Object.entries(watch.value?.items ?? {}).find(([, a]) => a.tool === tool && !a.verdict && !a.withdrawn)?.[0];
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

const approve = async (session: Open, tool: string) => {
  const id = await waitForApproval(session, tool);
  assert.equal(await resolveApproval(session.root, id, { decision: 'approve', by: jf }, ctx), true);
};

const withPlanningKey = async (body: () => Promise<void>) => {
  const prev = process.env.QUACK_SESSION_KEY;
  process.env.QUACK_SESSION_KEY = 'impl:acme/widgets#10';
  try { await body(); } finally { if (prev === undefined) delete process.env.QUACK_SESSION_KEY; else process.env.QUACK_SESSION_KEY = prev; }
};

test('a plan-only session with contracts and mockups loaded submits its plan without co-artifact yield prompts', async () => {
  await withPlanningKey(async () => {
    const session = await open([call('write', { path: PLAN_PATH, content: PLAN }), call('submit_plan', {}), () => fauxAssistantMessage('Plan submitted.')], true);
    await session.root.commit(async (tx) => { await tx.doc(Approvals, session.root.id); }, ctx);
    const done = session.submit('Plan dark mode for acme/widgets#10', 'r-1', true);
    await approve(session, 'propose_plan');
    const out = await done;
    assert.equal(out.status, 'done');
    const docs = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    assert.equal(sealedVersions(docs, PLAN_KIND).length, 1);
    assert.deepEqual(sealedVersions(docs, CONTRACT_KIND), [], 'an unwritten contract is never forced on a planning session');
    assert.deepEqual(sealedVersions(docs, MOCKUP_KIND), [], 'an unwritten mockup is never forced on a planning session');
    await session.close();
  });
});

test('a planning session seals and settles a contract spec and a mockup, then submit_plan still goes through', async () => {
  await withPlanningKey(async () => {
    const session = await open([
      call('write', { path: 'artifacts/spec.json', content: JSON.stringify(SPEC, null, 2) }),
      call('submit_contract', {}),
      call('write', { path: 'artifacts/mockup.html', content: MOCKUP }),
      call('submit_mockup', {}),
      call('write', { path: PLAN_PATH, content: PLAN }),
      call('submit_plan', {}),
      () => fauxAssistantMessage('Co-artifacts approved; plan submitted.'),
    ]);
    await session.root.commit(async (tx) => { await tx.doc(Approvals, session.root.id); }, ctx);
    const done = session.submit('Plan the budget tracker with a contract and a mockup', 'r-1', true);
    await approve(session, 'propose_contract');
    await approve(session, 'propose_mockup');
    await approve(session, 'propose_plan');
    const out = await done;
    assert.equal(out.status, 'done');
    const docs = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    const spec = latestSealed(docs, CONTRACT_KIND)!;
    assert.equal(spec.version, 1);
    assert.equal((spec.verdict as { passed: boolean } | null)?.passed, true, 'the contract spec passed its judge');
    assert.equal(latestSealed(docs, MOCKUP_KIND)?.version, 1);
    assert.equal(latestSealed(docs, PLAN_KIND)?.version, 1);
    assert.equal(latestSealed(docs, PLAN_APPROVED_KIND)?.outcome, 'v1');
    await session.close();
  });
});

test('co-artifact seals in a planning session never rename it', async () => {
  await withPlanningKey(async () => {
    const session = await open([
      call('write', { path: 'artifacts/spec.json', content: JSON.stringify(SPEC, null, 2) }),
      call('submit_contract', {}),
      call('write', { path: 'artifacts/mockup.html', content: MOCKUP }),
      call('submit_mockup', {}),
      () => fauxAssistantMessage('Both co-artifacts are approved.'),
    ]);
    await session.root.commit(async (tx) => { await tx.doc(Approvals, session.root.id); }, ctx);
    const done = session.submit('Co-design the budget tracker', 'r-1', true);
    await approve(session, 'propose_contract');
    await approve(session, 'propose_mockup');
    const out = await done;
    assert.equal(out.status, 'done');
    const docs = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    assert.equal(latestSealed(docs, CONTRACT_KIND)?.version, 1);
    assert.equal(latestSealed(docs, MOCKUP_KIND)?.version, 1);
    const title = (await session.harness.snapshot(SessionTitle, session.root.id, ctx))?.title ?? undefined;
    assert.equal(title, undefined, 'the planning session keeps the title its trigger gave it');
    await session.close();
  });
});