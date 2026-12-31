import { deriveArenaWinner, scoreFromPreference } from './bradley-terry.ts';
import type {
  AbPreference,
  AbWinner,
  AgreementDisagreement,
  AgreementJudgeBreakdown,
  AgreementMetrics,
  AgreementModalityBreakdown,
  AgreementReport,
  ArenaConfusionMatrix,
  ConfusionMatrix,
  GradedAlignment,
  JudgeKind,
  Modality,
  TasteAgreementComparison,
} from './types.ts';

const WINNERS: readonly AbWinner[] = ['left', 'right', 'tie'];
const DEFAULT_DISAGREEMENT_LIMIT = 20;
const MAX_DISAGREEMENT_LIMIT = 50;

function round4(n: number): number {
  const v = Math.round(n * 10_000) / 10_000;
  return v === 0 ? 0 : v;
}

function flipWinner(w: AbWinner): AbWinner {
  return w === 'left' ? 'right' : w === 'right' ? 'left' : 'tie';
}

function emptyMatrix(): ConfusionMatrix {
  return {
    left: { left: 0, right: 0, tie: 0 },
    right: { left: 0, right: 0, tie: 0 },
    tie: { left: 0, right: 0, tie: 0 },
  };
}

function toArenaMatrix(m: ConfusionMatrix): ArenaConfusionMatrix {
  return {
    a: { a: m.left.left, b: m.left.right, tie: m.left.tie },
    b: { a: m.right.left, b: m.right.right, tie: m.right.tie },
    tie: { a: m.tie.left, b: m.tie.right, tie: m.tie.tie },
  };
}

type PreferenceInput = AbPreference & { judge?: string };
type NormEntry = {
  datasetId: string; caseId: string; leftRunId: string; rightRunId: string;
  winner: AbWinner; score: number; createdAt: string;
  modality: Modality; judgeKind: JudgeKind; tasteProfileVersion: number | null; why: string | null;
};
type PairedSample = {
  datasetId: string; caseId: string; judgeModel: string; humanWinner: AbWinner; llmWinner: AbWinner;
  humanScore: number; llmScore: number; modality: Modality; tasteVersion: number | null;
  humanWhy: string | null; judgeReason: string | null; createdAt: string;
  leftRunId?: string; rightRunId?: string; leftModel?: string; rightModel?: string; caseTitle?: string;
};

function classifyPreference(p: PreferenceInput): { kind: 'human' } | { kind: 'llm'; judgeModel: string; judgeKind: JudgeKind } {
  if (p.source === 'human' || p.judge === 'human') return { kind: 'human' };
  const judgeKind: JudgeKind = p.judgeKind === 'classifier' ? 'classifier' : 'llm';
  if (p.source === 'llm') return { kind: 'llm', judgeModel: p.judgeModel ?? p.judge ?? 'unknown', judgeKind };
  if (p.judgeModel && p.judgeModel !== 'human') return { kind: 'llm', judgeModel: p.judgeModel, judgeKind };
  if (p.judge && p.judge !== 'human') return { kind: 'llm', judgeModel: p.judge, judgeKind };
  return { kind: 'human' };
}

function normalizePair(
  p: AbPreference,
  fixed?: { leftRunId: string; rightRunId: string },
): { key: string; winner: AbWinner; score: number; leftRunId: string; rightRunId: string } | undefined {
  const baseScore = scoreFromPreference(p);
  if (fixed) {
    if (p.leftRunId === fixed.leftRunId && p.rightRunId === fixed.rightRunId) {
      return { key: `${p.datasetId}\0${p.caseId}\0${fixed.leftRunId}\0${fixed.rightRunId}`, winner: p.winner, score: baseScore, leftRunId: fixed.leftRunId, rightRunId: fixed.rightRunId };
    }
    if (p.leftRunId === fixed.rightRunId && p.rightRunId === fixed.leftRunId) {
      return { key: `${p.datasetId}\0${p.caseId}\0${fixed.leftRunId}\0${fixed.rightRunId}`, winner: flipWinner(p.winner), score: -baseScore, leftRunId: fixed.leftRunId, rightRunId: fixed.rightRunId };
    }
    return undefined;
  }
  const reversed = p.leftRunId > p.rightRunId;
  const [a, b] = reversed ? [p.rightRunId, p.leftRunId] : [p.leftRunId, p.rightRunId];
  return {
    key: `${p.datasetId}\0${p.caseId}\0${a}\0${b}`,
    winner: reversed ? flipWinner(p.winner) : p.winner,
    score: reversed ? -baseScore : baseScore,
    leftRunId: a,
    rightRunId: b,
  };
}

