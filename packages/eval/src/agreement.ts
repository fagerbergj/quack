import type { AbPreference, AbWinner, AgreementMetrics, AgreementReport, ConfusionMatrix } from './types.ts';

const WINNERS: readonly AbWinner[] = ['left', 'right', 'tie'];

function round4(n: number): number {
  const v = Math.round(n * 10_000) / 10_000;
  return v === 0 ? 0 : v;
}

function flipWinner(w: AbWinner): AbWinner {
  if (w === 'left') return 'right';
  if (w === 'right') return 'left';
  return 'tie';
}

function emptyMatrix(): ConfusionMatrix {
  return {
    left: { left: 0, right: 0, tie: 0 },
    right: { left: 0, right: 0, tie: 0 },
    tie: { left: 0, right: 0, tie: 0 },
  };
}

type PreferenceInput = AbPreference & { judge?: string };

function classifyPreference(p: PreferenceInput): { kind: 'human' } | { kind: 'llm'; judgeModel: string } {
  if (p.source === 'human' || p.judge === 'human') return { kind: 'human' };
  if (p.source === 'llm') return { kind: 'llm', judgeModel: p.judgeModel ?? p.judge ?? 'unknown' };
  if (p.judgeModel && p.judgeModel !== 'human') return { kind: 'llm', judgeModel: p.judgeModel };
  if (p.judge && p.judge !== 'human') return { kind: 'llm', judgeModel: p.judge };
  return { kind: 'human' };
}

function normalizePair(
  p: AbPreference,
  fixed?: { leftRunId: string; rightRunId: string },
): { key: string; winner: AbWinner } | undefined {
  if (fixed) {
    if (p.leftRunId === fixed.leftRunId && p.rightRunId === fixed.rightRunId) {
      return { key: `${p.datasetId}\0${p.caseId}\0${fixed.leftRunId}\0${fixed.rightRunId}`, winner: p.winner };
    }
    if (p.leftRunId === fixed.rightRunId && p.rightRunId === fixed.leftRunId) {
      return { key: `${p.datasetId}\0${p.caseId}\0${fixed.leftRunId}\0${fixed.rightRunId}`, winner: flipWinner(p.winner) };
    }
    return undefined;
  }
  const reversed = p.leftRunId > p.rightRunId;
  const a = reversed ? p.rightRunId : p.leftRunId;
  const b = reversed ? p.leftRunId : p.rightRunId;
  return { key: `${p.datasetId}\0${p.caseId}\0${a}\0${b}`, winner: reversed ? flipWinner(p.winner) : p.winner };
}

function keepNewest(map: Map<string, { winner: AbWinner; createdAt: string }>, key: string, winner: AbWinner, createdAt: string): void {
  const prev = map.get(key);
  if (!prev || createdAt > prev.createdAt) map.set(key, { winner, createdAt });
}

function metricsFromPairs(pairs: Array<[AbWinner, AbWinner]>, humanCount: number, llmCount: number): AgreementMetrics {
  const confusionMatrix = emptyMatrix();
  for (const [h, l] of pairs) confusionMatrix[h][l]++;
  const pairedCount = pairs.length;
  if (pairedCount === 0) {
    return { pairedCount: 0, humanCount, llmCount, observedAgreement: null, expectedAgreement: null, kappa: null, confusionMatrix };
  }
  let diag = 0;
  let peNum = 0;
  for (const c of WINNERS) {
    diag += confusionMatrix[c][c];
    const hMarg = WINNERS.reduce((s, col) => s + confusionMatrix[c][col], 0);
    const lMarg = WINNERS.reduce((s, row) => s + confusionMatrix[row][c], 0);
    peNum += hMarg * lMarg;
  }
  const po = diag / pairedCount;
  const pe = peNum / (pairedCount * pairedCount);
  const denom = 1 - pe;
  const kappa = Math.abs(denom) < 1e-12 ? null : round4((po - pe) / denom);
  return { pairedCount, humanCount, llmCount, observedAgreement: round4(po), expectedAgreement: round4(pe), kappa, confusionMatrix };
}

/** Computes human-vs-LLM inter-rater agreement (observed, expected, Cohen's kappa, 3x3 confusion matrix, and per-judge breakdown). */
export function computeAgreement(
  preferences: PreferenceInput[],
  opts?: { leftRunId?: string; rightRunId?: string },
): AgreementReport {
  const fixed = opts?.leftRunId && opts?.rightRunId ? { leftRunId: opts.leftRunId, rightRunId: opts.rightRunId } : undefined;
  const humanByKey = new Map<string, { winner: AbWinner; createdAt: string }>();
  const llmByJudge = new Map<string, Map<string, { winner: AbWinner; createdAt: string }>>();

  for (const p of preferences) {
    const norm = normalizePair(p, fixed);
    if (!norm) continue;
    const role = classifyPreference(p);
    if (role.kind === 'human') {
      keepNewest(humanByKey, norm.key, norm.winner, p.createdAt);
    } else {
      let byKey = llmByJudge.get(role.judgeModel);
      if (!byKey) {
        byKey = new Map();
        llmByJudge.set(role.judgeModel, byKey);
      }
      keepNewest(byKey, norm.key, norm.winner, p.createdAt);
    }
  }

  const byJudge: Record<string, AgreementMetrics> = {};
  const allPairs: Array<[AbWinner, AbWinner]> = [];
  let totalLlmCount = 0;
  for (const judgeModel of [...llmByJudge.keys()].sort((a, b) => a.localeCompare(b))) {
    const map = llmByJudge.get(judgeModel)!;
    const pairs: Array<[AbWinner, AbWinner]> = [];
    for (const [key, entry] of map) {
      const h = humanByKey.get(key);
      if (h) pairs.push([h.winner, entry.winner]);
    }
    byJudge[judgeModel] = metricsFromPairs(pairs, humanByKey.size, map.size);
    allPairs.push(...pairs);
    totalLlmCount += map.size;
  }

  return { ...metricsFromPairs(allPairs, humanByKey.size, totalLlmCount), byJudge };
}
