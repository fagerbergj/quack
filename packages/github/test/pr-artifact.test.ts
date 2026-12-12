import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { Artifacts, latestSealed, pendingApprovals } from '@quack/sdk';
import { openSession } from '@quack/session';
import {
  evaluatePrRubric, githubSessionExtensions, parsePrArtifact, PR_KIND, prDeliveryProblems, summarizePrArtifact, validatePrArtifact,
} from '../src/index.ts';
import { answerApproval, cleanup, fakeService, remotes, sh, tmp } from './fixtures.ts';

after(cleanup);

test('validatePrArtifact, evaluatePrRubric, and prDeliveryProblems enforce schema and policy constraints', () => {
  const valid = JSON.stringify({
    title: 'feat(cache): add TTL',
    body: 'Adds TTL expiration to cache entries.',
    repository: 'acme/widgets',
    baseRef: 'main',
    headRef: 'quack/12-add-cache-ttl',
    baseSha: '1111111',
    headSha: '2222222',
    commits: ['2222222 feat(cache): add TTL'],
    diffStat: ' 1 file changed',
    state: 'open',
  });
  assert.deepEqual(validatePrArtifact(valid), []);
  assert.equal(summarizePrArtifact(valid), 'feat(cache): add TTL');
  assert.equal(parsePrArtifact(valid)?.repository, 'acme/widgets');

  assert.ok(validatePrArtifact('{}').length >= 5);
  assert.deepEqual(validatePrArtifact('not json'), ['github.pr must be valid JSON']);

  const badVerdict = evaluatePrRubric({
    commitProblems: ['bad subject'],
    dirtyTree: true,
    branchProblem: 'detached',
    descriptionProblems: [],
    claimProblems: [],
  });
  assert.equal(badVerdict.passed, false);
  assert.equal(badVerdict.checks.filter((c) => !c.passed).length, 3);

  assert.deepEqual(prDeliveryProblems({ pushMode: 'on_rubric_pass', draft: true, autoLabel: ['quack:review'] }), []);
  assert.ok(prDeliveryProblems({ pushMode: 'never' }).some((p) => p.includes('pushMode')));
  assert.ok(prDeliveryProblems({ draft: 'yes' }).some((p) => p.includes('draft')));
  assert.ok(prDeliveryProblems({ autoLabel: [''] }).some((p) => p.includes('autoLabel')));
});