function keepNewest(map: Map<string, NormEntry>, key: string, entry: NormEntry): void {
  const prev = map.get(key);
  if (!prev || entry.createdAt > prev.createdAt) map.set(key, entry);
}

function metricsFromPairs(pairs: Array<[AbWinner, AbWinner]>, humanCount: number, llmCount: number): AgreementMetrics {
  const confusionMatrix = emptyMatrix();
  for (const [h, l] of pairs) confusionMatrix[h][l]++;
  const pairedCount = pairs.length;
  const matrix = toArenaMatrix(confusionMatrix);
  if (pairedCount === 0) {
    return { pairedCount: 0, n: 0, humanCount, llmCount, observedAgreement: null, expectedAgreement: null, kappa: null, confusionMatrix, matrix };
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
  return { pairedCount, n: pairedCount, humanCount, llmCount, observedAgreement: round4(po), expectedAgreement: round4(pe), kappa, confusionMatrix, matrix };
}

function pearsonCorrelation(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 2) return null;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let [num, dx2, dy2] = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom < 1e-12 ? null : round4(num / denom);
}

function computeGradedAlignment(samples: PairedSample[]): GradedAlignment {
  const n = samples.length;
  if (n === 0) {
    return { n: 0, meanAbsoluteDifference: null, meanSignedDifference: null, correlation: null, withinDeadZoneRate: null };
  }
  let absDiff = 0;
  let signedDiff = 0;
  let deadZoneMatches = 0;
  const hs: number[] = [];
  const ls: number[] = [];
  for (const s of samples) {
    absDiff += Math.abs(s.llmScore - s.humanScore);
    signedDiff += s.llmScore - s.humanScore;
    if (deriveArenaWinner(s.humanScore) === deriveArenaWinner(s.llmScore)) deadZoneMatches++;
    hs.push(s.humanScore);
    ls.push(s.llmScore);
  }
  return {
    n,
    meanAbsoluteDifference: round4(absDiff / n),
    meanSignedDifference: round4(signedDiff / n),
    correlation: pearsonCorrelation(hs, ls),
    withinDeadZoneRate: round4(deadZoneMatches / n),
  };
}

function buildTasteComparison(samples: PairedSample[], humanCount: number): TasteAgreementComparison {
  const withSamples = samples.filter((s) => s.tasteVersion !== null);
  const withoutSamples = samples.filter((s) => s.tasteVersion === null);
  const withTaste = withSamples.length > 0
    ? metricsFromPairs(withSamples.map((s) => [s.humanWinner, s.llmWinner]), humanCount, withSamples.length)
    : null;
  const withoutTaste = withoutSamples.length > 0
    ? metricsFromPairs(withoutSamples.map((s) => [s.humanWinner, s.llmWinner]), humanCount, withoutSamples.length)
    : null;
  const deltaKappa = withTaste?.kappa != null && withoutTaste?.kappa != null ? round4(withTaste.kappa - withoutTaste.kappa) : null;
  const deltaObservedAgreement = withTaste?.observedAgreement != null && withoutTaste?.observedAgreement != null
    ? round4(withTaste.observedAgreement - withoutTaste.observedAgreement)
    : null;
  const versions = [...new Set(withSamples.map((s) => s.tasteVersion!).filter((v) => v > 0))].sort((a, b) => a - b);
  return {
    withTaste,
    withoutTaste,
    deltaKappa,
    deltaObservedAgreement,
    withTasteGradedAlignment: computeGradedAlignment(withSamples),
    withoutTasteGradedAlignment: computeGradedAlignment(withoutSamples),
    tasteProfileVersions: versions,
  };
}

function formatPreferenceWhy(p: Pick<AbPreference, 'why' | 'note' | 'tags'>): string | null {
  const text = (p.why ?? p.note ?? '').trim();
  const tags = p.tags?.length ? p.tags.join(', ') : '';
  return [text, tags].filter(Boolean).join(' — ') || null;
}

