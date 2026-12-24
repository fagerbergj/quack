import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Fail, fetchMock, routes, streamsOf, stubViewport, useHarness } from '../../test-harness.ts';
import { Evals } from './Evals.tsx';
import { fmtCost, fmtDuration, fmtPct, passRateOf, runDayLabel, subjectModel } from './format.ts';
import { MatrixLauncher } from './SuitesTab.tsx';

const RUNS = [
  {
    id: 'r1', track: 'judge', suiteId: 's1', name: 'base-v1', status: 'completed', gitSha: 'aaaa1111',
    subject: { track: 'judge', judgeModel: { provider: 'local', modelId: 'qwen' }, decisionModel: { provider: 'clef', modelId: 'clef' } },
    datasetId: 'ds1', datasetVersion: 1, repeat: 1, isBaseline: true, baselineTag: 'gold',
    summary: { totalTrials: 2, completedTrials: 2, failedTrials: 0, passedTrials: 2, passRate: 1, meanScore: 0.95, medianActiveMs: 120, p90ActiveMs: 150, medianJudgeMs: 120, totalCostUsd: 0.01, totalRequests: 2, f1: 1, escalationRate: 0 },
    createdAt: '2026-11-28T00:00:00Z',
  },
  {
    id: 'r2', track: 'judge', suiteId: 's1', name: 'cand-v2', status: 'completed', gitSha: 'bbbb2222',
    subject: { track: 'judge', judgeModel: { provider: 'local', modelId: 'qwen' } },
    datasetId: 'ds1', datasetVersion: 1, repeat: 1, isBaseline: false,
    // Intentionally stale persisted passRate (1) to verify UI recomputes from passedTrials / totalTrials (1/4 = 25%).
    summary: { totalTrials: 4, completedTrials: 2, failedTrials: 2, passedTrials: 1, passRate: 1, meanScore: 0.7, medianActiveMs: 735_952, p90ActiveMs: 900_000, medianJudgeMs: 140, totalCostUsd: 0.6539, totalRequests: 2, f1: 0.67, escalationRate: 0.25 },
    createdAt: '2026-11-28T01:00:00Z',
  },
  {
    id: 'r0', track: 'judge', suiteId: 's1', name: 'base-v0', status: 'completed', gitSha: '00001111',
    subject: { track: 'judge', judgeModel: { provider: 'local', modelId: 'qwen' } },
    datasetId: 'ds1', datasetVersion: 1, repeat: 1, isBaseline: false,
    summary: { totalTrials: 2, completedTrials: 2, failedTrials: 0, passedTrials: 2, passRate: 1, meanScore: 0.9, medianActiveMs: 110, p90ActiveMs: 130, medianJudgeMs: 110, totalCostUsd: 0.009, totalRequests: 2, f1: 1, escalationRate: 0 },
    createdAt: '2026-11-27T00:00:00Z',
  },
  {
    id: 'r-other-suite', track: 'judge', suiteId: 's1b', name: 'other-suite-run', status: 'completed', gitSha: 'dddd4444',
    subject: { track: 'judge', judgeModel: { provider: 'local', modelId: 'qwen-27b' } },
    datasetId: 'ds1', datasetVersion: 1, repeat: 1, isBaseline: true,
    summary: { totalTrials: 2, completedTrials: 2, failedTrials: 0, passedTrials: 1, passRate: 0.5, meanScore: 0.6, medianActiveMs: 250, p90ActiveMs: 300, medianJudgeMs: 250, totalCostUsd: 0.02, totalRequests: 2, f1: 0.5, escalationRate: 0 },
    createdAt: '2026-11-26T00:00:00Z',
  },
  {
    id: 'r-adhoc-base', track: 'agent', name: 'adhoc-agent-baseline', status: 'completed', gitSha: 'eeee5555',
    subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'hy4-flash' } },
    datasetId: 'ds2', datasetVersion: 1, repeat: 1, isBaseline: true,
    summary: { totalTrials: 5, completedTrials: 5, failedTrials: 0, passedTrials: 4, passRate: 0.8, meanScore: 0.85, medianActiveMs: 30_000, p90ActiveMs: 40_000, medianJudgeMs: 2_000, totalCostUsd: 0.12, totalRequests: 5 },
    createdAt: '2026-11-25T00:00:00Z',
  },
  {
    id: 'r-cancelled', track: 'judge', suiteId: 's1', name: 'aborted-draft', status: 'cancelled', gitSha: 'cccc3333', subject: {},
    datasetId: 'ds1', datasetVersion: 1, repeat: 1, isBaseline: false,
    createdAt: '2026-11-28T02:00:00Z',
  },
];

