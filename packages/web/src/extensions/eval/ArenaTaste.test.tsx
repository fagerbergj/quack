import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { fetchMock, useHarness } from '../../test-harness.ts';
import { AbDiffPanel } from './AbDiffPanel.tsx';
import { ArenaTab } from './ArenaTab.tsx';
import { extractArenaFocus, inferArtifactKind } from './arena-slices.ts';
import { Evals } from './Evals.tsx';
import { SuiteScorecard } from './SuitesTab.tsx';

describe('Eval Arena, Taste Profile, 3-Pillar Leaderboard & Baseline Refresh UI', () => {
  useHarness(() => ({
      'GET /apps/eval/runs': {
        runs: [
          { id: 'r1', track: 'agent', suiteId: 's-ui', name: 'ui-v1', status: 'completed', gitSha: 'a1', subject: { track: 'agent', agent: 'designer', model: { provider: 'local', modelId: 'sonnet' } }, datasetId: 'ds-ui', datasetVersion: 2, repeat: 1, isBaseline: true, createdAt: '2026-12-20T00:00:00Z' },
          { id: 'r2', track: 'agent', suiteId: 's-ui', name: 'ui-v1-b', status: 'completed', gitSha: 'a1', subject: { track: 'agent', agent: 'designer', model: { provider: 'local', modelId: 'gpt' } }, datasetId: 'ds-ui', datasetVersion: 1, repeat: 1, isBaseline: false, createdAt: '2026-12-19T00:00:00Z' },
        ],
      },
      'GET /apps/eval/suites': {
        suites: [{ id: 's-ui', name: 'UI & Mockups', track: 'agent', datasetId: 'ds-ui', datasetVersion: 'latest', defaultRepeat: 1, createdAt: '2026-12-01T00:00:00Z' }],
      },
      'GET /apps/eval/datasets': {
        datasets: [{ id: 'ds-ui', name: 'ui-ds', track: 'agent', description: '', latestVersion: 2, draftCount: 0, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z' }],
      },
      'GET /apps/eval/models': {
        models: [
          { provider: 'local', modelId: 'sonnet', contextWindow: 262144 },
          { provider: 'local', modelId: 'gpt', contextWindow: 262144 },
          { provider: 'local', modelId: 'clef', api: 'systemone', contextWindow: 16384 },
        ],
        rates: [],
      },
      'GET /agents': { agents: [] },
      'GET /workflows': { workflows: [] },
      'GET /apps/eval/arena/progress': { eligiblePairs: 4, votedPairs: 1, skippedThisSession: 0, remainingPairs: 3, exhausted: false },
      'GET /apps/eval/leaderboard': {
        track: 'agent', mode: 'latest', minVotesForRating: 5, freshOnly: false,
        freshnessSummary: { current: 1, stale: 1, missing: 0, total: 2 },
        suites: [{ suiteId: 's-ui', name: 'UI & Mockups', datasetId: 'ds-ui', latestDatasetVersion: 2 }],
        models: [
          { rank: 1, modelKey: 'local/sonnet', modelLabel: 'local/sonnet', suitesCovered: 1, totalSuites: 1, passedTrials: 10, totalTrials: 10, passRate: 1, meanScore: 0.95, medianActiveMs: 1200, costPerTaskUsd: 0.01, tokensPerActiveSec: 88, cacheHitRate: 0.84, timeoutTrials: 0, humanWins: 8, humanTies: 1, humanLosses: 1, abWinRate: 0.85, paretoCost: true, paretoSpeed: true, suites: { 's-ui': { runId: 'r1', runName: 'ui-v1', passRate: 1, meanScore: 0.95, passedTrials: 10, totalTrials: 10, medianActiveMs: 1200, freshness: 'current', evaluatedDatasetVersion: 2, latestDatasetVersion: 2 } } },
          { rank: 2, modelKey: 'local/gpt', modelLabel: 'local/gpt', suitesCovered: 1, totalSuites: 1, passedTrials: 8, totalTrials: 10, passRate: 0.8, meanScore: 0.82, medianActiveMs: 1600, costPerTaskUsd: 0.02, tokensPerActiveSec: 65, cacheHitRate: 0.65, timeoutTrials: 0, humanWins: 1, humanTies: 1, humanLosses: 1, abWinRate: 0.5, paretoCost: false, paretoSpeed: false, suites: { 's-ui': { runId: 'r2', runName: 'ui-v1-b', passRate: 0.8, meanScore: 0.82, passedTrials: 8, totalTrials: 10, medianActiveMs: 1600, freshness: 'stale', evaluatedDatasetVersion: 1, latestDatasetVersion: 2 } } },
        ],
        entries: [
          {
            modelId: 'local/sonnet', displayName: 'local/sonnet',
            correctness: { passRate: 1, meanScore: 0.95, suiteCoverage: { coveredSuites: 1, totalSuites: 1, coverageRate: 1 }, trials: 10 },
            systems: { medianActiveLatencyMs: 1200, tokensPerActiveSec: 88, cacheHitRate: 0.84, timeoutTrials: 0, timeoutRate: 0, costPerTaskUsd: 0.01 },
            preference: { rating: 1580, ratingCi: { low: 1556, high: 1604 }, voteCount: 10, provisional: false, wins: 8, ties: 1, losses: 1, winRate: 0.85, meanMargin: 0.6, ratingMethod: 'bradley-terry' },
            tasteAlignedJudge: { source: 'automated-judge', judgeModel: 'local/sonnet', judgeWinRate: 0.8, judgeVoteCount: 10, meanJudgeScore: 0.5, tasteProfileVersion: 2, tasteProfileScope: 'global', judgeRating: 1522, judgeRatingCi: null },
            pareto: { isParetoOptimal: true, dominatedBy: [] },
            freshnessSummary: { current: 1, stale: 0, missing: 0, total: 1 },
            suites: [],
          },
          {
            modelId: 'local/gpt', displayName: 'local/gpt',
            correctness: { passRate: 0.8, meanScore: 0.82, suiteCoverage: { coveredSuites: 1, totalSuites: 1, coverageRate: 1 }, trials: 10 },
            systems: { medianActiveLatencyMs: 1600, tokensPerActiveSec: 65, cacheHitRate: 0.65, timeoutTrials: 0, timeoutRate: 0, costPerTaskUsd: 0.02 },
            preference: { rating: null, ratingCi: null, voteCount: 3, provisional: true, wins: 1, ties: 1, losses: 1, winRate: 0.5, meanMargin: 0, ratingMethod: 'bradley-terry' },
            tasteAlignedJudge: null,
            pareto: { isParetoOptimal: false, dominatedBy: ['local/sonnet'] },
            freshnessSummary: { current: 0, stale: 1, missing: 0, total: 1 },
            suites: [],
          },
        ],
      },
      'POST /apps/eval/baseline/refresh': {
        jobId: 'base_1', status: 'running', mode: 'stale_and_missing', modelKeys: ['local/sonnet', 'local/gpt'], suiteIds: ['s-ui'],
        plannedCount: 1, skippedCount: 1,
        progress: { totalRuns: 1, completedRuns: 0, failedRuns: 0, runningRuns: 1, pendingRuns: 0 },
        spawnedRunIds: ['r-new-1'], spawnedMatrixIds: [], concurrency: 4, error: null, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z', completedAt: null,
      },
      'POST /apps/eval/baseline/refresh/base_1/cancel': {
        jobId: 'base_1', status: 'cancelled', mode: 'stale_and_missing', modelKeys: ['local/sonnet', 'local/gpt'], suiteIds: ['s-ui'],
        plannedCount: 1, skippedCount: 1,
        progress: { totalRuns: 1, completedRuns: 0, failedRuns: 0, runningRuns: 0, pendingRuns: 1 },
        spawnedRunIds: ['r-new-1'], spawnedMatrixIds: [], concurrency: 4, error: null, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z', completedAt: '2026-12-24T00:01:00Z',
      },
      'POST /apps/eval/arena/next': {
        pairToken: 'ap_ui_1', expiresAt: '2026-12-24T01:00:00Z', datasetId: 'ds-ui', caseId: 'UI-007',
        prompt: 'Design a calm notification settings screen.',
        exhausted: false,
        sideA: { position: 'a', artifact: { kind: 'mockup', renderModality: 'html', mediaType: 'text/html', previewUrl: '/apps/eval/arena/ap_ui_1/sides/a/preview', sourceUrl: '/apps/eval/arena/ap_ui_1/sides/a/source', content: null, modality: 'ui' } },
        sideB: { position: 'b', artifact: { kind: 'mockup', renderModality: 'html', mediaType: 'text/html', previewUrl: '/apps/eval/arena/ap_ui_1/sides/b/preview', sourceUrl: '/apps/eval/arena/ap_ui_1/sides/b/source', content: null, modality: 'ui' } },
        progress: { eligiblePairs: 4, votedPairs: 1, skippedThisSession: 0, remainingPairs: 3, exhausted: false },
      },
      'GET /apps/eval/arena/ap_ui_1/sides/a/source': { content: '<h1>Model A HTML</h1>', url: '/apps/eval/arena/ap_ui_1/sides/a/source?raw=1' },
      'GET /apps/eval/arena/ap_ui_1/sides/b/source': { content: '<h1>Model B HTML</h1>', url: '/apps/eval/arena/ap_ui_1/sides/b/source?raw=1' },
      'POST /apps/eval/arena/ap_ui_1/skip': {
        skipped: true, pairToken: 'ap_ui_1',
        progress: { eligiblePairs: 4, votedPairs: 1, skippedThisSession: 1, remainingPairs: 2, exhausted: false },
      },
      'POST /apps/eval/arena/ap_ui_1/vote': {
        preferenceId: 'pref_ui_1', score: 0.5, derivedWinner: 'b',
        sideA: { position: 'a', modelId: 'local/gpt', runId: 'r2', trialId: 't2', stats: { passed: true, rubricScore: 3.7, latencyMs: 2120, tokensPerActiveSec: 49, cacheHitRate: 0.69 } },
        sideB: { position: 'b', modelId: 'local/sonnet', runId: 'r1', trialId: 't1', stats: { passed: true, rubricScore: 4.8, latencyMs: 1470, tokensPerActiveSec: 82, cacheHitRate: 0.84 } },
        progress: { eligiblePairs: 4, votedPairs: 2, skippedThisSession: 0, remainingPairs: 2, exhausted: false },
      },
      'GET /apps/eval/taste-profile': {
        id: 'tp_4', scope: { type: 'global', suiteId: null }, version: 4, status: 'stale',
        basedOnVoteCount: 12, pendingVoteCount: 3, lastSynthesizedAt: '2026-12-23T22:00:00Z',
        guidance: 'Prefer calm UI and direct answers.',
        traits: [
          { id: 'tr_1', text: 'Calm UI over clutter', modalities: ['ui'], domains: ['ui'], pinned: true, origin: 'synthesized', importance: 'high', evidenceVoteIds: ['pref_ui_1'], createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:00:00Z' },
        ],
      },
      'GET /apps/eval/taste-profile/traits/tr_1/evidence': {
        traitId: 'tr_1',
        data: [{ id: 'pref_ui_1', datasetId: 'ds-ui', caseId: 'UI-007', leftRunId: 'r2', rightRunId: 'r1', winner: 'right', score: 0.5, why: 'One clear Save button', blind: true }],
        nextCursor: null,
      },
      'POST /apps/eval/taste-profile/traits': {
        id: 'tr_2', text: 'Lead with takeaway', modalities: ['prose'], domains: [], pinned: false, origin: 'manual', importance: 'medium', evidenceVoteIds: [], createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z',
      },
      'GET /apps/eval/agreement': {
        pairedCount: 20, humanCount: 20, llmCount: 40, observedAgreement: 0.81, expectedAgreement: 0.5, kappa: 0.62,
        confusionMatrix: { left: { left: 8, right: 1, tie: 1 }, right: { left: 1, right: 8, tie: 1 }, tie: { left: 0, right: 0, tie: 0 } },
        byJudge: {},
        tasteComparison: {
          withoutTaste: { pairedCount: 20, humanCount: 20, llmCount: 20, observedAgreement: 0.58, expectedAgreement: 0.5, kappa: 0.18, confusionMatrix: { left: { left: 5, right: 4, tie: 1 }, right: { left: 3, right: 6, tie: 1 }, tie: { left: 0, right: 0, tie: 0 } } },
          withTaste: { pairedCount: 20, humanCount: 20, llmCount: 20, observedAgreement: 0.81, expectedAgreement: 0.5, kappa: 0.62, confusionMatrix: { left: { left: 8, right: 1, tie: 1 }, right: { left: 1, right: 8, tie: 1 }, tie: { left: 0, right: 0, tie: 0 } } },
          deltaKappa: 0.44, deltaObservedAgreement: 0.23,
        },
      },
  }));

  test('renders 3-pillar leaderboard with BT rating, Provisional badge, dashed Judge signal, freshness banner, and baseline modal', async () => {
    render(<Evals rows={undefined} />);
    const table = (await screen.findAllByRole('table'))[0]!;
    expect(within(table).getByText('1580')).toBeInTheDocument();
    expect(within(table).getByText('± 24')).toBeInTheDocument();
    expect(within(table).getByText('Provisional (<5 votes)')).toBeInTheDocument();
    expect(within(table).getByText('1522')).toBeInTheDocument();

    // Freshness banner opens Re-run baseline modal, starts job, and cancels cleanly.
    expect(screen.getByText(/stale or missing suite runs/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Re-run baseline' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/1 run to start/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/1 up to date skipped/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start baseline run' }));

    const progress = await screen.findByRole('status', { name: 'Baseline refresh progress' });
    expect(within(progress).getByText(/1 planned/)).toHaveAttribute('title', '1 up to date skipped');
    fireEvent.click(within(progress).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/baseline/refresh/base_1/cancel'))).toBe(true));
  });

  test('hides stale-baseline banner when only retired (unconfigured) models have stale or missing runs', async () => {
    const prev = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const res = await prev(input, init);
      if (String(input).includes('apps/eval/leaderboard')) {
        const body = (await res.json()) as { entries: Array<Record<string, unknown>>; freshnessSummary: Record<string, number> };
        return new Response(JSON.stringify({
          ...body,
          freshnessSummary: { current: 1, stale: 0, missing: 0, total: 1 },
          entries: body.entries.map((e, i) => ({ ...e, configured: i === 0 })),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return res;
    });
    try {
      render(<Evals rows={undefined} />);
      await screen.findByText('1580');
      expect(screen.queryByText(/have stale or missing suite runs/i)).toBeNull();
    } finally {
      fetchMock.mockImplementation(prev);
    }
  });

  test('Blind Arena renders sandboxed UI iframes with synced viewport/theme/source controls and reveals stats on vote', async () => {
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Arena/ }));

    expect(await screen.findByText('Design a calm notification settings screen.')).toBeInTheDocument();
    const iframes = document.querySelectorAll('iframe');
    expect(iframes.length).toBe(2);
    expect(iframes[0]!.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframes[0]!.getAttribute('src')).toContain('/apps/eval/arena/ap_ui_1/sides/a/preview');

    // Synced Source toggle fetches token-scoped source.
    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    expect(await screen.findByText('<h1>Model A HTML</h1>')).toBeInTheDocument();
    expect(screen.getByText('<h1>Model B HTML</h1>')).toBeInTheDocument();

    // Slide toward Lean B and submit vote -> reveals identities & objective stats.
    fireEvent.change(screen.getByRole('slider', { name: /Preference between Model A and Model B/i }), { target: { value: '0.5' } });
    expect(screen.getByText('Lean B')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Submit vote/ }));
    expect(await screen.findByText(/Vote recorded/i)).toBeInTheDocument();
    expect(screen.getByText(/Model B — local\/sonnet/)).toBeInTheDocument();
    expect(screen.getByText('Your pick')).toBeInTheDocument();
  });

  test('Taste Profile tab shows version, staleness banner, trait evidence, add trait form, and Judge Alignment baseline vs taste-aligned comparison', async () => {
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Taste Profile/ }));

    expect(await screen.findByText('Profile v4')).toBeInTheDocument();
    // Scope uses a single Select dropdown (never a multi-button scope tablist) and traits use ActionMenu.
    expect(screen.getByLabelText('Profile scope')).toBeInTheDocument();
    expect(screen.queryByRole('tablist', { name: 'Profile scope' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Actions for Calm UI over clutter' })).toBeInTheDocument();
    expect(screen.getByText(/3 new Arena votes since v4/)).toBeInTheDocument();
    expect(screen.getByText('Calm UI over clutter')).toBeInTheDocument();

    // Expand anchor-vote evidence.
    fireEvent.click(screen.getByRole('button', { name: /Show evidence for Calm UI over clutter/ }));
    expect(await screen.findByText(/One clear Save button/)).toBeInTheDocument();

    // AI judge agreement disclosure shows plain-English quality verdict and baseline vs taste-aligned comparison.
    expect(screen.getByText('AI judge agreement')).toBeInTheDocument();
    expect(screen.getByText('Strong (81%)')).toBeInTheDocument();
    expect(screen.getByText('Baseline — no profile')).toBeInTheDocument();
    expect(screen.getByText('Taste-aligned — with profile')).toBeInTheDocument();
    expect(screen.getByText('0.18')).toBeInTheDocument();
    expect(screen.getByText('0.62')).toBeInTheDocument();
    expect(screen.getByText('+23 points vs baseline.')).toBeInTheDocument();
  });

  test('AbDiffPanel renders UI iframes with source toggle and skips unvoted Arena pairs with sessionKey on Next', async () => {
    render(
      <AbDiffPanel
        datasetId="ds-ui"
        baseRunId="r1"
        candRunId="r2"
        baseName="ui-v1"
        candName="ui-v1-b"
        queue={{
          kind: 'arena',
          comparisonId: 'cmp_1',
          sessionKey: 'cmp_sess_1',
          initialPair: {
            pairToken: 'ap_ui_1',
            datasetId: 'ds-ui',
            caseId: 'UI-007',
            prompt: 'Design a calm notification settings screen.',
            exhausted: false,
            sideA: { position: 'a', artifact: { kind: 'mockup', renderModality: 'html', mediaType: 'text/html', previewUrl: '/apps/eval/arena/ap_ui_1/sides/a/preview', sourceUrl: '/apps/eval/arena/ap_ui_1/sides/a/source', content: null, modality: 'ui' } },
            sideB: { position: 'b', artifact: { kind: 'mockup', renderModality: 'html', mediaType: 'text/html', previewUrl: '/apps/eval/arena/ap_ui_1/sides/b/preview', sourceUrl: '/apps/eval/arena/ap_ui_1/sides/b/source', content: null, modality: 'ui' } },
            progress: { eligiblePairs: 4, votedPairs: 1, skippedThisSession: 0, remainingPairs: 3, exhausted: false },
          },
        }}
        onClose={() => {}}
        onError={() => {}}
      />,
    );

    const iframes = document.querySelectorAll('iframe');
    expect(iframes.length).toBe(2);
    expect(iframes[0]!.getAttribute('src')).toContain('/apps/eval/arena/ap_ui_1/sides/a/preview?raw=1');

    fireEvent.click(screen.getAllByRole('button', { name: 'View source' })[0]!);
    expect(await screen.findByText('<h1>Model A HTML</h1>')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => {
      const skipCall = fetchMock.mock.calls.find(([u]) => String(u).includes('apps/eval/arena/ap_ui_1/skip'));
      expect(skipCall).toBeTruthy();
      expect((skipCall![1] as { body?: string }).body).toContain('cmp_sess_1');
      const nextCall = fetchMock.mock.calls.find(([u]) => String(u).includes('apps/eval/arena/next'));
      expect(nextCall).toBeTruthy();
      expect((nextCall![1] as { body?: string }).body).toContain('cmp_sess_1');
    });
  });

  test('Blind Arena isolates a singular identifiable difference with compact preference slider and Full card / Raw toggle', async () => {
    const contractA = JSON.stringify({
      kind: 'rest',
      title: 'Sessions API A',
      version: 1,
      intent: { purpose: 'List and inspect sessions cleanly.', nonGoals: ['No admin writes'], audience: 'web', consumers: ['web'], guarantees: ['Stable cursor paging'] },
      document: { openapi: '3.1.0', info: { title: 'Sessions', version: '1.0.0' }, paths: { '/sessions': { get: { summary: 'List sessions' } } } },
      choices: [{ id: 'c1', pointer: '/paths/~1sessions/get', decision: 'Use opaque cursor paging', why: [] }],
    });
    const contractB = JSON.stringify({
      kind: 'rest',
      title: 'Sessions API B',
      version: 1,
      intent: { purpose: 'Read sessions with search filters.', nonGoals: [], audience: 'web', consumers: ['web'], guarantees: ['Sorted by updatedAt'] },
      document: { openapi: '3.1.0', info: { title: 'Sessions', version: '1.0.0' }, paths: { '/sessions': { get: { summary: 'Search sessions' } } } },
      choices: [{ id: 'c2', pointer: '/paths/~1sessions/get', decision: 'Use Lucene query parameter', why: [] }],
    });

    // Pure focus extraction checks: apples-to-apples shared calls/topics (never quizzing correctness on differing players/verdicts).
    expect(inferArtifactKind(contractA)).toBe('contract.spec');
    const sleeperFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'sleeper.cards', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ kind: 'lineup', week: 8, summary: 'Keep starters.', starters: [{ slot: 'FLEX', action: 'start', player: { name: 'Nabers' }, why: 'Target share leads the offense.' }] }) },
      { kind: 'text', artifactKind: 'sleeper.cards', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ kind: 'lineup', week: 8, summary: 'Start Nabers.', starters: [{ slot: 'FLEX', action: 'start', player: { name: 'Nabers' }, why: 'High volume WR1 with clear projection edge over bench options.' }] }) },
    );
    expect(sleeperFocus.hasFocus).toBe(true);
    expect(sleeperFocus.topic).toContain('Same call: FLEX (Nabers)');

    const malformedContract = JSON.stringify({ kind: 'rest', document: { paths: {} }, choices: [null], intent: {} });
    expect(() => extractArenaFocus(
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: malformedContract },
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: contractB },
    )).not.toThrow();

    const emptyNewsFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'news.report', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ headline: 'AI News', sections: [] }) },
      { kind: 'text', artifactKind: 'news.report', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ headline: 'AI News 2', sections: [] }) },
    );
    expect(emptyNewsFocus.hasFocus).toBe(false);

    const sharedNewsFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'news.report', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ reportId: 'r1', title: 'Daily', summary: 'Overview A', items: [{ id: '1', title: 'Radiance 0.9 ships', url: 'https://example.com/rad-09', sourceName: 'GitHub', whyItMatters: 'Adds faster KV quantization and DFly3 support.' }] }) },
      { kind: 'text', artifactKind: 'news.report', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ reportId: 'r2', title: 'Digest', summary: 'Overview B', items: [{ id: '2', title: 'Radiance 0.9 released', url: 'https://example.com/rad-09/', sourceName: 'Docker Hub', whyItMatters: 'New release lowers VRAM usage by 18% on RDNA4 GPUs.' }] }) },
    );
    expect(sharedNewsFocus.hasFocus).toBe(true);
    expect(sharedNewsFocus.topic).toContain('Story: Radiance 0.9');

    // Real-shape doctor.report compares shared subjectId diagnosis and never leaks raw JSON fallback.
    const doctorBase = { generatedAt: '2026-12-25T00:00:00Z', overallStatus: 'degraded', counts: { checksTotal: 1, passing: 0, warning: 1, failing: 0, skipped: 0, activeSignals: 0, criticalSignals: 0, warningSignals: 0 } };
    const doctorFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'doctor.report', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ ...doctorBase, summary: 'Disk check needs attention.', results: [{ subjectType: 'check', subjectId: 'disk-free', name: 'Disk Space', outcome: 'still_failing', summary: 'Root partition at 91%.', recommendation: 'Prune dangling images.' }] }) },
      { kind: 'text', artifactKind: 'doctor.report', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ ...doctorBase, summary: 'Storage pressure detected.', results: [{ subjectType: 'check', subjectId: 'disk-free', name: 'Disk Space', outcome: 'still_failing', summary: 'Volume exceeded 90% threshold.', recommendation: 'Run docker image prune and archive old logs.' }] }) },
    );
    expect(doctorFocus.hasFocus).toBe(true);
    expect(doctorFocus.topic).toBe('Diagnosis: Disk Space');
    const longDoctorDisagree = extractArenaFocus(
      { kind: 'text', artifactKind: 'doctor.report', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ ...doctorBase, overallStatus: 'healthy', summary: 'All green. '.repeat(60), results: [] }) },
      { kind: 'text', artifactKind: 'doctor.report', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ ...doctorBase, overallStatus: 'unhealthy', summary: 'Critical error. '.repeat(60), results: [] }) },
    );
    expect(longDoctorDisagree.hasFocus).toBe(false);

    // Unrelated REST endpoints (generic get/by/id boilerplate only) must NOT pair as one Endpoint focus.
    const unrelatedEpFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ kind: 'rest', title: 'A', version: 1, intent: { purpose: 'Same purpose', nonGoals: [], audience: 'web', consumers: [], guarantees: [] }, document: { openapi: '3.1.0', paths: { '/sessions/{id}': { get: { summary: 'Get a session by id' } } } }, choices: [] }) },
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ kind: 'rest', title: 'B', version: 1, intent: { purpose: 'Same purpose', nonGoals: [], audience: 'web', consumers: [], guarantees: [] }, document: { openapi: '3.1.0', paths: { '/users/{id}': { get: { summary: 'Get a user by id' } } } }, choices: [] }) },
    );
    expect(unrelatedEpFocus.hasFocus).toBe(false);

    // Distant unrelated same-file findings are not paired, and opposing/identical review summaries return FULL_ONLY.
    const distantFinding = extractArenaFocus(
      { kind: 'text', artifactKind: 'github.review', renderModality: 'text', previewUrl: null, sourceUrl: null, content: '## Takeaway\nFix null guard.\n\n## Verdict\nrequest_changes\n\n## Findings\n- blocking: src/auth.ts:10 Missing null check on cookie.' },
      { kind: 'text', artifactKind: 'github.review', renderModality: 'text', previewUrl: null, sourceUrl: null, content: '## Takeaway\nFix SQL injection.\n\n## Verdict\nrequest_changes\n\n## Findings\n- blocking: src/auth.ts:900 Unparameterized SQL query enables injection.' },
    );
    expect(distantFinding.topic).toBe('Review summary: REQUEST_CHANGES');
    expect(extractArenaFocus(
      { kind: 'text', artifactKind: 'github.review', renderModality: 'text', previewUrl: null, sourceUrl: null, content: '## Takeaway\nShip it.\n\n## Verdict\napprove' },
      { kind: 'text', artifactKind: 'github.review', renderModality: 'text', previewUrl: null, sourceUrl: null, content: '## Takeaway\nNeeds changes.\n\n## Verdict\nrequest_changes' },
    ).hasFocus).toBe(false);
    expect(extractArenaFocus(
      { kind: 'text', artifactKind: 'github.review', renderModality: 'text', previewUrl: null, sourceUrl: null, content: '## Takeaway\nExact same summary.\n\n## Verdict\napprove' },
      { kind: 'text', artifactKind: 'github.review', renderModality: 'text', previewUrl: null, sourceUrl: null, content: '## Takeaway\nExact same summary.\n\n## Verdict\napprove' },
    ).hasFocus).toBe(false);

    // Sleeper scout/trends isolates the same player news item across models.
    const scoutFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'sleeper.cards', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ kind: 'trends', week: 12, summary: '3 items.', items: [{ kind: 'injury', source: 'AP News', player: { name: 'Deshaun Watson' }, text: 'AP reports surgery ends his season.' }] }) },
      { kind: 'text', artifactKind: 'sleeper.cards', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ kind: 'trends', week: 12, summary: '4 items.', items: [{ kind: 'injury', source: 'Team release', player: { name: 'Deshaun Watson' }, text: 'Browns confirmed Out for the year following surgery.' }] }) },
    );
    expect(scoutFocus.hasFocus).toBe(true);
    expect(scoutFocus.topic).toContain('Scout note: Deshaun Watson');

    // TypeScript contract isolates the same exported type declaration side-by-side.
    const tsFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ kind: 'typescript', title: 'Socket A', version: 1, intent: { purpose: 'Live socket', nonGoals: [], audience: 'web', consumers: [], guarantees: [] }, document: 'export type SessionFrame = { kind: "snapshot"; seq: number };', choices: [] }) },
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ kind: 'typescript', title: 'Socket B', version: 1, intent: { purpose: 'Live socket', nonGoals: [], audience: 'web', consumers: [], guarantees: [] }, document: 'export type SessionFrame = { type: "full"; cursor: string };', choices: [] }) },
    );
    expect(tsFocus.hasFocus).toBe(true);
    expect(tsFocus.topic).toBe('Type: SessionFrame');

    // Identical long markdown never fabricates a focus slice, while fuzzy shared sections compare apples-to-apples.
    const longPara = 'A'.repeat(600);
    expect(extractArenaFocus(
      { kind: 'markdown', renderModality: 'text', previewUrl: null, sourceUrl: null, content: longPara },
      { kind: 'markdown', renderModality: 'text', previewUrl: null, sourceUrl: null, content: longPara },
    ).hasFocus).toBe(false);
    const sharedSec = extractArenaFocus(
      { kind: 'markdown', renderModality: 'text', previewUrl: null, sourceUrl: null, content: `## Summary\n${'Concise summary '.repeat(40)}` },
      { kind: 'markdown', renderModality: 'text', previewUrl: null, sourceUrl: null, content: `## Executive Summary\n${'Detailed narrative '.repeat(40)}` },
    );
    expect(sharedSec.hasFocus).toBe(true);
    expect(sharedSec.topic).toContain('Same section: Summary');

    // Individual finding head-to-head when both reviews flag the same file (including >140-char finding without title duplication).
    const longOpeningA = 'Session lookup crashes when the authentication cookie is missing on concurrent reconnect requests across worker restarts and leaves the socket half-open without cleanup';
    const findingFocus = extractArenaFocus(
      {
        kind: 'text',
        artifactKind: 'github.review',
        renderModality: 'text',
        previewUrl: null,
        sourceUrl: null,
        content: `## Takeaway\nNeeds a null guard before merge.\n\n## Verdict\nrequest_changes\n\n## Findings\n- blocking: src/auth.ts:42 ${longOpeningA}. Add a null check before reading \`.id\`.`,
      },
      {
        kind: 'text',
        artifactKind: 'github.review',
        renderModality: 'text',
        previewUrl: null,
        sourceUrl: null,
        content: '## Takeaway\nFix missing session handling.\n\n## Verdict\nrequest_changes\n\n## Findings\n- blocking: src/auth.ts:44 Unhandled TypeError on unauthenticated requests when `session` is undefined. Return 401 early.',
      },
    );
    expect(findingFocus.hasFocus).toBe(true);
    expect(findingFocus.topic).toContain('Finding: src/auth.ts:42');
    expect(findingFocus.sideA?.heading).toBeUndefined();
    expect(findingFocus.sideB?.heading).toBeUndefined();
    expect(findingFocus.sideA?.markdown).toContain(longOpeningA);
    expect(findingFocus.sideA?.markdown).toContain('Add a null check before reading');
    expect(findingFocus.sideA?.markdown?.split('Session lookup crashes').length).toBe(2);
    expect(findingFocus.sideB?.markdown).toMatch(/Unhandled TypeError/);

    // High-level review summary when both models approve cleanly without a shared finding.
    const summaryFocus = extractArenaFocus(
      {
        kind: 'text',
        artifactKind: 'github.review',
        renderModality: 'text',
        previewUrl: null,
        sourceUrl: null,
        content: '## Takeaway\nClean refactor with thorough tests and zero regressions.\n\n## Verdict\napprove',
      },
      {
        kind: 'text',
        artifactKind: 'github.review',
        renderModality: 'text',
        previewUrl: null,
        sourceUrl: null,
        content: '## Takeaway\nAll edge cases are covered and the diff is small and easy to follow.\n\n## Verdict\napprove',
      },
    );
    expect(summaryFocus.hasFocus).toBe(true);
    expect(summaryFocus.topic).toBe('Review summary: APPROVE');

    // REST endpoints serving the same goal match even when paths are designed differently.
    const restGoalA = JSON.stringify({
      kind: 'rest',
      title: 'Sessions A',
      version: 1,
      intent: { purpose: 'Manage sessions', nonGoals: [], audience: 'web', consumers: [], guarantees: [] },
      document: {
        openapi: '3.1.0',
        paths: {
          '/v1/sessions/{id}/cancel': {
            post: { summary: 'Cancel an active session run', responses: { '200': { description: 'Cancelled' }, '409': { description: 'Already terminal' } } },
          },
        },
      },
      choices: [],
    });
    const restGoalB = JSON.stringify({
      kind: 'rest',
      title: 'Sessions B',
      version: 1,
      intent: { purpose: 'Manage sessions', nonGoals: [], audience: 'web', consumers: [], guarantees: [] },
      document: {
        openapi: '3.1.0',
        paths: {
          '/sessions/{key}:cancel': {
            post: { summary: 'Cancel an active session', responses: { '202': { description: 'Cancellation queued' }, '404': { description: 'Missing' } } },
          },
        },
      },
      choices: [],
    });
    const epFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: restGoalA },
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: restGoalB },
    );
    expect(epFocus.hasFocus).toBe(true);
    expect(epFocus.topic).toContain('Endpoint: POST');
    expect(epFocus.compareHint).toMatch(/endpoint/i);
    expect(epFocus.sideA?.heading).toBe('POST /v1/sessions/{id}/cancel');
    expect(epFocus.sideB?.heading).toBe('POST /sessions/{key}:cancel');

    // JSON Schema contracts fuzzy-match differently named defs for the same entity and show actual field shapes.
    const jsSchemaA = JSON.stringify({
      kind: 'json-schema',
      title: 'Durable session documents A',
      version: 1,
      intent: { purpose: 'Stored session docs A', nonGoals: [], audience: 'runtime', consumers: [], guarantees: ['Versioned envelope'] },
      document: {
        $defs: {
          'quack.artifacts': {
            type: 'object',
            description: 'Sealed artifact versions stored per session.',
            required: ['version', 'items'],
            additionalProperties: false,
            enum: ['v1', 'v2'],
            properties: {
              version: { type: 'integer' },
              items: { type: 'array' },
              a: { type: 'string' },
              b: { type: 'string' },
              c: { type: 'string' },
              d: { type: 'string' },
              e: { type: 'string' },
            },
          },
        },
      },
      choices: [],
    });
    const jsSchemaB = JSON.stringify({
      kind: 'json-schema',
      title: 'Durable session documents B',
      version: 1,
      intent: { purpose: 'Stored session docs B', nonGoals: [], audience: 'runtime', consumers: [], guarantees: ['Append-only history'] },
      document: {
        $defs: {
          ArtifactsDoc: {
            type: 'object',
            description: 'Artifacts map keyed by kind.',
            required: ['byKind'],
            properties: { byKind: { type: 'object' }, sealedAt: { type: 'string' } },
          },
        },
      },
      choices: [],
    });
    const schemaFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: jsSchemaA },
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: jsSchemaB },
    );
    expect(schemaFocus.hasFocus).toBe(true);
    expect(schemaFocus.topic).toBe('Schema: quack.artifacts');
    expect(schemaFocus.compareHint).toMatch(/field names/i);
    expect(schemaFocus.sideA?.monoHeading).toBe(true);
    expect(schemaFocus.sideA?.sections?.some((s) => s.title === 'Fields' && s.fields?.some((f) => f.name === 'version' && f.required && f.type === 'integer'))).toBe(true);
    expect(schemaFocus.sideA?.bullets?.some((b) => b.label === 'Values' && b.text.includes('v1, v2'))).toBe(true);
    expect(schemaFocus.sideA?.bullets?.some((b) => b.label === 'Strict')).toBe(true);
    expect(schemaFocus.sideB?.sections?.some((s) => s.title === 'Fields' && s.fields?.some((f) => f.name === 'byKind' && f.required))).toBe(true);

    // Cross-kind contracts without a concrete shared endpoint/type/schema fall back to full interactive contract cards (not vague high-level summaries).
    const crossKindFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: restGoalA },
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ kind: 'typescript', title: 'Socket TS', version: 1, intent: { purpose: 'Typed live frames', nonGoals: [], audience: 'web', consumers: [], guarantees: ['Ordered seq'] }, document: 'export type Frame = { seq: number };', choices: [{ id: 'c1', pointer: '', decision: 'Use discriminated union', why: [] }] }) },
    );
    expect(crossKindFocus.hasFocus).toBe(false);

    // JSON-encoded GitHub review deliveries ({ commitId, event, body, comments }) normalize to github.review instead of leaking raw JSON.
    const ghDeliveryA = JSON.stringify({
      commitId: '91a1f0683697d7aeca819e1387922b3e7096a10',
      event: 'APPROVE',
      body: 'The fix does exactly what the description promises: `treeNames` degrades only on ENOENT.\n\n1 nit inline.\n\n<details><summary>What I checked</summary>\nVerified locally.\n</details>',
      comments: [{ path: 'pr.cjs', line: 42, body: '**nit**: consider naming the helper `readTreeNames` for clarity.' }],
    });
    const ghDeliveryB = JSON.stringify({
      commitId: '91a1f0683697d7aeca819e1387922b3e7096a10',
      event: 'APPROVE',
      body: '`treeNames` now degrades only on ENOENT and rethrows all other fs errors.\n\n<details><summary>What I checked</summary>\nRead both files.\n</details>',
      comments: [{ path: 'pr.cjs', line: 44, body: '**nit**: `readTreeNames` would better describe what this helper returns.' }],
    });
    const ghFocus = extractArenaFocus(
      { kind: 'text', artifactKind: null, renderModality: 'text', previewUrl: null, sourceUrl: null, content: ghDeliveryA },
      { kind: 'text', artifactKind: null, renderModality: 'text', previewUrl: null, sourceUrl: null, content: ghDeliveryB },
    );
    expect(ghFocus.hasFocus).toBe(true);
    expect(ghFocus.topic).toBe('Finding: pr.cjs:42');
    expect(ghFocus.sideA?.markdown).not.toContain('commitId');
    expect(ghFocus.sideB?.markdown).not.toContain('commitId');

    // Bold **Not anchored to a diff line** and **Approach & scope** blocks normalize into Findings/Approach rather than staying in Takeaway.
    const ghUnanchoredA = JSON.stringify({
      commitId: 'abc123',
      event: 'REQUEST_CHANGES',
      body: 'Summary A.\n\n**Approach & scope**\n- **suggestion**: split the handler.\n\n**Not anchored to a diff line**\n- **blocking (defect)** (`src/a.ts:90`): missing guard before write.',
      comments: [],
    });
    const ghUnanchoredB = JSON.stringify({
      commitId: 'abc123',
      event: 'REQUEST_CHANGES',
      body: 'Summary B.\n\n**Not anchored to a diff line**\n- **blocking (defect)** (`src/a.ts:91`): check bounds before writing to store.',
      comments: [],
    });
    const unanchoredFocus = extractArenaFocus(
      { kind: 'text', artifactKind: null, renderModality: 'text', previewUrl: null, sourceUrl: null, content: ghUnanchoredA },
      { kind: 'text', artifactKind: null, renderModality: 'text', previewUrl: null, sourceUrl: null, content: ghUnanchoredB },
    );
    expect(unanchoredFocus.hasFocus).toBe(true);
    expect(unanchoredFocus.topic).toBe('Finding: src/a.ts:90');

    // TypeScript declaration slicing captures adjacent JSDoc without swallowing file headers or intervening helpers.
    const tsHeaderA = JSON.stringify({
      kind: 'typescript', title: 'TS A', version: 1,
      intent: { purpose: 'Types', nonGoals: [], audience: 'web', consumers: [], guarantees: [] },
      document: '/** File header */\nconst helper = 1;\n\n/** Live frame */\nexport type Frame = { seq: number; kind: "a" };',
      choices: [],
    });
    const tsHeaderB = JSON.stringify({
      kind: 'typescript', title: 'TS B', version: 1,
      intent: { purpose: 'Types', nonGoals: [], audience: 'web', consumers: [], guarantees: [] },
      document: '/** Same-line doc */ export type Frame = { seq: number; kind: "b"; ts: string };',
      choices: [],
    });
    const tsDocFocus = extractArenaFocus(
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: tsHeaderA },
      { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: null, content: tsHeaderB },
    );
    expect(tsDocFocus.hasFocus).toBe(true);
    expect(tsDocFocus.sideA?.markdown).toContain('/** Live frame */');
    expect(tsDocFocus.sideA?.markdown).not.toContain('File header');
    expect(tsDocFocus.sideA?.markdown).not.toContain('helper');
    expect(tsDocFocus.sideB?.markdown).toContain('/** Same-line doc */');

    // Arbitrary raw JSON blobs must NEVER fall into markdown "Opening takeaway" slices.
    const rawJsonFocus = extractArenaFocus(
      { kind: 'text', artifactKind: null, renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ foo: 'a'.repeat(600) }) },
      { kind: 'text', artifactKind: null, renderModality: 'text', previewUrl: null, sourceUrl: null, content: JSON.stringify({ foo: 'b'.repeat(600) }) },
    );
    expect(rawJsonFocus.hasFocus).toBe(false);

    // Serve contract.spec pair from /arena/next.
    const prevFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('apps/eval/arena/next')) {
        return new Response(JSON.stringify({
          pairToken: 'ap_contract_1',
          expiresAt: '2026-12-24T01:00:00Z',
          datasetId: 'ds-contracts',
          caseId: 'C-1',
          prompt: 'Design the Quack Sessions API contract.',
          exhausted: false,
          sideA: { position: 'a', artifact: { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: '/apps/eval/arena/ap_contract_1/sides/a/source', content: contractA, modality: 'analysis' } },
          sideB: { position: 'b', artifact: { kind: 'text', artifactKind: 'contract.spec', renderModality: 'text', previewUrl: null, sourceUrl: '/apps/eval/arena/ap_contract_1/sides/b/source', content: contractB, modality: 'analysis' } },
          progress: { eligiblePairs: 2, votedPairs: 0, skippedThisSession: 0, remainingPairs: 2, exhausted: false },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('apps/eval/arena/ap_contract_1/vote')) {
        return new Response(JSON.stringify({
          preferenceId: 'pref_c_1', score: -1, derivedWinner: 'a',
          sideA: { position: 'a', modelId: 'local/sonnet', runId: 'r1', trialId: 't1', stats: { passed: true, rubricScore: 0.95, latencyMs: 1100, tokensPerActiveSec: 90, cacheHitRate: 0.8 } },
          sideB: { position: 'b', modelId: 'local/gpt', runId: 'r2', trialId: 't2', stats: { passed: true, rubricScore: 0.85, latencyMs: 1400, tokensPerActiveSec: 70, cacheHitRate: 0.7 } },
          progress: { eligiblePairs: 2, votedPairs: 1, skippedThisSession: 0, remainingPairs: 1, exhausted: false },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return prevFetch(url, init);
    });

    render(
      <ArenaTab
        suites={[{ id: 's-contracts', name: 'contracts-core', datasetId: 'ds-contracts', datasetVersion: 1, track: 'agent', createdAt: '2026-12-24T00:00:00Z' } as never]}
        onOpenTaste={() => {}}
        onError={() => {}}
      />,
    );

    // Opens directly on the matched endpoint with human-readable suite name and compare hint (no raw ds-id, no slice bar, no raw JSON).
    expect(await screen.findByText('contracts-core')).toBeInTheDocument();
    expect(screen.getByText(/Same endpoint — compare/i)).toBeInTheDocument();
    expect(screen.getByText(/Use opaque cursor paging/)).toBeInTheDocument();
    expect(screen.getByText(/Use Lucene query parameter/)).toBeInTheDocument();
    expect(document.querySelector('pre')).toBeNull();
    expect(screen.queryByText(/gut check/i)).toBeNull();
    expect(screen.queryByText('−0.5')).toBeNull();
    expect(screen.queryByRole('group', { name: /Synced artifact slice/i })).toBeNull();

    // Raw toggle shows raw JSON on demand, Card switches back.
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
    expect(document.querySelectorAll('pre').length).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: 'Card' }));

    // Tap end button A on the slider and submit vote -> reveals immediately.
    fireEvent.click(screen.getByRole('button', { name: 'A' }));
    expect(screen.getByText('Strongly A')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Submit vote/ }));
    expect(await screen.findByText(/Vote recorded/i)).toBeInTheDocument();
    expect(screen.getByText(/Model A — local\/sonnet/)).toBeInTheDocument();
  });

  test('SuiteScorecard excludes systemone/embed models from agent coverage and separates stale vs missing models', () => {
    render(
      <SuiteScorecard
        suites={[{ id: 's-1', name: 'research-core', track: 'agent', datasetId: 'ds-1', datasetVersion: 'latest', defaultRepeat: 1, createdAt: '2026-12-01T00:00:00Z' }]}
        datasets={[{ id: 'ds-1', name: 'research', track: 'agent', description: '', latestVersion: 2, draftCount: 0, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z' }]}
        models={[
          { provider: 'local', modelId: 'model-a', contextWindow: 262144 },
          { provider: 'local', modelId: 'model-b', contextWindow: 262144 },
          { provider: 'local', modelId: 'model-c', contextWindow: 262144 },
          { provider: 'local', modelId: 'decision-clf', api: 'systemone', contextWindow: 16384 },
          { provider: 'local', modelId: 'qwen3-embed', contextWindow: 8192 },
        ]}
        runs={[
          { id: 'r-cur', track: 'agent', suiteId: 's-1', name: 'cur', status: 'completed', gitSha: 'a1', subject: { track: 'agent', agent: 'research', model: { provider: 'local', modelId: 'model-a' } }, datasetId: 'ds-1', datasetVersion: 2, repeat: 1, isBaseline: false, summary: { totalTrials: 4, completedTrials: 4, failedTrials: 0, passedTrials: 4, passRate: 1, meanScore: 0.9, medianActiveMs: 5000, p90ActiveMs: 6000, medianJudgeMs: 0, totalCostUsd: 0.01, totalRequests: 4 }, createdAt: '2026-12-02T00:00:00Z' },
          { id: 'r-stale', track: 'agent', suiteId: 's-1', name: 'old', status: 'completed', gitSha: 'a0', subject: { track: 'agent', agent: 'research', model: { provider: 'local', modelId: 'model-b' } }, datasetId: 'ds-1', datasetVersion: 1, repeat: 1, isBaseline: false, summary: { totalTrials: 4, completedTrials: 4, failedTrials: 0, passedTrials: 3, passRate: 0.75, meanScore: 0.8, medianActiveMs: 6000, p90ActiveMs: 7000, medianJudgeMs: 0, totalCostUsd: 0.01, totalRequests: 4 }, createdAt: '2026-12-01T00:00:00Z' },
          { id: 'r-sys', track: 'agent', suiteId: 's-1', name: 'sys', status: 'completed', gitSha: 'a1', subject: { track: 'agent', agent: 'research', model: { provider: 'local', modelId: 'decision-clf' } }, datasetId: 'ds-1', datasetVersion: 2, repeat: 1, isBaseline: false, summary: { totalTrials: 4, completedTrials: 4, failedTrials: 0, passedTrials: 4, passRate: 1, meanScore: 0.99, medianActiveMs: 100, p90ActiveMs: 100, medianJudgeMs: 0, totalCostUsd: 0, totalRequests: 4 }, createdAt: '2026-12-02T00:00:00Z' },
        ]}
        onOpen={() => {}}
        onRerunStale={() => {}}
      />,
    );

    // 3 hosted agent models (decision-clf systemone + qwen3-embed excluded): 1 current, 1 stale, 1 missing; best is model-a (never decision-clf).
    expect(screen.getByText('model-a')).toBeInTheDocument();
    expect(screen.getByText('1/3 models')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('1 suite has stale or missing runs');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
    // Row button enforces min-w-0 inside overflow-hidden list item so mobile pass rates never clip off-card.
    const rowBtn = screen.getByRole('button', { name: /research-core/ });
    expect(rowBtn.className).toContain('min-w-0');
    expect(rowBtn.closest('li')?.className).toContain('overflow-hidden');
  });
});
