import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { fetchMock, useHarness } from '../../test-harness.ts';
import type { LeaderboardSummary } from './api.ts';
import { LeaderboardTab } from './LeaderboardTab.tsx';
import { mkLbRow } from './test-fixtures.ts';

const LEADERBOARD: LeaderboardSummary = {
  track: 'agent', mode: 'latest', suites: [{ suiteId: 's1', name: 'Core Suite' }],
  models: [
    mkLbRow('local/qwen-35b', {
      passRate: 0.9, meanScore: 0.912, passedTrials: 9, medianActiveMs: 12_500, tokensPerActiveSec: 84,
      cacheHitRate: 0.62, costPerTaskUsd: 0.015, humanWins: 3, humanTies: 1, humanLosses: 0, abWinRate: 0.875,
      suites: { s1: { runId: 'r1', runName: 'qwen-latest', passRate: 0.9, meanScore: 0.912, passedTrials: 9, totalTrials: 10, medianActiveMs: 12_500 } },
    }),
    mkLbRow('local/fallback-mini', {
      rank: 2, passRate: 0.6, meanScore: null, passedTrials: 6, medianActiveMs: 25_000, tokensPerActiveSec: null,
      cacheHitRate: null, costPerTaskUsd: null, humanWins: 0, humanTies: 0, humanLosses: 0, abWinRate: null,
      timeoutTrials: 1, paretoSpeed: false, paretoCost: false,
    }),
  ],
};

describe('LeaderboardTab mobile rankings cards', () => {
  useHarness(() => ({ 'GET /apps/eval/leaderboard': LEADERBOARD }));

  test('renders calm mobile Model Rankings rows and reveals full metrics on expand', async () => {
    render(<LeaderboardTab setError={vi.fn()} onOpenSuite={vi.fn()} />);

    const mobileList = await screen.findByRole('list', { name: 'Model rankings' });
    const items = within(mobileList).getAllByRole('listitem');
    expect(items).toHaveLength(2);

    const first = within(items[0]!);
    expect(first.getByText('local/qwen-35b')).toBeInTheDocument();
    expect(first.getByText('90%')).toBeInTheDocument();
    expect(first.queryByText('Cache')).toBeNull();

    expect(within(mobileList).queryByRole('button', { name: 'Arena' })).toBeNull();
    expect(within(mobileList).queryByRole('progressbar')).toBeNull();
    expect(within(mobileList).queryByText(/timeout/i)).toBeNull();
    expect(within(mobileList).queryByText('Best $/task')).toBeNull();

    fireEvent.click(first.getByRole('button'));
    for (const t of ['Speed', '84 tok/s', 'Cache', '62%', '0.912']) expect(first.getByText(t)).toBeInTheDocument();

    const second = within(items[1]!);
    expect(second.getByText('local/fallback-mini')).toBeInTheDocument();
    fireEvent.click(second.getByRole('button'));
    for (const t of ['Speed', 'Cache', 'Timeouts']) expect(second.getByText(t)).toBeInTheDocument();
    expect(second.getAllByText('—').length).toBeGreaterThanOrEqual(4);

    const desktopToggle = screen.getByRole('button', { name: 'Details for local/qwen-35b' });
    expect(desktopToggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(desktopToggle);
    expect(desktopToggle).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Filter leaderboard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Include retired' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('includeRetired=true'))).toBe(true));
  });
});
