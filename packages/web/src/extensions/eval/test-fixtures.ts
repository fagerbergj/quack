import { fireEvent, screen } from '@testing-library/react';
import { expect } from 'vitest';
import { fetchMock } from '../../test-harness.ts';
import type { BlindArtifact, ComparisonAgreement, EvalRun, EvalSuite, LeaderboardEntry, LeaderboardRow, RunSummary } from './api.ts';

export const mkSummary = (over: Partial<RunSummary> = {}): RunSummary => ({
  totalTrials: 2, completedTrials: 2, failedTrials: 0, passedTrials: 2, passRate: 1,
  meanScore: 0.95, medianActiveMs: 120, p90ActiveMs: 150, medianJudgeMs: 120,
  totalCostUsd: 0.01, totalRequests: 2, ...over,
});

export const mkRun = (id: string, over: Partial<EvalRun> = {}): EvalRun => ({
  id, track: 'judge', name: id, status: 'completed', gitSha: 'aaaa1111',
  subject: {}, datasetId: 'ds1', datasetVersion: 1, repeat: 1, isBaseline: false,
  createdAt: '2026-11-28T00:00:00Z', ...over,
});

export const mkSuite = (id: string, name: string, over: Partial<EvalSuite> = {}): EvalSuite => ({
  id, name, track: 'agent', datasetId: 'ds1', datasetVersion: 'latest', defaultRepeat: 1,
  createdAt: '2026-11-28T00:00:00Z', ...over,
});

export const mkDataset = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, track: 'agent' as const, description: '', latestVersion: 1, draftCount: 0,
  createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z', ...over,
});

export const mkLbRow = (modelKey: string, over: Partial<LeaderboardRow> = {}): LeaderboardRow => ({
  rank: 1, modelKey, modelLabel: modelKey, suitesCovered: 1, totalSuites: 1,
  passedTrials: 10, totalTrials: 10, passRate: 1, meanScore: 0.95, medianActiveMs: 1200,
  costPerTaskUsd: 0.01, tokensPerActiveSec: 88, cacheHitRate: 0.84, timeoutTrials: 0,
  humanWins: 8, humanTies: 1, humanLosses: 1, abWinRate: 0.85,
  paretoCost: true, paretoSpeed: true, suites: {}, ...over,
});

export const mkLbEntry = (modelId: string, over: Partial<LeaderboardEntry> = {}): LeaderboardEntry => ({
  modelId, displayName: modelId,
  correctness: { passRate: 1, meanScore: 0.95, suiteCoverage: { coveredSuites: 1, totalSuites: 1, coverageRate: 1 }, trials: 10 },
  systems: { medianActiveLatencyMs: 1200, tokensPerActiveSec: 88, cacheHitRate: 0.84, timeoutTrials: 0, timeoutRate: 0, costPerTaskUsd: 0.01 },
  preference: { rating: 1580, ratingCi: { low: 1556, high: 1604 }, voteCount: 10, provisional: false, wins: 8, ties: 1, losses: 1, winRate: 0.85, meanMargin: 0.6, ratingMethod: 'bradley-terry' },
  tasteAlignedJudge: null,
  pareto: { isParetoOptimal: true, dominatedBy: [] },
  freshnessSummary: { current: 1, stale: 0, missing: 0, total: 1 },
  suites: [], ...over,
});

export const ZERO_CM = { left: { left: 0, right: 0, tie: 0 }, right: { left: 0, right: 0, tie: 0 }, tie: { left: 0, right: 0, tie: 0 } };

export const mkAgreement = (over: Partial<ComparisonAgreement> = {}): ComparisonAgreement => ({
  pairedCount: 0, humanCount: 0, llmCount: 0, observedAgreement: null, expectedAgreement: null,
  kappa: null, confusionMatrix: ZERO_CM, byJudge: {}, ...over,
});

export const mkArt = (content: string | null, over: Partial<BlindArtifact> = {}): BlindArtifact => ({
  kind: 'text', renderModality: 'text', previewUrl: null, sourceUrl: null, content, ...over,
});

export const mkContract = (kind: string, document: unknown, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    kind, title: 'Contract', version: 1,
    intent: { purpose: 'Purpose', nonGoals: [], audience: 'web', consumers: [], guarantees: [] },
    document, choices: [], ...over,
  });

export const mkPair = (pairToken: string, contentA: string | null, contentB: string | null, over: Record<string, unknown> = {}) => ({
  pairToken, expiresAt: '2026-12-24T10:00:00Z', datasetId: 'ds1', caseId: 'c1', prompt: 'Case One', exhausted: false,
  sideA: { position: 'a' as const, artifact: mkArt(contentA) },
  sideB: { position: 'b' as const, artifact: mkArt(contentB) },
  progress: { eligiblePairs: 2, votedPairs: 0, remainingPairs: 2, exhausted: false },
  ...over,
});

export function sentBody(method: string, path: string) {
  const hit = fetchMock.mock.calls.find(([u, init]) => String(u) === path && (init?.method ?? 'GET') === method);
  expect(hit, `expected ${method} ${path}`).toBeDefined();
  return typeof hit?.[1]?.body === 'string' ? JSON.parse(hit[1].body) : undefined;
}

export function openMenuItem(menuLabel: string, itemLabel: string) {
  fireEvent.click(screen.getByRole('button', { name: menuLabel }));
  fireEvent.click(screen.getByRole('menuitem', { name: itemLabel }));
}