test('deliver with pushMode=on_rubric_pass seals github.pr with rubric verdict and auto-pushes without human gate', async () => {
  const { base, head } = await remotes();
  const issue = { owner: 'acme', repo: 'widgets', number: 12, title: 'Add cache TTL', body: 'Expire entries.', author: 'dev', state: 'open', labels: ['bug'], baseRef: 'main' };
  const service = await fakeService(head, {}, issue);
  const bare = join(fileURLToPath(base), 'acme/widgets.git');
  let workspace = '';
  const seen: string[] = [];

  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('checkout_task', { repository: 'acme/widgets', number: 12 }), { stopReason: 'toolUse' }),
    async () => {
      const repo = join(workspace, 'repo');
      await writeFile(join(repo, 'app.ts'), 'export const a = 42;\n');
      sh(repo, 'commit', '-qam', 'feat(app): set a to 42');
      await mkdir(join(workspace, 'artifacts'), { recursive: true });
      await writeFile(join(workspace, 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nUpdated constant `a` to 42.\n');
      return fauxAssistantMessage(fauxToolCall('deliver', {}), { stopReason: 'toolUse' });
    },
    (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Done.')),
  ]);

  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: {
      model: { provider: m.provider, modelId: m.id },
      extensions: [CodingTools, ...githubSessionExtensions({
        serviceUrl: service.url,
        serviceToken: 'svc',
        gitBaseUrl: base,
        prDelivery: { pushMode: 'on_rubric_pass', draft: true, autoLabel: ['quack:review'] },
      })],
    },
  });
  workspace = session.workspace;
  try {
    const res = await session.submit('Implement acme/widgets#12', 'im-auto-1', true);
    assert.equal(res.status, 'done');
    assert.deepEqual(await pendingApprovals(session.root, ctx), [], 'no human approval gate waited in on_rubric_pass mode');
    assert.equal(sh(bare, 'rev-parse', 'refs/heads/quack/12-add-cache-ttl'), sh(join(workspace, 'repo'), 'rev-parse', 'HEAD'));
    assert.equal(service.opened.length, 1);
    assert.equal((service.opened[0] as Record<string, unknown>).draft, true);
    assert.deepEqual((service.opened[0] as Record<string, unknown>).labels, ['quack:review']);

    const doc = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    const prArtifact = latestSealed(doc, PR_KIND)!;
    assert.ok(prArtifact, 'github.pr artifact sealed');
    assert.equal((prArtifact.verdict as { passed?: boolean })?.passed, true);
    assert.equal(prArtifact.links?.length, 1);
    assert.equal(prArtifact.links![0]!.label, 'Opened');
    assert.equal(prArtifact.links![0]!.url, 'https://github.com/acme/widgets/pull/13');
    const parsed = parsePrArtifact(prArtifact.content)!;
    assert.deepEqual(prArtifact.links![0]!.meta, {
      owner: 'acme',
      repo: 'widgets',
      fullRepo: 'acme/widgets',
      number: 13,
      headSha: parsed.headSha,
      headRef: 'quack/12-add-cache-ttl',
      baseRef: 'main',
      title: 'feat(app): set a to 42',
      state: 'draft',
      url: 'https://github.com/acme/widgets/pull/13',
    });
    assert.equal(parsed.title, 'feat(app): set a to 42');
    assert.equal(parsed.issueNumber, 12);
    assert.equal(parsed.prNumber, 13);
    assert.equal(parsed.prUrl, 'https://github.com/acme/widgets/pull/13');
    assert.equal(parsed.state, 'draft');
    assert.match(seen[0]!, /opened https:\/\/github\.com\/acme\/widgets\/pull\/13/);
  } finally {
    await session.close();
  }
});

test('a rejected deliver in on_approval mode does not seal a github.pr artifact', async () => {
  const { base, head } = await remotes();
  const issue = { owner: 'acme', repo: 'widgets', number: 12, title: 'Add cache TTL', body: 'Expire entries.', author: 'dev', state: 'open', labels: ['bug'], baseRef: 'main' };
  const service = await fakeService(head, {}, issue);
  let workspace = '';
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('checkout_task', { repository: 'acme/widgets', number: 12 }), { stopReason: 'toolUse' }),
    async () => {
      const repo = join(workspace, 'repo');
      await writeFile(join(repo, 'app.ts'), 'export const a = 99;\n');
      sh(repo, 'commit', '-qam', 'feat(app): set a to 99');
      await mkdir(join(workspace, 'artifacts'), { recursive: true });
      await writeFile(join(workspace, 'artifacts', 'pr.md'), '# feat(app): set a to 99\n\nUpdated constant `a` to 99.\n');
      return fauxAssistantMessage(fauxToolCall('deliver', {}), { stopReason: 'toolUse' });
    },
    fauxAssistantMessage('Stopped.'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const session = await openSession({
    dir: await tmp(),
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...githubSessionExtensions({ serviceUrl: service.url, serviceToken: 'svc', gitBaseUrl: base })] },
  });
  workspace = session.workspace;
  try {
    const run = session.submit('Implement acme/widgets#12', 'im-rej-1', true);
    await answerApproval(session, 'reject');
    await run;
    const doc = await session.harness.snapshot(Artifacts, session.root.id, ctx);
    assert.equal(latestSealed(doc, PR_KIND), undefined, 'no github.pr artifact sealed when approval is rejected');
  } finally {
    await session.close();
  }
});
