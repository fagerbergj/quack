import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { fetchMock, useHarness } from '../../test-harness.ts';
import type { LeaderboardSummary } from './api.ts';
import { LeaderboardTab } from './LeaderboardTab.tsx';

const LEADERBOARD: LeaderboardSummary = {
  track: 'agent',
  mode: 'latest',
  suites: [{ suiteId: 's1', name: 'Core Suite' }],
  models: [
    {
      rank: 1,
      modelKey: 'local/qwen-35b',
      modelLabel: 'local/qwen-35b',
      suitesCovered: 1,
      totalSuites: 1,
      passRate: 0.9,
      meanScore: 0.912,
      passedTrials: 9,
      totalTrials: 10,
      medianActiveMs: 12_500,
      tokensPerActiveSec: 84,
      cacheHitRate: 0.62,
      costPerTaskUsd: 0.015,
      humanWins: 3,
      humanTies: 1,
      humanLosses: 0,
      abWinRate: 0.875,
      timeoutTrials: 0,
      paretoSpeed: true,
      paretoCost: true,
      suites: {
        s1: { runId: 'r1', runName: 'qwen-latest', passRate: 0.9, meanScore: 0.912, passedTrials: 9, totalTrials: 10, medianActiveMs: 12_500 },
      },
    },
    {
      rank: 2,
      modelKey: 'local/fallback-mini',
      modelLabel: 'local/fallback-mini',
      suitesCovered: 1,
      totalSuites: 1,
      passRate: 0.6,
      meanScore: null,
      passedTrials: 6,
      totalTrials: 10,
      medianActiveMs: 25_000,
      tokensPerActiveSec: null,
      cacheHitRate: null,
      costPerTaskUsd: null,
      humanWins: 0,
      humanTies: 0,
      humanLosses: 0,
      abWinRate: null,
      timeoutTrials: 1,
      paretoSpeed: false,
      paretoCost: false,
      suites: {},
    },
  ],
};

describe('LeaderboardTab mobile rankings cards', () => {
  useHarness(() => ({
    'GET /apps/eval/leaderboard': LEADERBOARD,
  }));

  test('renders tok/s and Cache fields on mobile Model Rankings cards in parity with desktop table', async () => {
    render(<LeaderboardTab setError={vi.fn()} onOpenSuite={vi.fn()} />);

    const mobileList = await screen.findByRole('list', { name: 'Model rankings' });
    const items = within(mobileList).getAllByRole('listitem');
    expect(items).toHaveLength(2);

    const first = within(items[0]!);
    expect(first.getByText('local/qwen-35b')).toBeInTheDocument();
    expect(first.getByText('tok/s')).toBeInTheDocument();
    expect(first.getByText('84')).toBeInTheDocument();
    expect(first.getByText('Cache')).toBeInTheDocument();
    expect(first.getByText('62%')).toBeInTheDocument();
    expect(first.getByText('0.912')).toBeInTheDocument();

    const second = within(items[1]!);
    expect(second.getByText('local/fallback-mini')).toBeInTheDocument();
    expect(second.getByText('tok/s')).toBeInTheDocument();
    expect(second.getByText('Cache')).toBeInTheDocument();
    expect(second.getAllByText('—').length).toBeGreaterThanOrEqual(4);

    // Mobile rankings stay calm: no per-card Arena buttons, progress bars, or timeout/cost badge noise; only one model gets Fastest.
    expect(within(mobileList).queryByRole('button', { name: 'Arena' })).toBeNull();
    expect(within(mobileList).queryByRole('progressbar')).toBeNull();
    expect(within(mobileList).getAllByText('Fastest')).toHaveLength(1);
    expect(within(mobileList).queryByText(/timeout/i)).toBeNull();
    expect(within(mobileList).queryByText('Best $/task')).toBeNull();

    // Toggling Include retired models passes includeRetired=true to GET /apps/eval/leaderboard.
    fireEvent.click(screen.getByRole('button', { name: 'Filter leaderboard' }));
    fireEvent.click(screen.getByLabelText('Include retired models'));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('includeRetired=true'))).toBe(true);
    });
  });
});
