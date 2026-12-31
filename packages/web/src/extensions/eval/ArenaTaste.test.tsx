import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { fetchMock, jsonRes, routes, useHarness } from '../../test-harness.ts';
import { AbDiffPanel } from './AbDiffPanel.tsx';
import { ArenaTab } from './ArenaTab.tsx';
import { extractArenaFocus, inferArtifactKind } from './arena-slices.ts';
import { Evals } from './Evals.tsx';
import { SuiteScorecard } from './SuitesTab.tsx';
import { mkAgreement, mkArt, mkContract, mkDataset, mkLbEntry, mkLbRow, mkRun, mkSuite, mkSummary } from './test-fixtures.ts';

const UI_PAIR = {
  pairToken: 'ap_ui_1', expiresAt: '2026-12-24T01:00:00Z', datasetId: 'ds-ui', caseId: 'UI-007',
  prompt: 'Design a calm notification settings screen.', exhausted: false,
  sideA: { position: 'a' as const, artifact: mkArt(null, { kind: 'mockup', renderModality: 'html', mediaType: 'text/html', previewUrl: '/apps/eval/arena/ap_ui_1/sides/a/preview', sourceUrl: '/apps/eval/arena/ap_ui_1/sides/a/source', modality: 'ui' }) },
  sideB: { position: 'b' as const, artifact: mkArt(null, { kind: 'mockup', renderModality: 'html', mediaType: 'text/html', previewUrl: '/apps/eval/arena/ap_ui_1/sides/b/preview', sourceUrl: '/apps/eval/arena/ap_ui_1/sides/b/source', modality: 'ui' }) },
  progress: { eligiblePairs: 4, votedPairs: 1, skippedThisSession: 0, remainingPairs: 3, exhausted: false },
};

const BASE_LB = {
  track: 'agent', mode: 'latest', minVotesForRating: 5, freshOnly: false,
  freshnessSummary: { current: 1, stale: 1, missing: 0, total: 2 },
  suites: [{ suiteId: 's-ui', name: 'UI & Mockups', datasetId: 'ds-ui', latestDatasetVersion: 2 }],
  models: [
    mkLbRow('local/sonnet', { suites: { 's-ui': { runId: 'r1', runName: 'ui-v1', passRate: 1, meanScore: 0.95, passedTrials: 10, totalTrials: 10, medianActiveMs: 1200, freshness: 'current', evaluatedDatasetVersion: 2, latestDatasetVersion: 2 } } }),
    mkLbRow('local/gpt', { rank: 2, passedTrials: 8, passRate: 0.8, meanScore: 0.82, medianActiveMs: 1600, costPerTaskUsd: 0.02, tokensPerActiveSec: 65, cacheHitRate: 0.65, humanWins: 1, abWinRate: 0.5, paretoCost: false, paretoSpeed: false, suites: { 's-ui': { runId: 'r2', runName: 'ui-v1-b', passRate: 0.8, meanScore: 0.82, passedTrials: 8, totalTrials: 10, medianActiveMs: 1600, freshness: 'stale', evaluatedDatasetVersion: 1, latestDatasetVersion: 2 } } }),
  ],
  entries: [
    mkLbEntry('local/sonnet', { tasteAlignedJudge: { source: 'automated-judge', judgeModel: 'local/sonnet', judgeWinRate: 0.8, judgeVoteCount: 10, meanJudgeScore: 0.5, tasteProfileVersion: 2, tasteProfileScope: 'global', judgeRating: 1522, judgeRatingCi: null } }),
    mkLbEntry('local/gpt', {
      correctness: { passRate: 0.8, meanScore: 0.82, suiteCoverage: { coveredSuites: 1, totalSuites: 1, coverageRate: 1 }, trials: 10 },
      systems: { medianActiveLatencyMs: 1600, tokensPerActiveSec: 65, cacheHitRate: 0.65, timeoutTrials: 0, timeoutRate: 0, costPerTaskUsd: 0.02 },
      preference: { rating: null, ratingCi: null, voteCount: 3, provisional: true, wins: 1, ties: 1, losses: 1, winRate: 0.5, meanMargin: 0, ratingMethod: 'bradley-terry' },
      pareto: { isParetoOptimal: false, dominatedBy: ['local/sonnet'] },
      freshnessSummary: { current: 0, stale: 1, missing: 0, total: 1 },
    }),
  ],
};

