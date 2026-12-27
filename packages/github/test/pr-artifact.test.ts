import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { Artifacts, latestSealed, pendingApprovals } from '@quack/sdk';
import { evaluatePrRubric, parsePrArtifact, PR_KIND, prDeliveryProblems, summarizePrArtifact, validatePrArtifact } from '../src/index.ts';
import { answerApproval, call, cleanup, openGithubSession, sh } from './fixtures.ts';

after(cleanup);

const ISSUE = { owner: 'acme', repo: 'widgets', number: 12, title: 'Add cache TTL', body: 'Expire entries.', author: 'dev', state: 'open', labels: ['bug'], baseRef: 'main' };

test('validatePrArtifact, evaluatePrRubric, and prDeliveryProblems enforce schema and policy constraints', () => {
  const valid = JSON.stringify({
    title: 'feat(cache): add TTL', body: 'Adds TTL expiration to cache entries.', repository: 'acme/widgets',
    baseRef: 'main', headRef: 'quack/12-add-cache-ttl', baseSha: '1111111', headSha: '2222222',
    commits: ['2222222 feat(cache): add TTL'], diffStat: ' 1 file changed', state: 'open',
  });
  assert.deepEqual(validatePrArtifact(valid), []);
  assert.deepEqual([summarizePrArtifact(valid), parsePrArtifact(valid)?.repository], ['feat(cache): add TTL', 'acme/widgets']);
  assert.ok(validatePrArtifact('{}').length >= 5);
  assert.deepEqual(validatePrArtifact('not json'), ['github.pr must be valid JSON']);

  const badVerdict = evaluatePrRubric({ commitProblems: ['bad subject'], dirtyTree: true, branchProblem: 'detached', descriptionProblems: [], claimProblems: [] });
  assert.deepEqual([badVerdict.passed, badVerdict.checks.filter((c) => !c.passed).length], [false, 3]);

  assert.deepEqual(prDeliveryProblems({ pushMode: 'on_rubric_pass', draft: true, autoLabel: ['quack:review'] }), []);
  assert.ok(prDeliveryProblems({ pushMode: 'never' }).some((p) => p.includes('pushMode')));
  assert.ok(prDeliveryProblems({ draft: 'yes' }).some((p) => p.includes('draft')));
  assert.ok(prDeliveryProblems({ autoLabel: [''] }).some((p) => p.includes('autoLabel')));
});

test('deliver with pushMode=on_rubric_pass seals github.pr with rubric verdict and auto-pushes without human gate', async () => {
  const { session, service, bare, seen } = await openGithubSession({
    issue: ISSUE,
    prDelivery: { pushMode: 'on_rubric_pass', draft: true, autoLabel: ['quack:review'] },
    responses: ({ repo, workspace, seen }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      async () => {
        await writeFile(join(repo(), 'app.ts'), 'export const a = 42;\n');
        sh(repo(), 'commit', '-qam', 'feat(app): set a to 42');
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), 'artifacts', 'pr.md'), '# feat(app): set a to 42\n\nUpdated constant `a` to 42.\n');
        return call('deliver');
      },
      (c) => (seen.push(JSON.stringify(c.messages.at(-1))), fauxAssistantMessage('Done.')),
    ],
  });
  try {
    assert.equal((await session.submit('Implement acme/widgets#12', 'im-auto-1', true)).status, 'done');
    assert.deepEqual(await pendingApprovals(session.root, ctx), []);
    assert.equal(sh(bare, 'rev-parse', 'refs/heads/quack/12-add-cache-ttl'), sh(join(session.workspace, 'repo'), 'rev-parse', 'HEAD'));
    assert.deepEqual([service.opened.length, service.opened[0]?.draft, service.opened[0]?.labels], [1, true, ['quack:review']]);

    const prArtifact = latestSealed(await session.harness.snapshot(Artifacts, session.root.id, ctx), PR_KIND)!;
    assert.deepEqual([(prArtifact.verdict as { passed?: boolean })?.passed, prArtifact.links?.length, prArtifact.links![0]!.label, prArtifact.links![0]!.url], [true, 1, 'Opened', 'https://github.com/acme/widgets/pull/13']);
    const parsed = parsePrArtifact(prArtifact.content)!;
    assert.deepEqual(prArtifact.links![0]!.meta, {
      owner: 'acme', repo: 'widgets', fullRepo: 'acme/widgets', number: 13, headSha: parsed.headSha,
      headRef: 'quack/12-add-cache-ttl', baseRef: 'main', title: 'feat(app): set a to 42', state: 'draft', url: 'https://github.com/acme/widgets/pull/13',
    });
    assert.deepEqual([parsed.title, parsed.issueNumber, parsed.prNumber, parsed.prUrl, parsed.state], ['feat(app): set a to 42', 12, 13, 'https://github.com/acme/widgets/pull/13', 'draft']);
    assert.match(seen[0]!, /opened https:\/\/github\.com\/acme\/widgets\/pull\/13/);
  } finally {
    await session.close();
  }
});

test('a rejected deliver in on_approval mode does not seal a github.pr artifact', async () => {
  const { session } = await openGithubSession({
    issue: ISSUE,
    responses: ({ repo, workspace }) => [
      call('checkout_task', { repository: 'acme/widgets', number: 12 }),
      async () => {
        await writeFile(join(repo(), 'app.ts'), 'export const a = 99;\n');
        sh(repo(), 'commit', '-qam', 'feat(app): set a to 99');
        await mkdir(join(workspace(), 'artifacts'), { recursive: true });
        await writeFile(join(workspace(), 'artifacts', 'pr.md'), '# feat(app): set a to 99\n\nUpdated constant `a` to 99.\n');
        return call('deliver');
      },
      fauxAssistantMessage('Stopped.'),
    ],
  });
  try {
    const run = session.submit('Implement acme/widgets#12', 'im-rej-1', true);
    await answerApproval(session, 'reject');
    await run;
    assert.equal(latestSealed(await session.harness.snapshot(Artifacts, session.root.id, ctx), PR_KIND), undefined);
  } finally {
    await session.close();
  }
});
