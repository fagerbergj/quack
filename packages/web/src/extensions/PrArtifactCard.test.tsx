import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { SealedArtifact } from '../api.ts';
import { PR_ARTIFACT_KIND, PrArtifactCard } from './PrArtifactCard.tsx';

test('PrArtifactCard renders PR metadata, rubric checks disclosure, link, commits, and diffstat', () => {
  const artifact: SealedArtifact = {
    kind: PR_ARTIFACT_KIND,
    version: 1,
    hash: 'h-pr-1',
    sealedAt: 100,
    content: JSON.stringify({
      title: 'feat(cache): add TTL eviction',
      body: 'Evicts expired cache entries lazily on read.',
      repository: 'acme/widgets',
      baseRef: 'main',
      headRef: 'quack/12-add-cache-ttl',
      headSha: 'abcdef1234567890',
      commits: ['abcdef1 feat(cache): add TTL eviction'],
      diffStat: ' cache.ts | 14 ++++++++++++--\n 1 file changed, 12 insertions(+), 2 deletions(-)',
      issueNumber: 12,
      planVersion: 2,
      state: 'open',
    }),
    links: [{ label: 'Opened', url: 'https://github.com/acme/widgets/pull/42' }],
    verdict: {
      passed: true,
      checks: [
        { id: 'conventional_commits', label: 'Conventional commits', passed: true, notes: [] },
        { id: 'clean_tree', label: 'Clean working tree', passed: true, notes: [] },
      ],
    } as never,
  };

  render(<PrArtifactCard artifact={artifact} />);
  expect(screen.getByRole('heading', { name: 'feat(cache): add TTL eviction' })).toBeInTheDocument();
  expect(screen.getByText('Open PR')).toBeInTheDocument();
  expect(screen.getByText(/Closes #12/)).toBeInTheDocument();
  expect(screen.getByText(/Plan v2/)).toBeInTheDocument();
  expect(screen.getByText('quack/12-add-cache-ttl')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /GitHub/ })).toHaveAttribute('href', 'https://github.com/acme/widgets/pull/42');
  expect(screen.getByText(/Conventional commits/)).toBeInTheDocument();
  expect(screen.getByText(/Commits \(1\)/)).toBeInTheDocument();
});

test('PrArtifactCard renders @quack/judge verdicts with numeric met, pitfall weights, and skips N/A checks', () => {
  const artifact: SealedArtifact = {
    kind: PR_ARTIFACT_KIND,
    version: 2,
    hash: 'h-pr-2',
    sealedAt: 200,
    content: JSON.stringify({
      title: 'fix(auth): validate token expiry',
      body: 'Rejects expired tokens.',
      repository: 'acme/widgets',
      baseRef: 'main',
      headRef: 'quack/15-token-expiry',
      headSha: '1234567890abcdef',
      commits: ['1234567 fix(auth): validate token expiry'],
      diffStat: ' auth.ts | 4 ++--',
      state: 'open',
    }),
    verdict: {
      passed: true,
      gatesFailed: [],
      score: 1,
      checks: [
        { criterion: 'ci_and_test_integrity', id: 'no_ci_gaming', label: 'No skipped tests or weakened CI checks', weight: 'gate', met: 1, notes: [] },
        { criterion: 'scope_and_atomicity', id: 'scope_creep', label: 'Diff contains unrelated or out-of-scope edits', weight: -3, met: 0, notes: [] },
        { criterion: 'task_completion', id: 'task_fulfilled', label: 'Skipped check', weight: 3, met: null, notes: [] },
      ],
    },
  };

  render(<PrArtifactCard artifact={artifact} />);
  const toggle = screen.getByRole('button', { name: /Rubric checks/ });
  fireEvent.click(toggle);
  const list = screen.getByRole('list', { name: 'PR rubric checks' });
  expect(within(list).getByText('No skipped tests or weakened CI checks')).toBeVisible();
  expect(within(list).getByText('Diff contains unrelated or out-of-scope edits')).toBeVisible();
  expect(within(list).getAllByRole('img', { name: 'Passed' })).toHaveLength(2);
  expect(within(list).queryByText(/Skipped check/)).not.toBeInTheDocument();
});
