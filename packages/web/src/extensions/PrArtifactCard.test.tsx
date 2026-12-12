import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { SealedArtifact } from '../api.ts';
import { PR_ARTIFACT_KIND, PrArtifactCard } from './PrArtifactCard.tsx';

test('PrArtifactCard renders PR metadata, rubric badges, link, commits, and diffstat', () => {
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