describe('Eval Arena, Taste Profile, 3-Pillar Leaderboard & Baseline Refresh UI', () => {
  useHarness(() => ({
    'GET /apps/eval/runs': {
      runs: [
        mkRun('r1', { track: 'agent', suiteId: 's-ui', name: 'ui-v1', datasetId: 'ds-ui', datasetVersion: 2, isBaseline: true, subject: { track: 'agent', agent: 'designer', model: { provider: 'local', modelId: 'sonnet' } } }),
        mkRun('r2', { track: 'agent', suiteId: 's-ui', name: 'ui-v1-b', datasetId: 'ds-ui', datasetVersion: 1, subject: { track: 'agent', agent: 'designer', model: { provider: 'local', modelId: 'gpt' } } }),
      ],
    },
    'GET /apps/eval/suites': { suites: [mkSuite('s-ui', 'UI & Mockups', { datasetId: 'ds-ui' })] },
    'GET /apps/eval/datasets': { datasets: [mkDataset('ds-ui', 'ui-ds', { latestVersion: 2 })] },
    'GET /apps/eval/models': {
      models: [
        { provider: 'local', modelId: 'sonnet', contextWindow: 262144 },
        { provider: 'local', modelId: 'gpt', contextWindow: 262144 },
        { provider: 'local', modelId: 'clef', api: 'systemone', contextWindow: 16384 },
        { provider: 'local', modelId: 'decider-oa', api: 'openai-decisions', contextWindow: 16384 },
        { provider: 'local', modelId: 'decider-llama', api: 'llama-cpp-classify', contextWindow: 16384 },
        { provider: 'local', modelId: 'decider-pi', api: 'pi-decision', contextWindow: 16384 },
      ],
      rates: [],
    },
    'GET /agents': { agents: [] },
    'GET /workflows': { workflows: [] },
    'GET /apps/eval/arena/progress': UI_PAIR.progress,
    'GET /apps/eval/leaderboard': BASE_LB,
    'POST /apps/eval/baseline/refresh': { jobId: 'base_1', status: 'running', mode: 'stale_and_missing', modelKeys: ['local/sonnet', 'local/gpt'], suiteIds: ['s-ui'], plannedCount: 1, skippedCount: 1, progress: { totalRuns: 1, completedRuns: 0, failedRuns: 0, runningRuns: 1, pendingRuns: 0 }, spawnedRunIds: ['r-new-1'], spawnedMatrixIds: [], concurrency: 4, error: null, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z', completedAt: null },
    'POST /apps/eval/baseline/refresh/base_1/cancel': { jobId: 'base_1', status: 'cancelled', mode: 'stale_and_missing', modelKeys: ['local/sonnet', 'local/gpt'], suiteIds: ['s-ui'], plannedCount: 1, skippedCount: 1, progress: { totalRuns: 1, completedRuns: 0, failedRuns: 0, runningRuns: 0, pendingRuns: 1 }, spawnedRunIds: ['r-new-1'], spawnedMatrixIds: [], concurrency: 4, error: null, createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z', completedAt: '2026-12-24T00:01:00Z' },
    'POST /apps/eval/arena/next': UI_PAIR,
    'GET /apps/eval/arena/ap_ui_1/sides/a/source': { content: '<h1>Model A HTML</h1>', url: '/apps/eval/arena/ap_ui_1/sides/a/source?raw=1' },
    'GET /apps/eval/arena/ap_ui_1/sides/b/source': { content: '<h1>Model B HTML</h1>', url: '/apps/eval/arena/ap_ui_1/sides/b/source?raw=1' },
    'POST /apps/eval/arena/ap_ui_1/skip': { skipped: true, pairToken: 'ap_ui_1', progress: { eligiblePairs: 4, votedPairs: 1, skippedThisSession: 1, remainingPairs: 2, exhausted: false } },
    'POST /apps/eval/arena/ap_ui_1/vote': {
      preferenceId: 'pref_ui_1', score: 0.5, derivedWinner: 'b',
      sideA: { position: 'a', modelId: 'local/gpt', runId: 'r2', trialId: 't2', stats: { passed: true, rubricScore: 3.7, latencyMs: 2120, tokensPerActiveSec: 49, cacheHitRate: 0.69 } },
      sideB: { position: 'b', modelId: 'local/sonnet', runId: 'r1', trialId: 't1', stats: { passed: true, rubricScore: 4.8, latencyMs: 1470, tokensPerActiveSec: 82, cacheHitRate: 0.84 } },
      progress: { eligiblePairs: 4, votedPairs: 2, skippedThisSession: 0, remainingPairs: 2, exhausted: false },
    },
    'GET /apps/eval/taste-profile': {
      id: 'tp_4', scope: { type: 'global', suiteId: null }, version: 4, status: 'stale', basedOnVoteCount: 12, pendingVoteCount: 3, lastSynthesizedAt: '2026-12-23T22:00:00Z', guidance: 'Prefer calm UI and direct answers.',
      traits: [{ id: 'tr_1', text: 'Calm UI over clutter', modalities: ['ui'], domains: ['ui'], pinned: true, origin: 'synthesized', importance: 'high', evidenceVoteIds: ['pref_ui_1'], createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:00:00Z' }],
    },
    'GET /apps/eval/taste-profile/traits/tr_1/evidence': {
      traitId: 'tr_1', nextCursor: null,
      data: [{ id: 'pref_ui_1', datasetId: 'ds-ui', caseId: 'UI-007', leftRunId: 'r2', rightRunId: 'r1', winner: 'right', score: 0.5, why: 'One clear Save button', tags: ['Less clutter', 'Better layout'], blind: true }],
    },
    'POST /apps/eval/taste-profile/traits': { id: 'tr_2', text: 'Lead with takeaway', modalities: ['prose'], domains: [], pinned: false, origin: 'manual', importance: 'medium', evidenceVoteIds: [], createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z' },
    'POST /apps/eval/agreement/check': { id: 'abjob_1', jobId: 'abjob_1', status: 'completed', judgeModel: 'local/clef + local/sonnet', progress: { total: 1, completed: 1, evaluated: 1, skipped: 0, errors: 0 } },
    'GET /apps/eval/ab/jobs/abjob_1': { id: 'abjob_1', jobId: 'abjob_1', status: 'completed', judgeModel: 'local/clef + local/sonnet', progress: { total: 1, completed: 1, evaluated: 1, skipped: 0, errors: 0 } },
    'GET /apps/eval/agreement': mkAgreement({
      pairedCount: 20, humanCount: 20, llmCount: 40, observedAgreement: 0.81, expectedAgreement: 0.5, kappa: 0.62,
      judges: [{
        judgeModel: 'local/clef + local/sonnet', judgeKind: 'classifier',
        metrics: mkAgreement({ pairedCount: 20, humanCount: 20, llmCount: 20, observedAgreement: 0.81, expectedAgreement: 0.5, kappa: 0.62 }),
        withTaste: mkAgreement({ pairedCount: 20, humanCount: 20, llmCount: 20, observedAgreement: 0.81, expectedAgreement: 0.5, kappa: 0.62 }),
        gradedAlignment: { n: 20, meanAbsoluteDifference: 0.2, meanSignedDifference: 0, correlation: 0.8, withinDeadZoneRate: 0.8 },
      }],
      byModality: [
        { modality: 'ui', metrics: mkAgreement({ pairedCount: 12, humanCount: 12, llmCount: 12, observedAgreement: 0.75, expectedAgreement: 0.5, kappa: 0.5 }), gradedAlignment: { n: 12, meanAbsoluteDifference: 0.25, meanSignedDifference: 0, correlation: 0.7, withinDeadZoneRate: 0.75 } },
        { modality: 'code', metrics: mkAgreement({ pairedCount: 8, humanCount: 8, llmCount: 8, observedAgreement: 0.9, expectedAgreement: 0.5, kappa: 0.8 }), gradedAlignment: { n: 8, meanAbsoluteDifference: 0.1, meanSignedDifference: 0, correlation: 0.9, withinDeadZoneRate: 0.9 } },
      ],
      disagreements: [
        {
          caseId: 'UI-009', caseTitle: 'Settings notification drawer', datasetId: 'ds-ui', modality: 'ui',
          judgeModel: 'local/clef + local/sonnet', leftModel: 'local/sonnet', rightModel: 'local/gpt',
          humanWinner: 'left', judgeWinner: 'right', humanWhy: 'Too many badges on right', judgeReason: 'Right had more detail', tasteProfileVersion: 4,
        },
        {
          caseId: 'CODE-002', caseTitle: 'Retry timer race fix', datasetId: 'ds-code', modality: 'code',
          judgeModel: 'local/clef + local/sonnet', leftModel: 'local/sonnet', rightModel: 'local/gpt',
          humanWinner: 'right', judgeWinner: 'left', humanWhy: 'Caught missing cleanup guard', judgeReason: 'Left had shorter diff', tasteProfileVersion: 4,
        },
      ],
      tasteComparison: {
        withoutTaste: mkAgreement({ pairedCount: 20, humanCount: 20, llmCount: 20, observedAgreement: 0.58, expectedAgreement: 0.5, kappa: 0.18 }),
        withTaste: mkAgreement({ pairedCount: 20, humanCount: 20, llmCount: 20, observedAgreement: 0.81, expectedAgreement: 0.5, kappa: 0.62 }),
        deltaKappa: 0.44, deltaObservedAgreement: 0.23,
      },
    }),
  }));

  test('renders 3-pillar leaderboard with BT rating, Provisional badge, dashed Judge signal, freshness banner, and baseline modal', async () => {
    render(<Evals rows={undefined} />);
    const table = (await screen.findAllByRole('table'))[0]!;
    for (const t of ['1580', '± 24', 'Provisional (<5 votes)', '1522']) expect(within(table).getByText(t)).toBeInTheDocument();

    expect(screen.getByText(/stale or missing suite runs/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Re-run baseline' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('local/sonnet')).toBeInTheDocument();
    expect(within(dialog).getByText('local/gpt')).toBeInTheDocument();
    for (const excluded of ['local/clef', 'local/decider-oa', 'local/decider-llama', 'local/decider-pi']) {
      expect(within(dialog).queryByText(excluded)).toBeNull();
    }
    expect(within(dialog).getByText(/1 run to start/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/1 up to date skipped/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start baseline run' }));

    const progress = await screen.findByRole('status', { name: 'Baseline refresh progress' });
    expect(within(progress).getByText(/1 planned/)).toHaveAttribute('title', '1 up to date skipped');
    fireEvent.click(within(progress).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/baseline/refresh/base_1/cancel'))).toBe(true));
  });

  test('hides stale-baseline banner when only retired (unconfigured) models have stale or missing runs', async () => {
    routes['GET /apps/eval/leaderboard'] = {
      ...BASE_LB,
      freshnessSummary: { current: 1, stale: 0, missing: 0, total: 1 },
      entries: BASE_LB.entries.map((e, i) => ({ ...e, configured: i === 0 })),
    };
    render(<Evals rows={undefined} />);
    await screen.findByText('1580');
    expect(screen.queryByText(/have stale or missing suite runs/i)).toBeNull();
  });

  test('Blind Arena renders sandboxed UI iframes with synced viewport/theme/source controls and reveals stats on vote', async () => {
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Arena/ }));

    expect(await screen.findByText('Design a calm notification settings screen.')).toBeInTheDocument();
    const iframes = document.querySelectorAll('iframe');
    expect(iframes.length).toBe(2);
    expect(iframes[0]!.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframes[0]!.getAttribute('src')).toContain('/apps/eval/arena/ap_ui_1/sides/a/preview');

    fireEvent.click(screen.getByRole('button', { name: 'Source' }));
    expect(await screen.findByText('<h1>Model A HTML</h1>')).toBeInTheDocument();
    expect(screen.getByText('<h1>Model B HTML</h1>')).toBeInTheDocument();

    // 1-tap UI reason chips render directly in the vote bar without opening Note and submit in tags.
    const quickReasons = screen.getByRole('group', { name: 'Quick reasons' });
    expect(screen.queryByLabelText('Why did you prefer this output?')).toBeNull();
    const layoutChip = within(quickReasons).getByRole('button', { name: 'Better layout' });
    const clutterChip = within(quickReasons).getByRole('button', { name: 'Less clutter' });
    expect(within(quickReasons).queryByRole('button', { name: 'Caught real defect' })).toBeNull();
    fireEvent.click(layoutChip);
    fireEvent.click(clutterChip);
    expect(layoutChip).toHaveAttribute('aria-pressed', 'true');

    fireEvent.change(screen.getByRole('slider', { name: /Preference between Model A and Model B/i }), { target: { value: '0.5' } });
    expect(screen.getByText('Lean B')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Submit vote/ }));
    expect(await screen.findByText(/Vote recorded/i)).toBeInTheDocument();
    const voteCall = fetchMock.mock.calls.find(([u]) => String(u).includes('apps/eval/arena/ap_ui_1/vote'));
    expect(voteCall).toBeDefined();
    expect(JSON.parse(String((voteCall?.[1] as { body?: string })?.body ?? '{}')).tags).toEqual(['Better layout', 'Less clutter']);
    expect(screen.getByText(/Model B — local\/sonnet/)).toBeInTheDocument();
    expect(screen.getByText('Your pick')).toBeInTheDocument();
  });

  test('Taste Profile tab shows Constitution, hides pin jargon, defaults judge alignment to local/clef, and tests alignment against human votes', async () => {
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: /^Taste$/ }));

    expect(await screen.findByText('v4')).toBeInTheDocument();
    expect(screen.getByLabelText('Profile scope')).toBeInTheDocument();
    expect(screen.queryByRole('tablist', { name: 'Profile scope' })).toBeNull();
    expect(screen.getByText('Prefer calm UI and direct answers.')).toBeInTheDocument();
    expect(screen.getByText('Calm UI over clutter')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Calm UI over clutter' }));
    expect(screen.queryByText(/Pin preference/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Show evidence for Calm UI over clutter/ }));
    expect(await screen.findByText(/One clear Save button/)).toBeInTheDocument();
    expect(screen.getByText('Less clutter, Better layout')).toBeInTheDocument();

    const judgeSelect = screen.getByLabelText('Judge') as HTMLSelectElement;
    expect(judgeSelect.value).toBe('clef');
    expect(screen.getByRole('option', { name: /Clef \(local\/clef\)/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'local/clef' })).toBeNull();

    for (const t of ['Judge alignment', 'Ready (81%)', 'Baseline', '+23 pts vs baseline']) {
      expect(screen.getByText(t)).toBeInTheDocument();
    }
    expect(screen.getAllByText('With Constitution').length).toBeGreaterThan(0);

    // Per-modality alignment strip shows % + pair count and filters disagreement cards.
    const modalityGroup = screen.getByRole('group', { name: 'Alignment by modality' });
    const uiChip = within(modalityGroup).getByRole('button', { name: /UI.*75%.*12 pairs/ });
    const codeChip = within(modalityGroup).getByRole('button', { name: /Code.*90%.*8 pairs/ });
    expect(uiChip).toBeInTheDocument();
    expect(codeChip).toBeInTheDocument();

    const list = screen.getByRole('list', { name: 'Judge disagreements' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getByText('Settings notification drawer')).toBeInTheDocument();
    expect(within(list).getByText('Retry timer race fix')).toBeInTheDocument();
    expect(within(list).getByText(/Too many badges on right/)).toBeInTheDocument();
    expect(within(list).getByText('Right had more detail')).toBeInTheDocument();

    // Filter disagreements to UI modality only.
    fireEvent.click(uiChip);
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).queryByText('Retry timer race fix')).toBeNull();

    // + Add rule opens pre-filled composer with modality pre-selected and saves via createTasteTrait.
    const uiCard = within(list).getAllByRole('listitem')[0]!;
    fireEvent.click(within(uiCard).getByRole('button', { name: '+ Add rule' }));
    const ruleInput = within(uiCard).getByLabelText('Preference rule') as HTMLTextAreaElement;
    const modSelect = within(uiCard).getByLabelText('Rule modality') as HTMLSelectElement;
    expect(ruleInput.value).toBe('Too many badges on right');
    expect(modSelect.value).toBe('ui');
    fireEvent.change(ruleInput, { target: { value: 'Avoid badge clutter on UI cards' } });
    fireEvent.click(within(uiCard).getByRole('button', { name: 'Save rule' }));
    await waitFor(() => {
      const traitCall = fetchMock.mock.calls.find(([u, init]) => String(u).includes('apps/eval/taste-profile/traits') && init?.method === 'POST');
      expect(traitCall).toBeDefined();
      expect(JSON.parse(String((traitCall?.[1] as { body?: string })?.body ?? '{}'))).toEqual({
        text: 'Avoid badge clutter on UI cards',
        modalities: ['ui'],
        importance: 'high',
        scope: { type: 'global', suiteId: null },
      });
    });
    expect(await within(uiCard).findByText('Rule added')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Test alignment' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u]) => String(u).includes('apps/eval/agreement/check'));
      expect(call).toBeDefined();
      const body = JSON.parse(String((call?.[1] as { body?: string })?.body ?? '{}'));
      expect(body.decisionModel).toEqual({ kind: 'classifier', modelId: 'local/clef' });
      expect(body.judge).toEqual({ kind: 'llm', modelId: 'local/sonnet' });
      expect(body.tasteProfile).toEqual({ scope: 'global', suiteId: null });
    });
  });

  test('AbDiffPanel renders UI iframes with source toggle and skips unvoted Arena pairs with sessionKey on Next', async () => {
    render(
      <AbDiffPanel
        datasetId="ds-ui" baseRunId="r1" candRunId="r2" baseName="ui-v1" candName="ui-v1-b"
        queue={{ kind: 'arena', comparisonId: 'cmp_1', sessionKey: 'cmp_sess_1', initialPair: UI_PAIR }}
        onClose={() => {}} onError={() => {}}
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
      const nextCall = fetchMock.mock.calls.find(([u]) => String(u).includes('apps/eval/arena/next'));
      expect((skipCall?.[1] as { body?: string })?.body).toContain('cmp_sess_1');
      expect((nextCall?.[1] as { body?: string })?.body).toContain('cmp_sess_1');
    });
  });

  test('Blind Arena isolates a singular identifiable difference with compact preference slider and Full card / Raw toggle', async () => {
    const focusOf = (a: string, b: string, artifactKind: string | null = null, kind: 'text' | 'markdown' = 'text') =>
      extractArenaFocus(mkArt(a, { artifactKind, kind }), mkArt(b, { artifactKind, kind }));

    const contractA = mkContract('rest', { openapi: '3.1.0', info: { title: 'Sessions', version: '1.0.0' }, paths: { '/sessions': { get: { summary: 'List sessions' } } } }, { choices: [{ id: 'c1', pointer: '/paths/~1sessions/get', decision: 'Use opaque cursor paging', why: [] }] });
    const contractB = mkContract('rest', { openapi: '3.1.0', info: { title: 'Sessions', version: '1.0.0' }, paths: { '/sessions': { get: { summary: 'Search sessions' } } } }, { choices: [{ id: 'c2', pointer: '/paths/~1sessions/get', decision: 'Use Lucene query parameter', why: [] }] });

    expect(inferArtifactKind(contractA)).toBe('contract.spec');
    const sleeperFocus = focusOf(
      JSON.stringify({ kind: 'lineup', week: 8, summary: 'Keep starters.', starters: [{ slot: 'FLEX', action: 'start', player: { name: 'Nabers' }, why: 'Target share leads the offense.' }] }),
      JSON.stringify({ kind: 'lineup', week: 8, summary: 'Start Nabers.', starters: [{ slot: 'FLEX', action: 'start', player: { name: 'Nabers' }, why: 'High volume WR1 with clear projection edge over bench options.' }] }),
      'sleeper.cards',
    );
    expect(sleeperFocus.hasFocus).toBe(true);
    expect(sleeperFocus.topic).toContain('Same call: FLEX (Nabers)');

    expect(() => focusOf(JSON.stringify({ kind: 'rest', document: { paths: {} }, choices: [null], intent: {} }), contractB, 'contract.spec')).not.toThrow();
    expect(focusOf(JSON.stringify({ headline: 'AI News', sections: [] }), JSON.stringify({ headline: 'AI News 2', sections: [] }), 'news.report').hasFocus).toBe(false);

    const sharedNews = focusOf(
      JSON.stringify({ reportId: 'r1', title: 'Daily', summary: 'Overview A', items: [{ id: '1', title: 'Radiance 0.9 ships', url: 'https://example.com/rad-09', sourceName: 'GitHub', whyItMatters: 'Adds faster KV quantization and DFly3 support.' }] }),
      JSON.stringify({ reportId: 'r2', title: 'Digest', summary: 'Overview B', items: [{ id: '2', title: 'Radiance 0.9 released', url: 'https://example.com/rad-09/', sourceName: 'Docker Hub', whyItMatters: 'New release lowers VRAM usage by 18% on RDNA4 GPUs.' }] }),
      'news.report',
    );
    expect(sharedNews.hasFocus).toBe(true);
    expect(sharedNews.topic).toContain('Story: Radiance 0.9');

    const doctorBase = { generatedAt: '2026-12-25T00:00:00Z', overallStatus: 'degraded', counts: { checksTotal: 1, passing: 0, warning: 1, failing: 0, skipped: 0, activeSignals: 0, criticalSignals: 0, warningSignals: 0 } };
    const doctorFocus = focusOf(
      JSON.stringify({ ...doctorBase, summary: 'Disk check needs attention.', results: [{ subjectType: 'check', subjectId: 'disk-free', name: 'Disk Space', outcome: 'still_failing', summary: 'Root partition at 91%.', recommendation: 'Prune dangling images.' }] }),
      JSON.stringify({ ...doctorBase, summary: 'Storage pressure detected.', results: [{ subjectType: 'check', subjectId: 'disk-free', name: 'Disk Space', outcome: 'still_failing', summary: 'Volume exceeded 90% threshold.', recommendation: 'Run docker image prune and archive old logs.' }] }),
      'doctor.report',
    );
    expect(doctorFocus.hasFocus).toBe(true);
    expect(doctorFocus.topic).toBe('Diagnosis: Disk Space');
    expect(focusOf(
      JSON.stringify({ ...doctorBase, overallStatus: 'healthy', summary: 'All green. '.repeat(60), results: [] }),
      JSON.stringify({ ...doctorBase, overallStatus: 'unhealthy', summary: 'Critical error. '.repeat(60), results: [] }),
      'doctor.report',
    ).hasFocus).toBe(false);

    expect(focusOf(
      mkContract('rest', { openapi: '3.1.0', paths: { '/sessions/{id}': { get: { summary: 'Get a session by id' } } } }),
      mkContract('rest', { openapi: '3.1.0', paths: { '/users/{id}': { get: { summary: 'Get a user by id' } } } }),
      'contract.spec',
    ).hasFocus).toBe(false);

    expect(focusOf(
      '## Takeaway\nFix null guard.\n\n## Verdict\nrequest_changes\n\n## Findings\n- blocking: src/auth.ts:10 Missing null check on cookie.',
      '## Takeaway\nFix SQL injection.\n\n## Verdict\nrequest_changes\n\n## Findings\n- blocking: src/auth.ts:900 Unparameterized SQL query enables injection.',
      'github.review',
    ).topic).toBe('Review summary: REQUEST_CHANGES');
    expect(focusOf('## Takeaway\nShip it.\n\n## Verdict\napprove', '## Takeaway\nNeeds changes.\n\n## Verdict\nrequest_changes', 'github.review').hasFocus).toBe(false);
    expect(focusOf('## Takeaway\nExact same summary.\n\n## Verdict\napprove', '## Takeaway\nExact same summary.\n\n## Verdict\napprove', 'github.review').hasFocus).toBe(false);

    const scoutFocus = focusOf(
      JSON.stringify({ kind: 'trends', week: 12, summary: '3 items.', items: [{ kind: 'injury', source: 'AP News', player: { name: 'Deshaun Watson' }, text: 'AP reports surgery ends his season.' }] }),
      JSON.stringify({ kind: 'trends', week: 12, summary: '4 items.', items: [{ kind: 'injury', source: 'Team release', player: { name: 'Deshaun Watson' }, text: 'Browns confirmed Out for the year following surgery.' }] }),
      'sleeper.cards',
    );
    expect(scoutFocus.hasFocus).toBe(true);
    expect(scoutFocus.topic).toContain('Scout note: Deshaun Watson');

    const tsFocus = focusOf(
      mkContract('typescript', 'export type SessionFrame = { kind: "snapshot"; seq: number };'),
      mkContract('typescript', 'export type SessionFrame = { type: "full"; cursor: string };'),
      'contract.spec',
    );
    expect(tsFocus.hasFocus).toBe(true);
    expect(tsFocus.topic).toBe('Type: SessionFrame');

    const longPara = 'A'.repeat(600);
    expect(focusOf(longPara, longPara, null, 'markdown').hasFocus).toBe(false);
    const sharedSec = focusOf(`## Summary\n${'Concise summary '.repeat(40)}`, `## Executive Summary\n${'Detailed narrative '.repeat(40)}`, null, 'markdown');
    expect(sharedSec.hasFocus).toBe(true);
    expect(sharedSec.topic).toContain('Same section: Summary');

    const longOpeningA = 'Session lookup crashes when the authentication cookie is missing on concurrent reconnect requests across worker restarts and leaves the socket half-open without cleanup';
    const findingFocus = focusOf(
      `## Takeaway\nNeeds a null guard before merge.\n\n## Verdict\nrequest_changes\n\n## Findings\n- blocking: src/auth.ts:42 ${longOpeningA}. Add a null check before reading \`.id\`.`,
      '## Takeaway\nFix missing session handling.\n\n## Verdict\nrequest_changes\n\n## Findings\n- blocking: src/auth.ts:44 Unhandled TypeError on unauthenticated requests when `session` is undefined. Return 401 early.',
      'github.review',
    );
    expect(findingFocus.hasFocus).toBe(true);
    expect(findingFocus.topic).toContain('Finding: src/auth.ts:42');
    expect(findingFocus.sideA?.heading).toBeUndefined();
    expect(findingFocus.sideB?.heading).toBeUndefined();
    expect(findingFocus.sideA?.markdown).toContain(longOpeningA);
    expect(findingFocus.sideA?.markdown).toContain('Add a null check before reading');
    expect(findingFocus.sideA?.markdown?.split('Session lookup crashes').length).toBe(2);
    expect(findingFocus.sideB?.markdown).toMatch(/Unhandled TypeError/);

    const summaryFocus = focusOf(
      '## Takeaway\nClean refactor with thorough tests and zero regressions.\n\n## Verdict\napprove',
      '## Takeaway\nAll edge cases are covered and the diff is small and easy to follow.\n\n## Verdict\napprove',
      'github.review',
    );
    expect(summaryFocus.hasFocus).toBe(true);
    expect(summaryFocus.topic).toBe('Review summary: APPROVE');

    const restGoalA = mkContract('rest', { openapi: '3.1.0', paths: { '/v1/sessions/{id}/cancel': { post: { summary: 'Cancel an active session run', responses: { '200': { description: 'Cancelled' }, '409': { description: 'Already terminal' } } } } } });
    const restGoalB = mkContract('rest', { openapi: '3.1.0', paths: { '/sessions/{key}:cancel': { post: { summary: 'Cancel an active session', responses: { '202': { description: 'Cancellation queued' }, '404': { description: 'Missing' } } } } } });
    const epFocus = focusOf(restGoalA, restGoalB, 'contract.spec');
    expect(epFocus.hasFocus).toBe(true);
    expect(epFocus.topic).toContain('Endpoint: POST');
    expect(epFocus.compareHint).toMatch(/endpoint/i);
    expect(epFocus.sideA?.heading).toBe('POST /v1/sessions/{id}/cancel');
    expect(epFocus.sideB?.heading).toBe('POST /sessions/{key}:cancel');

    const schemaFocus = focusOf(
      mkContract('json-schema', { $defs: { 'quack.artifacts': { type: 'object', description: 'Sealed artifact versions stored per session.', required: ['version', 'items'], additionalProperties: false, enum: ['v1', 'v2'], properties: { version: { type: 'integer' }, items: { type: 'array' }, a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' }, d: { type: 'string' }, e: { type: 'string' } } } } }),
      mkContract('json-schema', { $defs: { ArtifactsDoc: { type: 'object', description: 'Artifacts map keyed by kind.', required: ['byKind'], properties: { byKind: { type: 'object' }, sealedAt: { type: 'string' } } } } }),
      'contract.spec',
    );
    expect(schemaFocus.hasFocus).toBe(true);
    expect(schemaFocus.topic).toBe('Schema: quack.artifacts');
    expect(schemaFocus.compareHint).toMatch(/field names/i);
    expect(schemaFocus.sideA?.monoHeading).toBe(true);
    expect(schemaFocus.sideA?.sections?.some((s) => s.title === 'Fields' && s.fields?.some((f) => f.name === 'version' && f.required && f.type === 'integer'))).toBe(true);
    expect(schemaFocus.sideA?.bullets?.some((b) => b.label === 'Values' && b.text.includes('v1, v2'))).toBe(true);
    expect(schemaFocus.sideA?.bullets?.some((b) => b.label === 'Strict')).toBe(true);
    expect(schemaFocus.sideB?.sections?.some((s) => s.title === 'Fields' && s.fields?.some((f) => f.name === 'byKind' && f.required))).toBe(true);

    expect(focusOf(restGoalA, mkContract('typescript', 'export type Frame = { seq: number };', { choices: [{ id: 'c1', pointer: '', decision: 'Use discriminated union', why: [] }] }), 'contract.spec').hasFocus).toBe(false);

    const ghFocus = focusOf(
      JSON.stringify({ commitId: '91a1f0683697d7aeca819e1387922b3e7096a10', event: 'APPROVE', body: 'The fix does exactly what the description promises: `treeNames` degrades only on ENOENT.\n\n1 nit inline.\n\n<details><summary>What I checked</summary>\nVerified locally.\n</details>', comments: [{ path: 'pr.cjs', line: 42, body: '**nit**: consider naming the helper `readTreeNames` for clarity.' }] }),
      JSON.stringify({ commitId: '91a1f0683697d7aeca819e1387922b3e7096a10', event: 'APPROVE', body: '`treeNames` now degrades only on ENOENT and rethrows all other fs errors.\n\n<details><summary>What I checked</summary>\nRead both files.\n</details>', comments: [{ path: 'pr.cjs', line: 44, body: '**nit**: `readTreeNames` would better describe what this helper returns.' }] }),
    );
    expect(ghFocus.hasFocus).toBe(true);
    expect(ghFocus.topic).toBe('Finding: pr.cjs:42');
    expect(ghFocus.sideA?.markdown).not.toContain('commitId');
    expect(ghFocus.sideB?.markdown).not.toContain('commitId');

    const unanchoredFocus = focusOf(
      JSON.stringify({ commitId: 'abc123', event: 'REQUEST_CHANGES', body: 'Summary A.\n\n**Approach & scope**\n- **suggestion**: split the handler.\n\n**Not anchored to a diff line**\n- **blocking (defect)** (`src/a.ts:90`): missing guard before write.', comments: [] }),
      JSON.stringify({ commitId: 'abc123', event: 'REQUEST_CHANGES', body: 'Summary B.\n\n**Not anchored to a diff line**\n- **blocking (defect)** (`src/a.ts:91`): check bounds before writing to store.', comments: [] }),
    );
    expect(unanchoredFocus.hasFocus).toBe(true);
    expect(unanchoredFocus.topic).toBe('Finding: src/a.ts:90');

    const tsDocFocus = focusOf(
      mkContract('typescript', '/** File header */\nconst helper = 1;\n\n/** Live frame */\nexport type Frame = { seq: number; kind: "a" };'),
      mkContract('typescript', '/** Same-line doc */ export type Frame = { seq: number; kind: "b"; ts: string };'),
      'contract.spec',
    );
    expect(tsDocFocus.hasFocus).toBe(true);
    expect(tsDocFocus.sideA?.markdown).toContain('/** Live frame */');
    expect(tsDocFocus.sideA?.markdown).not.toContain('File header');
    expect(tsDocFocus.sideA?.markdown).not.toContain('helper');
    expect(tsDocFocus.sideB?.markdown).toContain('/** Same-line doc */');

    expect(focusOf(JSON.stringify({ foo: 'a'.repeat(600) }), JSON.stringify({ foo: 'b'.repeat(600) })).hasFocus).toBe(false);

    const prevFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('apps/eval/arena/next')) {
        return jsonRes({
          pairToken: 'ap_contract_1', expiresAt: '2026-12-24T01:00:00Z', datasetId: 'ds-contracts', caseId: 'C-1',
          prompt: 'Design the Quack Sessions API contract.', exhausted: false,
          sideA: { position: 'a', artifact: mkArt(contractA, { artifactKind: 'contract.spec', sourceUrl: '/apps/eval/arena/ap_contract_1/sides/a/source', modality: 'analysis' }) },
          sideB: { position: 'b', artifact: mkArt(contractB, { artifactKind: 'contract.spec', sourceUrl: '/apps/eval/arena/ap_contract_1/sides/b/source', modality: 'analysis' }) },
          progress: { eligiblePairs: 2, votedPairs: 0, skippedThisSession: 0, remainingPairs: 2, exhausted: false },
        });
      }
      if (url.includes('apps/eval/arena/ap_contract_1/vote')) {
        return jsonRes({
          preferenceId: 'pref_c_1', score: -1, derivedWinner: 'a',
          sideA: { position: 'a', modelId: 'local/sonnet', runId: 'r1', trialId: 't1', stats: { passed: true, rubricScore: 0.95, latencyMs: 1100, tokensPerActiveSec: 90, cacheHitRate: 0.8 } },
          sideB: { position: 'b', modelId: 'local/gpt', runId: 'r2', trialId: 't2', stats: { passed: true, rubricScore: 0.85, latencyMs: 1400, tokensPerActiveSec: 70, cacheHitRate: 0.7 } },
          progress: { eligiblePairs: 2, votedPairs: 1, skippedThisSession: 0, remainingPairs: 1, exhausted: false },
        });
      }
      return prevFetch(url, init);
    });
    try {
      render(<ArenaTab suites={[mkSuite('s-contracts', 'contracts-core', { datasetId: 'ds-contracts', datasetVersion: 1 })]} onOpenTaste={() => {}} onError={() => {}} />);
      expect(await screen.findByText('contracts-core')).toBeInTheDocument();
      expect(screen.getByText(/Same endpoint — compare/i)).toBeInTheDocument();
      expect(screen.getByText(/Use opaque cursor paging/)).toBeInTheDocument();
      expect(screen.getByText(/Use Lucene query parameter/)).toBeInTheDocument();
      expect(document.querySelector('pre')).toBeNull();
      expect(screen.queryByText(/gut check/i)).toBeNull();
      expect(screen.queryByText('−0.5')).toBeNull();
      expect(screen.queryByRole('group', { name: /Synced artifact slice/i })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Raw' }));
      expect(document.querySelectorAll('pre').length).toBe(2);
      fireEvent.click(screen.getByRole('button', { name: 'Card' }));

      fireEvent.click(screen.getByRole('button', { name: 'A' }));
      expect(screen.getByText('Strongly A')).toBeInTheDocument();
      // Analysis modality renders analysis-specific 1-tap reason chips (not UI or code chips).
      const analysisChips = screen.getByRole('group', { name: 'Quick reasons' });
      expect(within(analysisChips).getByRole('button', { name: 'Clearer reasoning' })).toBeInTheDocument();
      expect(within(analysisChips).queryByRole('button', { name: 'Better dark mode' })).toBeNull();
      fireEvent.click(within(analysisChips).getByRole('button', { name: 'Clearer reasoning' }));
      fireEvent.click(screen.getByRole('button', { name: /Submit vote/ }));
      expect(await screen.findByText(/Vote recorded/i)).toBeInTheDocument();
      const contractVote = fetchMock.mock.calls.find(([u]) => String(u).includes('apps/eval/arena/ap_contract_1/vote'));
      expect(contractVote).toBeDefined();
      expect(JSON.parse(String((contractVote?.[1] as { body?: string })?.body ?? '{}')).tags).toEqual(['Clearer reasoning']);
      expect(screen.getByText(/Model A — local\/sonnet/)).toBeInTheDocument();
    } finally {
      fetchMock.mockImplementation(prevFetch);
    }
  });

  test('SuiteScorecard excludes systemone/embed models from agent coverage and separates stale vs missing models', () => {
    render(
      <SuiteScorecard
        suites={[mkSuite('s-1', 'research-core', { datasetId: 'ds-1' })]}
        datasets={[mkDataset('ds-1', 'research', { latestVersion: 2 })]}
        models={[
          { provider: 'local', modelId: 'model-a', contextWindow: 262144 },
          { provider: 'local', modelId: 'model-b', contextWindow: 262144 },
          { provider: 'local', modelId: 'model-c', contextWindow: 262144 },
          { provider: 'local', modelId: 'decision-clf', api: 'systemone', contextWindow: 16384 },
          { provider: 'local', modelId: 'qwen3-embed', contextWindow: 8192 },
        ]}
        runs={[
          mkRun('r-cur', { track: 'agent', suiteId: 's-1', name: 'cur', datasetId: 'ds-1', datasetVersion: 2, subject: { track: 'agent', agent: 'research', model: { provider: 'local', modelId: 'model-a' } }, summary: mkSummary({ totalTrials: 4, completedTrials: 4, passedTrials: 4, meanScore: 0.9, medianActiveMs: 5000, p90ActiveMs: 6000, medianJudgeMs: 0, totalRequests: 4 }) }),
          mkRun('r-stale', { track: 'agent', suiteId: 's-1', name: 'old', datasetId: 'ds-1', datasetVersion: 1, subject: { track: 'agent', agent: 'research', model: { provider: 'local', modelId: 'model-b' } }, summary: mkSummary({ totalTrials: 4, completedTrials: 4, passedTrials: 3, passRate: 0.75, meanScore: 0.8, medianActiveMs: 6000, p90ActiveMs: 7000, medianJudgeMs: 0, totalRequests: 4 }) }),
          mkRun('r-sys', { track: 'agent', suiteId: 's-1', name: 'sys', datasetId: 'ds-1', datasetVersion: 2, subject: { track: 'agent', agent: 'research', model: { provider: 'local', modelId: 'decision-clf' } }, summary: mkSummary({ totalTrials: 4, completedTrials: 4, passedTrials: 4, meanScore: 0.99, medianActiveMs: 100, p90ActiveMs: 100, medianJudgeMs: 0, totalRequests: 4 }) }),
        ]}
        onOpen={() => {}} onRerunStale={() => {}}
      />,
    );
    expect(screen.getByText('model-a')).toBeInTheDocument();
    expect(screen.getByText('1/3 models')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('1 suite has stale or missing runs');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
    const rowBtn = screen.getByRole('button', { name: /research-core/ });
    expect(rowBtn.className).toContain('min-w-0');
    expect(rowBtn.closest('li')?.className).toContain('overflow-hidden');
  });

  test('Bake-off button scopes modal by active track, reconnects running jobs on mount, and focuses leaderboard & matrix on completion', async () => {
    const runningJob = {
      jobId: 'base_live', status: 'running', mode: 'force_all', track: 'agent',
      modelKeys: ['local/sonnet'], suiteIds: ['s-ui'], plannedCount: 1, skippedCount: 0,
      progress: { totalRuns: 1, completedRuns: 0, failedRuns: 0, runningRuns: 1, pendingRuns: 0 },
      spawnedRunIds: ['r-bake-1'], spawnedMatrixIds: [], concurrency: 4, error: null,
      createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z', completedAt: null,
    };
    routes['GET /apps/eval/baseline/refresh'] = { jobs: [runningJob] };
    routes['GET /apps/eval/suites'] = {
      suites: [
        mkSuite('s-ui', 'UI & Mockups', { track: 'agent', datasetId: 'ds-ui' }),
        mkSuite('s-judge', 'Judge Core', { track: 'judge', datasetId: 'ds-ui' }),
      ],
    };
    routes['POST /apps/eval/baseline/refresh'] = {
      ...runningJob, jobId: 'base_done', status: 'completed',
      modelKeys: ['local/sonnet'], progress: { totalRuns: 1, completedRuns: 1, failedRuns: 0, runningRuns: 0, pendingRuns: 0 },
      completedAt: '2026-12-24T00:05:00Z',
    };

    render(<Evals rows={undefined} />);

    // Reconnects running job from GET /baseline/refresh on mount.
    const bar = await screen.findByRole('status', { name: 'Baseline refresh progress' });
    expect(within(bar).getByText(/Model bake-off \(1 planned\)/)).toBeInTheDocument();

    // Open Bake-off modal from LeaderboardTab (agent track): excludes judge suites and supports presets.
    fireEvent.click(screen.getByRole('button', { name: 'Bake-off' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Fill missing' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Fresh bake-off' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).getByText('UI & Mockups')).toBeInTheDocument();
    expect(within(dialog).queryByText('Judge Core')).toBeNull();
    expect(within(dialog).getByText(/2 runs to start/i)).toBeInTheDocument();

    // Deselect local/gpt so only local/sonnet is compared, then launch.
    fireEvent.click(within(dialog).getByRole('button', { name: 'local/gpt' }));
    expect(within(dialog).getByText(/1 run to start/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start bake-off' }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(([u, init]) => String(u).includes('apps/eval/baseline/refresh') && init?.method === 'POST');
      expect(postCall).toBeDefined();
      expect(JSON.parse(String((postCall?.[1] as { body?: string })?.body ?? '{}'))).toEqual({
        mode: 'force_all', track: 'agent', modelKeys: ['local/sonnet'],
      });
    });

    // Completed bake-off offers 1-click "Bake-off models (N)" chip that filters rankings & CrossSuiteMatrix.
    const chip = await screen.findByRole('button', { name: 'Bake-off models (1)' });
    fireEvent.click(chip);
    fireEvent.click(screen.getByRole('button', { name: /Cross-Suite Matrix/ }));
    const tables = screen.getAllByRole('table');
    expect(tables).toHaveLength(2);
    expect(within(tables[0]!).getByText('local/sonnet')).toBeInTheDocument();
    expect(within(tables[0]!).queryByText('local/gpt')).toBeNull();
    expect(within(tables[1]!).getByText('local/sonnet')).toBeInTheDocument();
    expect(within(tables[1]!).queryByText('local/gpt')).toBeNull();

    // Shortcut navigates to Arena.
    fireEvent.click(screen.getByRole('button', { name: /Compare in Arena/ }));
    expect(await screen.findByText('Design a calm notification settings screen.')).toBeInTheDocument();
  });
});