const DATASETS = [
  { id: 'ds1', name: 'judge-core', track: 'judge', description: 'core', latestVersion: 1, draftCount: 1, createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z' },
  { id: 'ds2', name: 'agent-pinned', track: 'agent', description: 'pinned', latestVersion: 1, draftCount: 0, createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z' },
  { id: 'ds3', name: 'empty-draft', track: 'agent', description: '', latestVersion: 0, draftCount: 0, createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z' },
];

const MODELS = [
  {
    provider: 'local', modelId: 'qwen', contextWindow: 262144,
    rate: { provider: 'local', modelId: 'qwen', inputPerMillion: 1, cacheReadPerMillion: 0.1, cacheWritePerMillion: 0.25, outputPerMillion: 2, reasoningPerMillion: 3.5, localEquivalent: true },
  },
];

const SUITES = [
  { id: 's1', name: 'judge-suite', track: 'judge', datasetId: 'ds1', datasetVersion: 'latest' as const, defaultRepeat: 1, baselineRunId: 'r1', createdAt: '2026-11-28T00:00:00Z' },
  { id: 's1b', name: 'judge-suite-alt', track: 'judge', datasetId: 'ds1', datasetVersion: 'latest' as const, defaultRepeat: 1, createdAt: '2026-11-28T00:00:00Z' },
  { id: 's2', name: 'agent-suite', track: 'agent', datasetId: 'ds2', datasetVersion: 1, environment: { networkMode: 'live', timeoutMs: 3_600_000 }, defaultRepeat: 1, baselineRunId: 'r-adhoc-base', createdAt: '2026-11-28T00:00:00Z' },
];

const VERSIONS = {
  versions: [{ datasetId: 'ds1', version: 1, note: 'init', caseHashes: ['h1'], createdAt: '2026-11-28T00:00:00Z' }],
  drafts: [{ hash: 'h2', id: 'c2', datasetId: 'ds1', track: 'judge', title: 'Draft case', tags: [], body: {}, labels: {}, draft: true, createdAt: '2026-11-28T00:00:00Z' }],
};

const REPORT = {
  id: 'cmp1', track: 'judge', baselineRunId: 'r1', candidateRunId: 'r2', verdict: 'regression',
  warnings: [{ code: 'git-sha-change', message: 'Code revision changed' }],
  baseline: { id: 'r1', name: 'base-v1', gitSha: 'aaaa1111', summary: RUNS[0]!.summary },
  candidate: { id: 'r2', name: 'cand-v2', gitSha: 'bbbb2222', summary: { ...RUNS[1]!.summary, failureCounts: { code_gate: 2 } } },
  passRateStats: { baselineCi: [0.3424, 1], candidateCi: [0.0456, 0.6994], mcnemarP: 0.0313, discordant: { regressed: 6, improved: 0 }, significant: true },
  abBySource: {
    human: { wins: 1, ties: 0, losses: 0, total: 1, winRate: 1 },
    llm: { wins: 3, ties: 1, losses: 0, total: 4, winRate: 0.875 },
    agreement: { overlap: 1, exactMatches: 1, exactRate: 1, directionalOverlap: 1, directionalMatches: 1, directionalRate: 1 },
    judges: [{ judgeModel: 'local/qwen', wins: 3, ties: 1, losses: 0, total: 4, winRate: 0.875, positionSplits: 1 }],
  },
  deltas: { passRate: -0.75, meanScore: -0.25, costUsd: 0.002, medianActiveMs: 20, p90ActiveMs: 30, f1: -0.33, escalationRate: 0.25 },
  cases: [{ caseId: 'c1', title: 'Case 1', status: 'regressed', baselinePassRate: 1, candidatePassRate: 0, baselineSessionKey: 'eval:r1:c1:0', candidateSessionKey: 'eval:r2:c1:0', baselineActiveMs: 120, candidateActiveMs: 140, candidateFailure: 'code_gate' }],
  checks: [{ check: 'quality.valid', baselineMetRate: 1, candidateMetRate: 0.5, deltaMetRate: -0.5, candidateEscalationRate: 0.1 }],
};

const sentBody = (method: string, path: string) => {
  const hit = fetchMock.mock.calls.find(([u, init]) => String(u) === path && (init?.method ?? 'GET') === method);
  expect(hit, `expected ${method} ${path}`).toBeDefined();
  return typeof hit?.[1]?.body === 'string' ? JSON.parse(hit[1].body) : undefined;
};

function openMenuItem(menuLabel: string, itemLabel: string) {
  fireEvent.click(screen.getByRole('button', { name: menuLabel }));
  fireEvent.click(screen.getByRole('menuitem', { name: itemLabel }));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('eval formatting helpers', () => {
  test('formats durations, costs, percentages, subject models, day labels, and pass rates', () => {
    expect(fmtDuration(120)).toBe('120ms');
    expect(fmtDuration(9_320)).toBe('9.3s');
    expect(fmtDuration(45_400)).toBe('45s');
    expect(fmtDuration(226_115)).toBe('3m 46s');
    expect(fmtDuration(735_952)).toBe('12m');
    expect(fmtDuration(3_600_000)).toBe('1h');
    expect(fmtDuration(null)).toBe('—');
    expect(fmtCost(0)).toBe('$0');
    expect(fmtCost(0.0004)).toBe('<$0.001');
    expect(fmtCost(0.005)).toBe('$0.005');
    expect(fmtCost(0.6539)).toBe('$0.65');
    expect(fmtPct(0.75)).toBe('75%');
    expect(passRateOf({ passedTrials: 1, totalTrials: 10 })).toBe(0.1);
    expect(passRateOf({ passedTrials: 0, totalTrials: 0 })).toBe(0);
    expect(subjectModel({ model: { modelId: 'hy4-flash' } })).toBe('hy4-flash');
    expect(subjectModel({ judgeModel: { modelId: 'hy4-flash' }, decisionModel: { modelId: 'clef' } })).toBe('clef + hy4-flash');
    const now = Date.UTC(2026, 10, 30, 18, 0, 0);
    expect(runDayLabel(new Date(now).toISOString(), now)).toBe('Today');
    expect(runDayLabel(new Date(now - 86_400_000).toISOString(), now)).toBe('Yesterday');
    expect(runDayLabel('invalid', now)).toBe('Earlier');
  });
});

describe('Evals', () => {
  useHarness(() => ({
    'GET /apps/eval/runs': { runs: RUNS },
    'GET /apps/eval/suites': { suites: SUITES },
    'GET /apps/eval/datasets': { datasets: DATASETS },
    'GET /apps/eval/datasets/ds1/versions': VERSIONS,
    'GET /agents': { agents: [] },
    'GET /workflows': { workflows: [] },
    'GET /apps/eval/models': { models: MODELS, rates: [] },
    'POST /apps/eval/comparisons': REPORT,
    'POST /apps/eval/runs': { ...RUNS[1], id: 'r3' },
    'POST /apps/eval/runs/r2/baseline': { ...RUNS[1], isBaseline: true },
    'POST /apps/eval/runs/r2/regrade': { ...RUNS[1], id: 'r2-regraded', name: 'cand-v2 (regraded)' },
    'GET /apps/eval/runs/r-adhoc-base/trials': {
      trials: [
        { id: 't1', caseId: 'case-alpha', repeatIndex: 0, status: 'completed', passed: true, score: 0.92, metrics: { wallMs: 5000, activeMs: 4200, judgeMs: 800, turns: 4, estimatedCostUsd: 0.015 } },
        { id: 't2', caseId: 'case-beta', repeatIndex: 0, status: 'failed', passed: false, failureCategory: 'timeout', error: 'trial exceeded 30m limit', metrics: { wallMs: 1_800_000, activeMs: 1_800_000, judgeMs: 0, turns: 12, estimatedCostUsd: 0.04 } },
      ],
    },
    'POST /apps/eval/runs/r-live/cancel': { ...RUNS[1], id: 'r-live', status: 'cancelled' },
    'POST /apps/eval/suites': { ...SUITES[0], id: 's3', name: 'long-agent' },
    'POST /apps/eval/suites/s1/run': { ...RUNS[1], id: 'r4' },
    'POST /apps/eval/cases/capture': VERSIONS.drafts[0],
    'POST /apps/eval/datasets/ds1/versions': { datasetId: 'ds1', version: 2, note: 'v2', caseHashes: ['h1', 'h2'], createdAt: '2026-11-28T02:00:00Z' },
    'PATCH /apps/eval/cases/h2': { ...VERSIONS.drafts[0], labels: { expectedPassed: true } },
    'PUT /apps/eval/rates/local/qwen': MODELS[0]!.rate,
    'GET /apps/eval/leaderboard': {
      track: 'agent',
      mode: 'latest',
      suites: [{ suiteId: 's2', name: 'agent-suite', track: 'agent', datasetId: 'ds2', baselineRunId: 'r-adhoc-base' }],
      models: [
        {
          rank: 1, modelKey: 'local/qwen4-35b', modelLabel: 'local/qwen4-35b', suitesCovered: 1, totalSuites: 1,
          passedTrials: 44, totalTrials: 49, passRate: 0.898, meanScore: 0.94,
          medianActiveMs: 185_000, costPerTaskUsd: 0.02, tokensPerActiveSec: 171.6,
          cacheHitRate: 0.964, timeoutTrials: 0, humanWins: 32, humanTies: 0, humanLosses: 8, abWinRate: 0.8,
          paretoCost: true, paretoSpeed: true,
          suites: {
            s2: {
              runId: 'r-q4', runName: 'agent-suite · qwen4', passRate: 0.898, meanScore: 0.94,
              passedTrials: 44, totalTrials: 49, medianActiveMs: 185_000,
            },
          },
        },
      ],
    },
    'GET /apps/eval/dashboard': {
      warnings: [],
      arms: [
        {
          runId: 'r1', name: 'base-v1', modelLabel: 'qwen', isBaseline: true,
          passRate: 0.9, meanScore: 0.3, passedTrials: 2, totalTrials: 2,
          costPerTaskUsd: 0.005, costPerPassedTaskUsd: 0.005,
          medianActiveMs: 1200, p90ActiveMs: 1500, activeMsPerPassedTask: 1200,
          totalWallMs: 2600, medianWallMs: 1300, p90WallMs: 1600, meanTurns: 4,
          tokens: { input: 1000, output: 500, cacheRead: 1000, cacheWrite: 0, reasoning: 0 }, totalTokens: 2500,
          cacheHitRate: 0.5, tokensPerActiveSec: 83.3, humanWins: 1, humanLosses: 0, humanTies: 0, abWinRate: 1,
          paretoCost: true, paretoSpeed: true,
        },
        {
          runId: 'r2', name: 'cand-v2', modelLabel: 'qwen-27b', isBaseline: false,
          passRate: 0.4, meanScore: 0.95, passedTrials: 1, totalTrials: 2,
          costPerTaskUsd: 0.006, costPerPassedTaskUsd: 0.012,
          medianActiveMs: 1400, p90ActiveMs: 1800, activeMsPerPassedTask: 2800,
          totalWallMs: 3200, medianWallMs: 1600, p90WallMs: 2000, meanTurns: 6,
          tokens: { input: 200, output: 300, cacheRead: 1800, cacheWrite: 0, reasoning: 0 }, totalTokens: 2300,
          cacheHitRate: 0.9, tokensPerActiveSec: 120, humanWins: 0, humanLosses: 1, humanTies: 0, abWinRate: 0,
          paretoCost: false, paretoSpeed: false,
        },
      ],
      cases: [{ caseId: 'c1', title: 'Case 1', cells: { r1: { passed: true, activeMs: 1200, costUsd: 0.005 } } }],
      preferencesCount: 1,
    },
    'POST /apps/eval/matrix': { runs: [RUNS[0]] },
    'POST /apps/eval/preferences': { id: 'pref_1', datasetId: 'ds1', caseId: 'c1', leftRunId: 'r1', rightRunId: 'r2', winner: 'left', blind: true, createdAt: '2026-11-28T02:00:00Z' },
    'POST /apps/eval/ab': { judgeModel: 'local/qwen', evaluated: 2, skipped: 0, errors: 0, winsLeft: 0, winsRight: 1, ties: 1, positionSplits: 1, winRateRight: 0.75 },
    'GET /apps/eval/sessions/eval%3Ar1%3Ac1%3A0': {
      sessionKey: 'eval:r1:c1:0', turns: 3, outcome: { status: 'done' },
      usage: { input: 400, cacheRead: 100, output: 90 },
      artifacts: { 'github.review': [{ version: 1, content: 'Base review body', verdict: { passed: true, score: 0.95 } }] },
    },
    'GET /apps/eval/sessions/eval%3Ar2%3Ac1%3A0': {
      sessionKey: 'eval:r2:c1:0', turns: 4, outcome: { status: 'done' },
      usage: { input: 500, cacheRead: 200, output: 120 },
      artifacts: { 'github.review': [{ version: 1, content: 'LGTM review body', verdict: { passed: true, score: 0.9 } }] },
    },
  }));

  test('opens on Suites tab when selected, compares recent runs, inspects sessions, and toggles baseline', async () => {
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Suites' }));
    expect(await screen.findByText('judge-suite')).toBeInTheDocument();
    expect(screen.getByText('clef + qwen · 120ms · $0.01')).toBeInTheDocument();
    expect(screen.getByText('25%')).toBeInTheDocument();
    expect(screen.getByText('1/4')).toBeInTheDocument();
    expect(screen.getByText('12m median')).toBeInTheDocument();
    expect(screen.getByText('2 errors')).toBeInTheDocument();
    expect(screen.queryByText('aborted-draft')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'cand-v2' }));
    expect(await screen.findByRole('region', { name: 'Comparison report' })).toBeInTheDocument();
    expect(sentBody('POST', 'apps/eval/comparisons')).toEqual({ baselineRunId: 'r1', candidateRunId: 'r2' });
    expect(screen.getByText('regression')).toBeInTheDocument();
    expect(screen.getByText('F1')).toBeInTheDocument();
    expect(screen.getByText('120ms → 140ms')).toBeInTheDocument();
    expect(screen.getByText('McNemar p=0.031 · significant')).toBeInTheDocument();
    expect(screen.getByText('code gate ×2')).toBeInTheDocument();
    expect(screen.getByText('Human 100% (1/0/0)')).toBeInTheDocument();
    expect(screen.getByText('LLM 88% (3/1/0)')).toBeInTheDocument();
    expect(screen.getByText('Agree 100% (n=1)')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Run blind A/B' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/ab')).toEqual({
      leftRunId: 'r1', rightRunId: 'r2', judgeModel: { provider: 'local', modelId: 'qwen' },
    }));
    expect(await screen.findByRole('status')).toHaveTextContent('Ran local/qwen: 1W/1T/0L (1 splits)');

    const candBtn = screen.getByRole('button', { name: 'cand' });
    const baseBtn = screen.getByRole('button', { name: 'base' });
    const diffBtn = screen.getByRole('button', { name: 'A/B diff' });
    for (const btn of [baseBtn, candBtn, diffBtn]) {
      expect(btn.className).toContain('min-h-7');
      expect(btn.className).toContain('px-1.5');
    }
    fireEvent.click(candBtn);
    expect(await screen.findByRole('region', { name: 'Trial session' })).toBeInTheDocument();
    expect(screen.getByText('LGTM review body')).toBeInTheDocument();

    const randSpy = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    fireEvent.click(diffBtn);
    expect(await screen.findByRole('region', { name: 'Side-by-side A/B diff' })).toBeInTheDocument();
    expect(screen.getByText('Case 1 of 1')).toBeInTheDocument();
    expect(screen.getByText('Response A')).toBeInTheDocument();
    expect(screen.queryByText(/out$/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Prefer A' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/preferences')).toMatchObject({ datasetId: 'ds1', caseId: 'c1', leftRunId: 'r2', rightRunId: 'r1', winner: 'left', blind: true }));
    expect(screen.getByRole('button', { name: 'Prefer A' })).toBeDisabled();
    randSpy.mockRestore();

    // Switching baseline resets stale A/B diff and inspected session state via ComparisonView key={report.id}.
    routes['POST /apps/eval/comparisons'] = { ...REPORT, id: 'cmp2', baselineRunId: 'r0', baseline: { id: 'r0', name: 'base-v0', gitSha: '00001111', summary: RUNS[2]!.summary } };
    fireEvent.change(screen.getByLabelText('Compare against'), { target: { value: 'r0' } });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Side-by-side A/B diff' })).not.toBeInTheDocument());

    openMenuItem('More for cand-v2', 'Set baseline');
    await waitFor(() => expect(sentBody('POST', 'apps/eval/runs/r2/baseline')).toEqual({ isBaseline: true }));
  });

  test('drills into a suite scoped by suiteId (isolating sibling suites on the same dataset), shows Pareto curves, runs suite, and launches A/B matrix', async () => {
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Suites' }));
    expect(await screen.findByText('judge-suite')).toBeInTheDocument();
    expect(screen.getByText('qwen-27b · 250ms · $0.02')).toBeInTheDocument();
    expect(screen.getByText('hy4-flash · 30s · $0.12')).toBeInTheDocument();

    fireEvent.click(screen.getByText('judge-suite'));
    expect(await screen.findByRole('img', { name: 'Price / Task Curve' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Speed / Task Curve' })).toBeInTheDocument();
    expect(screen.queryByText('other-suite-run')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u) === 'apps/eval/dashboard?datasetId=ds1&suiteId=s1')).toBe(true);
    expect(screen.getAllByText(/Best \$\/task/)).toHaveLength(1);
    expect(screen.getByText('100% (1/0/0)')).toBeInTheDocument();
    expect(screen.getByText('2.5k')).toBeInTheDocument();
    expect(screen.getByText('1.0k in · 500 out · 1.0k cached')).toBeInTheDocument();
    expect(screen.getByText('2.6s / 1.3s')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mean score' }));
    expect(screen.getAllByText(/Best \$\/task/)).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Show 1 cancelled run' }));
    expect(screen.getByText('aborted-draft')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Run suite' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/suites/s1/run')).toMatchObject({ subject: { track: 'judge', judgeModel: { provider: 'local', modelId: 'qwen' } } }));

    openMenuItem('Suite actions', 'A/B matrix');
    expect(await screen.findByText('Model / Prompt A/B Matrix')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Run matrix/ }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/matrix')).toMatchObject({
      suiteId: 's1',
      arms: [{ label: 'qwen', subject: { track: 'judge', judgeModel: { provider: 'local', modelId: 'qwen' } } }],
    }));
  });

  test('opens New run and New suite from header actions menu and validates malformed model input', async () => {
    render(<Evals rows={undefined} />);
    expect(await screen.findByRole('tab', { name: 'Leaderboard' })).toHaveAttribute('aria-selected', 'true');

    openMenuItem('Eval actions', 'New run');
    fireEvent.change(screen.getByLabelText(/Judge model/), { target: { value: 'no-slash' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('provider/model');
    expect(fetchMock.mock.calls.some(([u, init]) => u === 'apps/eval/runs' && init?.method === 'POST')).toBe(false);

    fireEvent.change(screen.getByLabelText(/Judge model/), { target: { value: 'local/qwen' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/runs')).toMatchObject({
      track: 'judge', datasetId: 'ds1', subject: { track: 'judge', judgeModel: { provider: 'local', modelId: 'qwen' }, decisionModel: null },
    }));

    openMenuItem('Eval actions', 'New suite');
    fireEvent.change(screen.getByPlaceholderText('New suite name'), { target: { value: 'long-agent' } });
    fireEvent.change(screen.getByLabelText('Timeout (min)'), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create suite' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/suites')).toMatchObject({ name: 'long-agent', track: 'agent', datasetId: 'ds2', environment: { networkMode: 'strict-offline', timeoutMs: 3_600_000 } }));
  });

  test('streams live run updates, reopens after drop, and cancels active run from home', async () => {
    routes['GET /apps/eval/runs'] = { runs: [{ ...RUNS[1], id: 'r-live', status: 'running', summary: undefined }] };
    routes['GET /sessions'] = { sessions: [] };
    render(<Evals rows={undefined} />);
    expect(await screen.findByText('cand-v2')).toBeInTheDocument();

    const url = 'apps/eval/runs/r-live/watch';
    await waitFor(() => expect(streamsOf(url)).toHaveLength(1));
    const before = fetchMock.mock.calls.filter(([u]) => u === 'apps/eval/runs').length;
    streamsOf(url)[0]!.emit('update', { type: 'trial.completed' });
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => u === 'apps/eval/runs').length).toBeGreaterThan(before));

    vi.useFakeTimers();
    streamsOf(url)[0]!.fail();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(streamsOf(url)).toHaveLength(2);
    vi.useRealTimers();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/runs/r-live/cancel')).toEqual({}));
  });

  test('navigates to All runs SearchFilter, Datasets, and Model rates views', async () => {
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Suites' }));
    expect(await screen.findByText('judge-suite')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All runs ›' }));
    expect(await screen.findByPlaceholderText('Search runs')).toBeInTheDocument();
    expect(screen.queryByText('aborted-draft')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'all' } });
    expect(screen.getByText('aborted-draft')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '‹ Evals' }));

    openMenuItem('Eval actions', 'Datasets');
    expect(await screen.findByText('Draft case')).toBeInTheDocument();
    expect(screen.getByText(/No versions/)).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/Capture from session key/), { target: { value: 'research:abc' } });
    fireEvent.change(screen.getByPlaceholderText(/Artifact kind/), { target: { value: 'research.report' } });
    fireEvent.click(screen.getByRole('button', { name: 'Capture' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/cases/capture')).toEqual({ datasetId: 'ds1', sessionKey: 'research:abc', artifactKind: 'research.report' }));
    fireEvent.change(screen.getByLabelText('Label for Draft case'), { target: { value: 'pass' } });
    await waitFor(() => expect(sentBody('PATCH', 'apps/eval/cases/h2')).toEqual({ labels: { expectedPassed: true } }));
    fireEvent.change(screen.getByPlaceholderText('Version note'), { target: { value: 'v2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pin v2' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/datasets/ds1/versions')).toEqual({ note: 'v2' }));
    fireEvent.click(screen.getByRole('button', { name: '‹ Evals' }));

    openMenuItem('Eval actions', 'Model rates');
    expect(await screen.findByText('local/qwen')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('In $/1M'), { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sentBody('PUT', 'apps/eval/rates/local/qwen')).toEqual({
      provider: 'local', modelId: 'qwen',
      inputPerMillion: 1.5, cacheReadPerMillion: 0.1, cacheWritePerMillion: 0.25,
      outputPerMillion: 2, reasoningPerMillion: 3.5, localEquivalent: true,
    }));
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
  });

  test('opens on Leaderboard by default, renders desktop table and mobile cards, filters run/sort, switches tabs, and drills into suite from matrix', async () => {
    render(<Evals rows={undefined} />);
    expect(await screen.findByText('Model Rankings')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Leaderboard' })).toHaveAttribute('aria-selected', 'true');

    const leaderboardSection = screen.getByRole('region', { name: 'Model leaderboard' });
    const desktopTable = within(leaderboardSection).getByRole('table');
    expect(within(desktopTable).getByText('local/qwen4-35b')).toBeInTheDocument();
    expect(within(desktopTable).getByText('Leader')).toBeInTheDocument();
    expect(within(desktopTable).getByText('80% (32/0/8)')).toBeInTheDocument();

    const mobileCards = within(leaderboardSection).getByRole('list', { name: 'Model rankings' });
    expect(within(mobileCards).getByText('local/qwen4-35b')).toBeInTheDocument();
    expect(within(mobileCards).getByText('Leader')).toBeInTheDocument();

    expect(screen.getByRole('img', { name: 'Model Speed Frontier' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Model Cost Frontier' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Filter leaderboard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Best run' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === 'apps/eval/leaderboard?track=agent&mode=best')).toBe(true));

    // Collapsing filter panel shows removable chip for non-default mode.
    fireEvent.click(screen.getByRole('button', { name: 'Filter leaderboard (1 active)' }));
    expect(screen.getByRole('button', { name: 'Remove filter: Best run' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Judge' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === 'apps/eval/leaderboard?track=judge&mode=best')).toBe(true));

    fireEvent.click(screen.getByRole('tab', { name: 'Dashboards' }));
    expect(await screen.findByRole('img', { name: 'Price / Task Curve' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Speed / Task Curve' })).toBeInTheDocument();
    expect(screen.getByLabelText('Dataset')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Leaderboard' }));
    expect(await screen.findByText('Cross-Suite Matrix')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'agent-suite' }));
    expect(await screen.findByRole('heading', { name: 'agent-suite' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '‹ Evals' }));
    expect(await screen.findByText('Model Rankings')).toBeInTheDocument();
  });

  test('shows a calm message when the eval extension is not mounted', async () => {
    const missing = new Fail(404, { detail: 'no such app' });
    routes['GET /apps/eval/runs'] = missing;
    routes['GET /apps/eval/suites'] = missing;
    routes['GET /apps/eval/datasets'] = missing;
    routes['GET /apps/eval/models'] = missing;
    render(<Evals rows={undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Eval extension is not mounted.');
  });

  test('MatrixLauncher lets users override agent and judge artifactKind instead of hardcoding reviewer/research.report', async () => {
    const user = userEvent.setup();
    render(
      <MatrixLauncher
        suites={[
          { id: 's-sl', name: 'my-custom-suite', track: 'agent', datasetId: 'ds2', datasetVersion: 1, defaultRepeat: 1, createdAt: '2026-11-28T00:00:00Z' },
          { id: 's-j', name: 'review-judge', track: 'judge', datasetId: 'ds1', datasetVersion: 'latest', defaultRepeat: 1, createdAt: '2026-11-28T00:00:00Z' },
        ]}
        runs={[{ ...RUNS[4]!, id: 'r-sl', suiteId: 's-sl', track: 'agent' as const, status: 'completed' as const, subject: { track: 'agent', agent: 'sleeper-lineup', model: { provider: 'local', modelId: 'qwen' } } }]}
        models={MODELS}
        onLaunched={() => undefined}
        onCancel={() => undefined}
        setError={() => undefined}
      />,
    );
    const agentField = screen.getByLabelText('Agent') as HTMLInputElement;
    expect(agentField.value).toBe('sleeper-lineup');
    await user.click(screen.getByRole('button', { name: /Run matrix/ }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/matrix')).toMatchObject({
      suiteId: 's-sl',
      arms: [{ subject: { track: 'agent', agent: 'sleeper-lineup' } }],
    }));

    fetchMock.mockClear();
    await user.selectOptions(screen.getByLabelText('Matrix suite'), 's-j');
    const kindField = screen.getByLabelText('Judge kind');
    await user.clear(kindField);
    await user.type(kindField, 'github.review');
    await user.click(screen.getByRole('button', { name: /Run matrix/ }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/matrix')).toMatchObject({
      suiteId: 's-j',
      arms: [{ subject: { track: 'judge', artifactKind: 'github.review' } }],
    }));
  });

  test('inspects single-run trials/errors, regrades judge runs, and sends judge flags and agent environment options', async () => {
    const user = userEvent.setup();
    render(<Evals rows={undefined} />);
    await user.click(await screen.findByRole('tab', { name: 'Suites' }));
    expect(await screen.findByText('judge-suite')).toBeInTheDocument();

    // Open All runs to test single-run inspection (r-adhoc-base has no baseline to compare) and regrade on judge run r2.
    await user.click(screen.getByRole('button', { name: 'All runs ›' }));
    expect(await screen.findByText('adhoc-agent-baseline')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'adhoc-agent-baseline' }));
    expect(await screen.findByText('case-alpha')).toBeInTheDocument();
    expect(screen.getByText('trial exceeded 30m limit')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));

    openMenuItem('More for cand-v2', 'Regrade');
    await waitFor(() => expect(sentBody('POST', 'apps/eval/runs/r2/regrade')).toEqual({}));

    // LaunchForm: judge track flags (rubricName, reuse, decisionOnly)
    fetchMock.mockClear();
    await user.click(screen.getByRole('button', { name: 'New run' }));
    await user.type(screen.getByLabelText('Judge model (provider/model)'), 'local/qwen');
    await user.type(screen.getByLabelText('Rubric name (optional)'), 'research.v16');
    await user.click(screen.getByLabelText('Reuse across versions'));
    await user.click(screen.getByLabelText('Decision model only'));
    await user.click(screen.getByRole('button', { name: 'Start run' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/runs')).toMatchObject({
      track: 'judge',
      subject: { track: 'judge', rubricName: 'research.v16', reuse: true, decisionOnly: true },
    }));

    // LaunchForm: agent track environment (networkMode + sleeperMode)
    fetchMock.mockClear();
    await user.click(screen.getByRole('button', { name: 'New run' }));
    await user.selectOptions(screen.getByLabelText('Track'), 'agent');
    await user.selectOptions(screen.getByLabelText('Network mode'), 'record');
    await user.selectOptions(screen.getByLabelText('Sleeper mode'), 'pinned-facts');
    await user.click(screen.getByRole('button', { name: 'Start run' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/runs')).toMatchObject({
      track: 'agent',
      environment: { networkMode: 'record', sleeperMode: 'pinned-facts' },
    }));
  });

  test('populates eval-target-list datalist with agents and workflows', async () => {
    const baseFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === 'agents') return Response.json({ agents: [{ name: 'quack', version: 20, status: 'promoted' }] });
      if (url === 'workflows') return Response.json({ workflows: [{ name: 'sleeper.lineup' }] });
      return baseFetch(url, init);
    });
    const user = userEvent.setup();
    render(<Evals rows={undefined} />);
    expect(await screen.findByRole('tab', { name: 'Leaderboard' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Eval actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'New run' }));
    await user.selectOptions(screen.getByLabelText('Track'), 'agent');
    const agentInput = screen.getByLabelText('Agent');
    expect(agentInput).toHaveAttribute('list', 'eval-target-list');
    const options = Array.from(document.querySelectorAll('#eval-target-list option')).map((o) => o.getAttribute('value'));
    expect(options).toEqual(['quack', 'sleeper.lineup']);
  });

  test('ComparisonView filters cases by status bucket including Flaky / other and pairs delta colors with directional arrows', async () => {
    routes['POST /apps/eval/comparisons'] = {
      ...REPORT,
      verdict: 'mixed',
      deltas: { passRate: -0.25, meanScore: 0.15, costUsd: -0.002, medianActiveMs: 20, p90ActiveMs: 30, f1: 0.1, escalationRate: -0.05 },
      cases: [
        { caseId: 'c1', title: 'Case Regressed', status: 'regressed', baselinePassRate: 1, candidatePassRate: 0, baselineActiveMs: 120, candidateActiveMs: 140 },
        { caseId: 'c2', title: 'Case Improved', status: 'improved', baselinePassRate: 0, candidatePassRate: 1, baselineActiveMs: 200, candidateActiveMs: 150 },
        { caseId: 'c3', title: 'Case Same', status: 'unchanged', baselinePassRate: 1, candidatePassRate: 1, baselineActiveMs: 100, candidateActiveMs: 100 },
        { caseId: 'c4', title: 'Case Flaky', status: 'flaky', baselinePassRate: 0.5, candidatePassRate: 0.5, baselineActiveMs: 110, candidateActiveMs: 115 },
        { caseId: 'c5', title: 'Case New', status: 'only-candidate', baselinePassRate: null, candidatePassRate: 1, baselineActiveMs: 0, candidateActiveMs: 90 },
      ],
    };
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Suites' }));
    await screen.findByText('judge-suite');
    fireEvent.click(screen.getByRole('button', { name: 'cand-v2' }));
    const region = await screen.findByRole('region', { name: 'Comparison report' });

    // Directional arrows pair with semantic colors for higher-is-better and lower-is-better metrics.
    const passDelta = screen.getByText('-25.0%');
    expect(passDelta.className).toContain('text-danger');
    expect(passDelta.textContent).toContain('▼');
    const scoreDelta = screen.getByText('+0.15');
    expect(scoreDelta.className).toContain('text-success');
    expect(scoreDelta.textContent).toContain('▲');
    const costDelta = screen.getByText('-$0.002');
    expect(costDelta.className).toContain('text-success');
    expect(costDelta.textContent).toContain('▼');
    const timeDelta = screen.getByText('+20ms');
    expect(timeDelta.className).toContain('text-danger');
    expect(timeDelta.textContent).toContain('▲');

    expect(region).toHaveTextContent('▼ regressed');
    expect(region).toHaveTextContent('▲ improved');

    const group = screen.getByRole('group', { name: 'Filter cases' });
    expect(group).toHaveTextContent('All (5)');
    expect(group).toHaveTextContent('Regressions (1)');
    expect(group).toHaveTextContent('Improvements (1)');
    expect(group).toHaveTextContent('Unchanged (1)');
    expect(group).toHaveTextContent('Flaky / other (2)');

    fireEvent.click(screen.getByRole('button', { name: 'Regressions (1)' }));
    expect(screen.getByText('Case Regressed')).toBeInTheDocument();
    expect(screen.queryByText('Case Improved')).toBeNull();
    expect(screen.queryByText('Case Flaky')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Improvements (1)' }));
    expect(screen.getByText('Case Improved')).toBeInTheDocument();
    expect(screen.queryByText('Case Regressed')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Unchanged (1)' }));
    expect(screen.getByText('Case Same')).toBeInTheDocument();
    expect(screen.queryByText('Case Improved')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Flaky / other (2)' }));
    expect(screen.getByText('Case Flaky')).toBeInTheDocument();
    expect(screen.getByText('Case New')).toBeInTheDocument();
    expect(screen.queryByText('Case Regressed')).toBeNull();
  });

  test('RatesTab shows live sample cost preview on desktop table and reflows to stacked cards on mobile', async () => {
    // Desktop viewport: compact table + live cost preview (100k in * $1 + 100k cache * $0.1 + 20k out * $2 = $0.15).
    render(<Evals rows={undefined} />);
    await screen.findByRole('tab', { name: 'Leaderboard' });
    openMenuItem('Eval actions', 'Model rates');
    expect(await screen.findByText('local/qwen')).toBeInTheDocument();
    const table = screen.getByRole('table');
    expect(table.className).toContain('hidden');
    expect(table.className).toContain('sm:table');
    expect(screen.getByText('$0.15')).toBeInTheDocument();

    // Editing In $/1M updates the live estimate immediately so decimal typos are obvious before saving.
    fireEvent.change(screen.getByLabelText('In $/1M'), { target: { value: '100' } });
    expect(screen.getByText('$10.05')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Cache $/1M'), { target: { value: '10' } });
    expect(screen.getByText('$11.04')).toBeInTheDocument();
  });

  test('RatesTab renders stacked labeled mobile cards with zero horizontal table on narrow viewports', async () => {
    stubViewport(false);
    render(<Evals rows={undefined} />);
    await screen.findByRole('tab', { name: 'Leaderboard' });
    openMenuItem('Eval actions', 'Model rates');
    expect(await screen.findByText('local/qwen')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText('$0.15')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Out $/1M'), { target: { value: '20' } });
    expect(screen.getByText('$0.51')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sentBody('PUT', 'apps/eval/rates/local/qwen')).toMatchObject({ outputPerMillion: 20 }));
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
  });

  test('RatesTab preserves unsaved edits when resizing across the 640px breakpoint', async () => {
    let isWide = true;
    const listeners = new Set<() => void>();
    vi.stubGlobal('matchMedia', (q: string) => ({
      get matches() { return q.includes('coarse') ? !isWide : isWide; },
      addEventListener: (_: string, fn: () => void) => { listeners.add(fn); },
      removeEventListener: (_: string, fn: () => void) => { listeners.delete(fn); },
    }));
    const resizeTo = (wide: boolean) => act(() => {
      isWide = wide;
      listeners.forEach((fn) => fn());
    });

    render(<Evals rows={undefined} />);
    await screen.findByRole('tab', { name: 'Leaderboard' });
    openMenuItem('Eval actions', 'Model rates');
    expect(await screen.findByRole('table')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('In $/1M'), { target: { value: '4.5' } });
    fireEvent.change(screen.getByLabelText('Out $/1M'), { target: { value: '12' } });
    expect(screen.getByText('$0.70')).toBeInTheDocument();

    // Cross below 640px into mobile cards: unsaved edits and live preview survive.
    resizeTo(false);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByLabelText('In $/1M')).toHaveValue(4.5);
    expect(screen.getByLabelText('Out $/1M')).toHaveValue(12);
    expect(screen.getByText('$0.70')).toBeInTheDocument();

    // Cross back above 640px into desktop table and save the preserved edits.
    resizeTo(true);
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByLabelText('In $/1M')).toHaveValue(4.5);
    expect(screen.getByLabelText('Out $/1M')).toHaveValue(12);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sentBody('PUT', 'apps/eval/rates/local/qwen')).toMatchObject({ inputPerMillion: 4.5, outputPerMillion: 12 }));
  });

  test('ComparisonView Start blind review runs sequential server-blinded queue with multi-turn artifacts, reveal, and Human-LLM agreement', async () => {
    routes['POST /apps/eval/comparisons'] = {
      ...REPORT,
      cases: [
        { caseId: 'c1', title: 'Case One', status: 'regressed', baselinePassRate: 1, candidatePassRate: 0, baselineSessionKey: 'eval:r1:c1:0', candidateSessionKey: 'eval:r2:c1:0', baselineActiveMs: 120, candidateActiveMs: 140 },
        { caseId: 'c2', title: 'Case Two', status: 'improved', baselinePassRate: 0, candidatePassRate: 1, baselineSessionKey: 'eval:r1:c2:0', candidateSessionKey: 'eval:r2:c2:0', baselineActiveMs: 150, candidateActiveMs: 110 },
      ],
    };
    routes['GET /apps/eval/comparisons/cmp1/blind-queue'] = {
      comparisonId: 'cmp1',
      datasetId: 'ds1',
      totalCases: 2,
      votedCases: 0,
      abBySource: REPORT.abBySource,
      items: [
        {
          pairToken: 'bp_tok_1',
          caseId: 'c1',
          title: 'Case One',
          alreadyVoted: false,
          positionA: {
            turns: 3, outcome: { status: 'done' }, usage: { input: 300, cacheRead: 0, output: 80 },
            artifacts: {
              'github.review': [
                { version: 1, content: 'Draft v1 review' },
                { version: 2, content: 'Final v2 review' },
              ],
            },
          },
          positionB: {
            turns: 2, outcome: { status: 'done' }, usage: { input: 250, cacheRead: 0, output: 60 },
            artifacts: { 'github.review': [{ version: 1, content: 'Alternative review' }] },
          },
        },
        {
          pairToken: 'bp_tok_2',
          caseId: 'c2',
          title: 'Case Two',
          alreadyVoted: false,
          positionA: { turns: 1, outcome: { status: 'done' }, usage: { input: 100, cacheRead: 0, output: 40 }, artifacts: { 'github.review': [{ version: 1, content: 'Case 2 side A' }] } },
          positionB: { turns: 1, outcome: { status: 'done' }, usage: { input: 100, cacheRead: 0, output: 45 }, artifacts: { 'github.review': [{ version: 1, content: 'Case 2 side B' }] } },
        },
      ],
    };
    routes['POST /apps/eval/ab/blind-vote'] = {
      preference: { id: 'pref_b1', datasetId: 'ds1', caseId: 'c1', leftRunId: 'r1', rightRunId: 'r2', winner: 'right', blind: true },
      revealed: {
        positionA: { runId: 'r2', runName: 'cand-v2', modelLabel: 'local/qwen-cand', role: 'candidate' },
        positionB: { runId: 'r1', runName: 'base-v1', modelLabel: 'local/qwen-base', role: 'baseline' },
        winnerRunId: 'r2',
        winnerName: 'cand-v2',
        winnerModelLabel: 'local/qwen-cand',
      },
      abBySource: {
        human: { wins: 2, ties: 0, losses: 0, total: 2, winRate: 1 },
        llm: { wins: 3, ties: 1, losses: 0, total: 4, winRate: 0.875 },
        agreement: { overlap: 2, exactMatches: 2, exactRate: 1, directionalOverlap: 2, directionalMatches: 2, directionalRate: 1 },
        judges: [],
      },
    };

    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Suites' }));
    await screen.findByText('judge-suite');
    fireEvent.click(screen.getByRole('button', { name: 'cand-v2' }));
    await screen.findByRole('region', { name: 'Comparison report' });

    fireEvent.click(screen.getByRole('button', { name: 'Start blind review' }));
    const panel = await screen.findByRole('region', { name: 'Side-by-side A/B diff' });
    expect(within(panel).getByText('Case 1 of 2')).toBeInTheDocument();
    expect(within(panel).getByText('Response A')).toBeInTheDocument();
    expect(within(panel).getByText('Response B')).toBeInTheDocument();
    expect(within(panel).queryByText(/cand-v2/)).toBeNull();
    // Both revisions of multi-turn artifact are inspectable.
    expect(within(panel).getByText('Final v2 review')).toBeInTheDocument();
    expect(within(panel).getByText('Draft v1 review')).toBeInTheDocument();

    // Vote Prefer A -> calls server blind-vote, reveals model identities + agreement summary.
    fireEvent.click(within(panel).getByRole('button', { name: 'Prefer A' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/ab/blind-vote')).toEqual({ pairToken: 'bp_tok_1', winner: 'a' }));
    expect(await within(panel).findByText('Response A · cand-v2')).toBeInTheDocument();
    expect(within(panel).getByText('Response B · base-v1')).toBeInTheDocument();
    expect(within(panel).getByText('local/qwen-cand')).toBeInTheDocument();
    expect(within(panel).getByText('Human–LLM agreement 100% (n=2)')).toBeInTheDocument();

    // Step through queue with Next / Previous and verify Skip advances too.
    fireEvent.click(within(panel).getByRole('button', { name: 'Next' }));
    expect(within(panel).getByText('Case 2 of 2')).toBeInTheDocument();
    expect(within(panel).getByText('Case 2 side A')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Prefer A' })).toBeEnabled();
    fireEvent.click(within(panel).getByRole('button', { name: 'Previous' }));
    expect(within(panel).getByText('Case 1 of 2')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Prefer A' })).toBeDisabled();
    fireEvent.click(within(panel).getByRole('button', { name: 'Skip' }));
    expect(within(panel).getByText('Case 2 of 2')).toBeInTheDocument();
  });

  test('Start blind review falls back cleanly to client queue when blind-queue endpoint is unavailable and supports blind-mode toggle', async () => {
    routes['GET /apps/eval/comparisons/cmp1/blind-queue'] = new Fail(404, { detail: 'not found' });
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Suites' }));
    await screen.findByText('judge-suite');
    fireEvent.click(screen.getByRole('button', { name: 'cand-v2' }));
    await screen.findByRole('region', { name: 'Comparison report' });

    fireEvent.click(screen.getByRole('button', { name: 'Start blind review' }));
    const panel = await screen.findByRole('region', { name: 'Side-by-side A/B diff' });
    expect(await within(panel).findByText('Base review body')).toBeInTheDocument();
    expect(within(panel).getByText('Response A')).toBeInTheDocument();

    // Toggling blind mode off reveals run names immediately.
    fireEvent.click(within(panel).getByLabelText('Blind mode'));
    expect(within(panel).getByText('Response A · base-v1')).toBeInTheDocument();
    expect(within(panel).getByText('Response B · cand-v2')).toBeInTheDocument();
  });

  test('unblinding a server-swapped item before voting keeps Response A label aligned with Response A content and disables alreadyVoted items', async () => {
    routes['POST /apps/eval/comparisons'] = {
      ...REPORT,
      cases: [
        { caseId: 'c1', title: 'Case One', status: 'regressed', baselinePassRate: 1, candidatePassRate: 0, baselineSessionKey: 'eval:r1:c1:0', candidateSessionKey: 'eval:r2:c1:0', baselineActiveMs: 120, candidateActiveMs: 140 },
        { caseId: 'c2', title: 'Case Two', status: 'improved', baselinePassRate: 0, candidatePassRate: 1, baselineSessionKey: 'eval:r1:c2:0', candidateSessionKey: 'eval:r2:c2:0', baselineActiveMs: 150, candidateActiveMs: 110 },
      ],
    };
    routes['GET /apps/eval/comparisons/cmp1/blind-queue'] = {
      comparisonId: 'cmp1',
      datasetId: 'ds1',
      totalCases: 2,
      votedCases: 1,
      abBySource: REPORT.abBySource,
      items: [
        {
          // Server swapped A=candidate, B=baseline while unblinded client shows A=baseline, B=candidate.
          pairToken: 'bp_swapped_1',
          caseId: 'c1',
          title: 'Case One',
          alreadyVoted: false,
          positionA: { turns: 4, outcome: { status: 'done' }, usage: { input: 500, cacheRead: 200, output: 120 }, artifacts: { 'github.review': [{ version: 1, content: 'Server-swapped cand content' }] } },
          positionB: { turns: 3, outcome: { status: 'done' }, usage: { input: 400, cacheRead: 100, output: 90 }, artifacts: { 'github.review': [{ version: 1, content: 'Server-swapped base content' }] } },
        },
        {
          pairToken: 'bp_already_2',
          caseId: 'c2',
          title: 'Case Two',
          alreadyVoted: true,
          positionA: { turns: 1, outcome: { status: 'done' }, usage: { input: 100, cacheRead: 0, output: 40 }, artifacts: { 'github.review': [{ version: 1, content: 'Already judged A' }] } },
          positionB: { turns: 1, outcome: { status: 'done' }, usage: { input: 100, cacheRead: 0, output: 45 }, artifacts: { 'github.review': [{ version: 1, content: 'Already judged B' }] } },
        },
      ],
    };

    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Suites' }));
    await screen.findByText('judge-suite');
    fireEvent.click(screen.getByRole('button', { name: 'cand-v2' }));
    await screen.findByRole('region', { name: 'Comparison report' });

    fireEvent.click(screen.getByRole('button', { name: 'Start blind review' }));
    const panel = await screen.findByRole('region', { name: 'Side-by-side A/B diff' });
    expect(within(panel).getByText('Server-swapped cand content')).toBeInTheDocument();

    // Unblind before voting -> switches to client slots (A=base-v1/Base review body, B=cand-v2/LGTM review body).
    fireEvent.click(within(panel).getByLabelText('Blind mode'));
    expect(await within(panel).findByText('Base review body')).toBeInTheDocument();
    expect(within(panel).getByText('Response A · base-v1')).toBeInTheDocument();

    // Vote on the unblinded item -> Response A MUST stay base-v1 with Base review body (not revert to server-swapped cand content).
    fireEvent.click(within(panel).getByRole('button', { name: 'Prefer A' }));
    await waitFor(() => expect(sentBody('POST', 'apps/eval/preferences')).toMatchObject({ datasetId: 'ds1', caseId: 'c1', leftRunId: 'r1', rightRunId: 'r2', winner: 'left', blind: false }));
    expect(within(panel).getByText('Response A · base-v1')).toBeInTheDocument();
    expect(within(panel).getByText('Base review body')).toBeInTheDocument();
    expect(within(panel).queryByText('Server-swapped cand content')).toBeNull();

    // Stepping to alreadyVoted item disables voting and shows "Already judged".
    fireEvent.click(within(panel).getByRole('button', { name: 'Next' }));
    expect(within(panel).getByText('Case 2 of 2')).toBeInTheDocument();
    expect(within(panel).getByRole('status')).toHaveTextContent('Already judged');
    expect(within(panel).getByRole('button', { name: 'Prefer A' })).toBeDisabled();
    expect(within(panel).getByRole('button', { name: 'Tie' })).toBeDisabled();
    expect(within(panel).getByRole('button', { name: 'Prefer B' })).toBeDisabled();
  });

  test('RunList renders Mallard Meter progress bars with trial counts and pass-so-far for running and queued arms', async () => {
    routes['GET /apps/eval/runs'] = {
      runs: [
        {
          ...RUNS[1],
          id: 'r-arm-1',
          name: 'matrix · qwen4',
          status: 'running',
          summary: undefined,
          progress: { totalTrials: 10, completedTrials: 6, failedTrials: 0, passedTrials: 5, runningTrials: 1 },
        },
        {
          ...RUNS[1],
          id: 'r-arm-2',
          name: 'matrix · flash',
          status: 'queued',
          summary: undefined,
          progress: { totalTrials: 10, completedTrials: 0, failedTrials: 0, passedTrials: 0, runningTrials: 0 },
        },
      ],
    };
    render(<Evals rows={undefined} />);
    expect(await screen.findByText('matrix · qwen4')).toBeInTheDocument();
    expect(screen.getByText('matrix · flash')).toBeInTheDocument();

    const runningSection = screen.getByRole('region', { name: 'Running' });
    const bars = within(runningSection).getAllByRole('progressbar');
    expect(bars).toHaveLength(2);
    expect(bars[0]).toHaveAttribute('aria-valuenow', '6');
    expect(bars[0]).toHaveAttribute('aria-valuemax', '10');
    expect(within(runningSection).getByText('6/10 trials · 60% · 5/6 passed')).toBeInTheDocument();
    expect(bars[1]).toHaveAttribute('aria-valuenow', '0');
    expect(bars[1]).toHaveAttribute('aria-valuemax', '10');
    expect(within(runningSection).getByText('0/10 trials · 0%')).toBeInTheDocument();
  });

  test('ComparisonView renders Human-LLM Agreement strip with observed %, Cohen kappa, and paired count when pairedCount > 0 and hides it at 0', async () => {
    routes['GET /apps/eval/comparisons/cmp1/agreement'] = {
      comparisonId: 'cmp1',
      leftRunId: 'r1',
      rightRunId: 'r2',
      pairedCount: 5,
      humanCount: 6,
      llmCount: 5,
      observedAgreement: 0.8,
      expectedAgreement: 0.36,
      kappa: 0.6875,
      confusionMatrix: {
        left: { left: 2, right: 0, tie: 0 },
        right: { left: 0, right: 2, tie: 1 },
        tie: { left: 0, right: 0, tie: 0 },
      },
      byJudge: {},
    };
    const { unmount } = render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Suites' }));
    await screen.findByText('judge-suite');
    fireEvent.click(screen.getByRole('button', { name: 'cand-v2' }));
    await screen.findByRole('region', { name: 'Comparison report' });

    const strip = await screen.findByRole('region', { name: 'Human-LLM agreement' });
    expect(strip).toHaveTextContent('Human–LLM agreement');
    expect(strip).toHaveTextContent('Observed 80%');
    expect(strip).toHaveTextContent('κ 0.69');
    expect(strip).toHaveTextContent('5 paired');
    unmount();

    routes['GET /apps/eval/comparisons/cmp1/agreement'] = {
      comparisonId: 'cmp1',
      leftRunId: 'r1',
      rightRunId: 'r2',
      pairedCount: 0,
      humanCount: 2,
      llmCount: 0,
      observedAgreement: null,
      expectedAgreement: null,
      kappa: null,
      confusionMatrix: {
        left: { left: 0, right: 0, tie: 0 },
        right: { left: 0, right: 0, tie: 0 },
        tie: { left: 0, right: 0, tie: 0 },
      },
      byJudge: {},
    };
    render(<Evals rows={undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Suites' }));
    await screen.findByText('judge-suite');
    fireEvent.click(screen.getByRole('button', { name: 'cand-v2' }));
    await screen.findByRole('region', { name: 'Comparison report' });
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === 'apps/eval/comparisons/cmp1/agreement')).toBe(true));
    expect(screen.queryByRole('region', { name: 'Human-LLM agreement' })).toBeNull();
  });
});
