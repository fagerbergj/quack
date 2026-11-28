import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { Evals } from './Evals.tsx';

afterEach(() => {
  vi.unstubAllGlobals();
});

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('renders runs, opens comparison report with session links, and switches tabs', async () => {
  const runs = [
    { id: 'r1', track: 'judge', name: 'base-v1', status: 'completed', gitSha: 'aaaa1111', subject: {}, datasetId: 'ds1', datasetVersion: 1, repeat: 1, isBaseline: true, baselineTag: 'gold', summary: { totalTrials: 2, completedTrials: 2, failedTrials: 0, passedTrials: 2, passRate: 1, meanScore: 0.95, medianActiveMs: 120, p90ActiveMs: 150, medianJudgeMs: 120, totalCostUsd: 0.01, totalRequests: 2 }, createdAt: '2026-11-28T00:00:00Z' },
    { id: 'r2', track: 'judge', name: 'cand-v2', status: 'completed', gitSha: 'bbbb2222', subject: {}, datasetId: 'ds1', datasetVersion: 1, repeat: 1, isBaseline: false, summary: { totalTrials: 2, completedTrials: 2, failedTrials: 0, passedTrials: 1, passRate: 0.5, meanScore: 0.7, medianActiveMs: 140, p90ActiveMs: 180, medianJudgeMs: 140, totalCostUsd: 0.012, totalRequests: 2 }, createdAt: '2026-11-28T01:00:00Z' },
  ];
  const datasets = [{ id: 'ds1', name: 'judge-core', track: 'judge', description: 'core', latestVersion: 1, draftCount: 1, createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z' }];
  const models = [{ provider: 'local', modelId: 'qwen', rate: { provider: 'local', modelId: 'qwen', inputPerMillion: 1, cacheReadPerMillion: 0, cacheWritePerMillion: 0, outputPerMillion: 2, reasoningPerMillion: 0 } }];

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith('apps/eval/runs')) return jsonRes({ runs });
    if (u === 'apps/eval/suites') return jsonRes({ suites: [{ id: 's1', name: 'judge-suite', track: 'judge', datasetId: 'ds1', datasetVersion: 1, defaultRepeat: 1, createdAt: '2026-11-28T00:00:00Z' }] });
    if (u === 'apps/eval/datasets') return jsonRes({ datasets });
    if (u === 'apps/eval/datasets/ds1/versions') return jsonRes({ versions: [{ datasetId: 'ds1', version: 1, note: 'init', caseHashes: ['h1'], createdAt: '2026-11-28T00:00:00Z' }], drafts: [{ hash: 'h2', id: 'c2', datasetId: 'ds1', track: 'judge', title: 'Draft case', tags: [], body: {}, labels: {}, draft: true, createdAt: '2026-11-28T00:00:00Z' }] });
    if (u === 'apps/eval/models') return jsonRes({ models, rates: [] });
    if (u === 'apps/eval/comparisons' && init?.method === 'POST') {
      return jsonRes({
        id: 'cmp1', track: 'judge', baselineRunId: 'r1', candidateRunId: 'r2', verdict: 'regression',
        warnings: [{ code: 'git-sha-change', message: 'Code revision changed' }],
        baseline: { id: 'r1', name: 'base-v1', gitSha: 'aaaa1111', summary: runs[0]!.summary },
        candidate: { id: 'r2', name: 'cand-v2', gitSha: 'bbbb2222', summary: runs[1]!.summary },
        deltas: { passRate: -0.5, meanScore: -0.25, costUsd: 0.002, medianActiveMs: 20, p90ActiveMs: 30, f1: null, escalationRate: null },
        cases: [{ caseId: 'c1', title: 'Case 1', status: 'regressed', baselinePassRate: 1, candidatePassRate: 0, baselineSessionKey: 'eval:r1:c1:0', candidateSessionKey: 'eval:r2:c1:0', baselineActiveMs: 120, candidateActiveMs: 140 }],
        checks: [{ check: 'quality.valid', baselineMetRate: 1, candidateMetRate: 0.5, deltaMetRate: -0.5, candidateEscalationRate: 0.1 }],
      }, 201);
    }
    return jsonRes({});
  }));

  render(<Evals rows={undefined} />);
  expect(await screen.findByText('base-v1')).toBeInTheDocument();
  expect(screen.getByText('gold')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  expect(await screen.findByRole('region', { name: 'Comparison report' })).toBeInTheDocument();
  expect(screen.getByText('regression')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'cand' })).toHaveAttribute('href', '#/s/eval%3Ar2%3Ac1%3A0');

  fireEvent.click(screen.getByRole('tab', { name: 'Suites' }));
  expect(await screen.findByText('judge-suite')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('tab', { name: 'Datasets' }));
  expect(await screen.findByText('Draft case')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('tab', { name: 'Model rates' }));
  expect(await screen.findByText('local/qwen')).toBeInTheDocument();
});

test('shows a calm message when the eval extension is not mounted', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => jsonRes({ detail: 'no such app' }, 404)));
  render(<Evals rows={undefined} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Eval extension is not mounted.');
});