function bucketPreferences(
  preferences: PreferenceInput[],
  fixed?: { leftRunId: string; rightRunId: string },
) {
  const humanByKey = new Map<string, NormEntry>();
  const llmByJudge = new Map<string, { judgeKind: JudgeKind; entries: Map<string, NormEntry> }>();
  for (const p of preferences) {
    const norm = normalizePair(p, fixed);
    if (!norm) continue;
    const role = classifyPreference(p);
    const entry: NormEntry = {
      datasetId: p.datasetId, caseId: p.caseId, leftRunId: norm.leftRunId, rightRunId: norm.rightRunId,
      winner: norm.winner, score: norm.score, createdAt: p.createdAt,
      modality: p.modality ?? 'prose',
      judgeKind: role.kind === 'llm' ? role.judgeKind : 'llm',
      tasteProfileVersion: p.tasteProfileVersion ?? null,
      why: formatPreferenceWhy(p),
    };
    if (role.kind === 'human') {
      keepNewest(humanByKey, norm.key, entry);
      continue;
    }
    const bucket = llmByJudge.get(role.judgeModel) ?? { judgeKind: role.judgeKind, entries: new Map() };
    if (role.judgeKind === 'classifier') bucket.judgeKind = 'classifier';
    llmByJudge.set(role.judgeModel, bucket);
    // Keep with-taste and without-taste verdicts for the same judge separate so both appear in tasteComparison.
    keepNewest(bucket.entries, `${norm.key}\0${entry.tasteProfileVersion !== null ? 't' : 'b'}`, entry);
  }
  return { humanByKey, llmByJudge };
}

function buildModalityBreakdown(allSamples: PairedSample[], humanCount: number): AgreementModalityBreakdown[] {
  const byModMap = new Map<Modality, PairedSample[]>();
  for (const s of allSamples) {
    const list = byModMap.get(s.modality) ?? [];
    list.push(s);
    byModMap.set(s.modality, list);
  }
  return [...byModMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([modality, list]) => ({
      modality,
      metrics: metricsFromPairs(list.map((s) => [s.humanWinner, s.llmWinner]), humanCount, list.length),
      gradedAlignment: computeGradedAlignment(list),
    }));
}

function collectDisagreements(allSamples: PairedSample[], limit = DEFAULT_DISAGREEMENT_LIMIT): AgreementDisagreement[] {
  const bounded = Math.min(MAX_DISAGREEMENT_LIMIT, Math.max(0, Math.floor(limit)));
  const hasTaste = allSamples.some((s) => s.tasteVersion !== null);
  const pool = hasTaste ? allSamples.filter((s) => s.tasteVersion !== null) : allSamples;
  return pool
    .filter((s) => s.humanWinner !== s.llmWinner)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, bounded)
    .map((s) => ({
      caseId: s.caseId, datasetId: s.datasetId, modality: s.modality, judgeModel: s.judgeModel,
      humanWinner: s.humanWinner, judgeWinner: s.llmWinner,
      humanWhy: s.humanWhy, judgeReason: s.judgeReason, tasteProfileVersion: s.tasteVersion,
      ...(s.leftRunId && { leftRunId: s.leftRunId }),
      ...(s.rightRunId && { rightRunId: s.rightRunId }),
      ...(s.leftModel && { leftModel: s.leftModel }),
      ...(s.rightModel && { rightModel: s.rightModel }),
      ...(s.caseTitle && { caseTitle: s.caseTitle }),
    }));
}

function resolvedHumanCount(
  humanByKey: Map<string, NormEntry>,
  llmByJudge: Map<string, { judgeKind: JudgeKind; entries: Map<string, NormEntry> }>,
  filterMod: Modality | undefined,
): number {
  if (!filterMod) return humanByKey.size;
  const llmModsByKey = new Map<string, Set<Modality>>();
  for (const { entries } of llmByJudge.values()) {
    for (const [subKey, entry] of entries) {
      const baseKey = subKey.slice(0, subKey.lastIndexOf('\0'));
      let mods = llmModsByKey.get(baseKey);
      if (!mods) { mods = new Set(); llmModsByKey.set(baseKey, mods); }
      mods.add(entry.modality);
    }
  }
  let count = 0;
  for (const [k, h] of humanByKey) {
    if (h.modality !== 'prose') {
      if (h.modality === filterMod) count++;
    } else {
      const mods = llmModsByKey.get(k);
      if (mods ? mods.has(filterMod) : filterMod === 'prose') count++;
    }
  }
  return count;
}

function pairJudgeEntries(
  judgeModel: string,
  entries: Map<string, NormEntry>,
  humanByKey: Map<string, NormEntry>,
  filterMod: Modality | undefined,
): { samples: PairedSample[]; llmCount: number } {
  const samples: PairedSample[] = [];
  let llmCount = 0;
  for (const [subKey, entry] of entries) {
    const h = humanByKey.get(subKey.slice(0, subKey.lastIndexOf('\0')));
    const effectiveModality = h && h.modality !== 'prose' ? h.modality : entry.modality;
    if (filterMod && effectiveModality !== filterMod) continue;
    llmCount++;
    if (!h) continue;
    samples.push({
      datasetId: h.datasetId, caseId: h.caseId, leftRunId: h.leftRunId, rightRunId: h.rightRunId,
      judgeModel, humanWinner: h.winner, llmWinner: entry.winner,
      humanScore: h.score, llmScore: entry.score,
      modality: effectiveModality,
      tasteVersion: entry.tasteProfileVersion, humanWhy: h.why, judgeReason: entry.why, createdAt: entry.createdAt,
    });
  }
  return { samples, llmCount };
}

/** Computes human-vs-judge agreement (Cohen's kappa, confusion matrix, graded alignment, by-modality, and with/without taste comparison). */
export function computeAgreement(
  preferences: PreferenceInput[],
  opts?: { leftRunId?: string; rightRunId?: string; modality?: Modality; disagreementLimit?: number; now?: () => Date },
): AgreementReport {
  const fixed = opts?.leftRunId && opts?.rightRunId ? { leftRunId: opts.leftRunId, rightRunId: opts.rightRunId } : undefined;
  const { humanByKey, llmByJudge } = bucketPreferences(preferences, fixed);
  const filterMod = opts?.modality;
  const humanCount = resolvedHumanCount(humanByKey, llmByJudge, filterMod);

  const byJudge: Record<string, AgreementMetrics> = {};
  const judges: AgreementJudgeBreakdown[] = [];
  const allSamples: PairedSample[] = [];
  let totalLlmCount = 0;

  for (const judgeModel of [...llmByJudge.keys()].sort((a, b) => a.localeCompare(b))) {
    const { judgeKind, entries } = llmByJudge.get(judgeModel)!;
    const { samples, llmCount } = pairJudgeEntries(judgeModel, entries, humanByKey, filterMod);
    if (filterMod && llmCount === 0) continue;
    const metrics = metricsFromPairs(samples.map((s) => [s.humanWinner, s.llmWinner]), humanCount, llmCount);
    const withSamples = samples.filter((s) => s.tasteVersion !== null);
    const withoutSamples = samples.filter((s) => s.tasteVersion === null);
    byJudge[judgeModel] = metrics;
    judges.push({
      judgeModel, judgeKind, metrics, gradedAlignment: computeGradedAlignment(samples),
      withTaste: withSamples.length ? metricsFromPairs(withSamples.map((s) => [s.humanWinner, s.llmWinner]), humanCount, withSamples.length) : null,
      withoutTaste: withoutSamples.length ? metricsFromPairs(withoutSamples.map((s) => [s.humanWinner, s.llmWinner]), humanCount, withoutSamples.length) : null,
    });
    allSamples.push(...samples);
    totalLlmCount += llmCount;
  }

  const overall = metricsFromPairs(allSamples.map((s) => [s.humanWinner, s.llmWinner]), humanCount, totalLlmCount);
  const byModality = buildModalityBreakdown(allSamples, humanCount);
  const tasteComparison = buildTasteComparison(allSamples, humanCount);
  const disagreements = collectDisagreements(allSamples, opts?.disagreementLimit ?? DEFAULT_DISAGREEMENT_LIMIT);
  const computedAt = (opts?.now?.() ?? new Date()).toISOString();

  return { ...overall, overall, byJudge, judges, byModality, tasteComparison, disagreements, computedAt };
}
