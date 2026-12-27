import { randomBytes, randomInt } from 'node:crypto';
import { formatGitHubReviewDelivery, isGitHubReviewDelivery } from '@quack/sdk/review';
import { resolveEvalSessionDir } from './agent-runner.ts';
import { Gone, NotFound, UnprocessableEntity } from './app-validation.ts';
import { arenaWinnerToAb, deriveArenaWinner, scoreFromPreference, TIE_DEAD_ZONE } from './bradley-terry.ts';
import { trialScore } from './dashboard.ts';
import { inferModality } from './modality.ts';
import { primaryModelKey, totalTokensOf } from './rates.ts';
import { readSession, type SessionRecord } from './record.ts';
import type { BlindPairRecord, EvalStore } from './store.ts';
import type {
  AbPreference,
  AgentCaseBody,
  ArenaProgress,
  ArenaStats,
  BlindArtifact,
  BlindPair,
  EvalCase,
  EvalRun,
  EvalTrial,
  Modality,
  PostVoteReveal,
  RevealedSide,
  SideStats,
} from './types.ts';

export const ARENA_PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-ancestors 'self';";
const TOKEN_TTL_MS = 30 * 60_000;
const MODALITIES = new Set<Modality>(['ui', 'prose', 'code', 'analysis']);
const VOTE_ALLOWED_KEYS = new Set(['score', 'why', 'tags', 'sessionKey', 'includeRetired']);

export type ArenaContext = {
  store: EvalStore;
  sessionsDir?: string;
  readAbOutput?: (sessionKey: string) => Promise<string | undefined>;
  listCandidateModelKeys?: () => Promise<string[]>;
  coinFlip?: () => boolean;
  now: () => Date;
  onHumanVote?: (pref: AbPreference, suiteId?: string) => void;
};

export type ArenaFilter = {
  suiteId?: string;
  matrixId?: string;
  datasetId?: string;
  track?: string;
  modelPool?: string[];
  comparisonId?: string;
  runIds?: string[];
  sessionKey?: string;
  modality?: Modality;
  includeRetired?: boolean;
};

type CandidatePair = {
  pairKey: string;
  datasetId: string;
  suiteId?: string;
  caseId: string;
  caseMeta?: EvalCase;
  run1: EvalRun;
  run2: EvalRun;
  trial1: EvalTrial;
  trial2: EvalTrial;
  model1: string;
  model2: string;
  modality: Modality;
  datasetVersion: number;
};

const round4 = (n: number): number => {
  const v = Math.round(n * 10_000) / 10_000;
  return v === 0 ? 0 : v;
};

const unorderedPairKey = (datasetId: string, caseId: string, runA: string, runB: string): string => {
  const [r1, r2] = runA < runB ? [runA, runB] : [runB, runA];
  return `${datasetId}|${caseId}|${r1}|${r2}`;
};

const modelPairKey = (m1: string, m2: string): string => (m1 < m2 ? `${m1}|${m2}` : `${m2}|${m1}`);

function isPrimaryUiKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.includes('mockup') || lower.includes('html') || lower.includes('a2ui');
}

const PRIMARY_ARTIFACT_KINDS = new Set([
  'contract.spec',
  'github.review',
  'research.report',
  'sleeper.cards',
  'news.report',
  'doctor.report',
  'doctor.checkup',
  'remarkable.transcript',
]);

function isSecondaryArtifactKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.endsWith('.changes') || lower.endsWith('.audit') || lower.endsWith('.meta');
}

export function selectSessionArtifact(
  rec: SessionRecord,
  evalCase: EvalCase | undefined,
): { rawContent: string; artifactKey?: string } | undefined {
  const nonEmpty: Array<[string, string]> = [];
  for (const [k, vs] of Object.entries(rec.artifacts)) {
    const content = vs.at(-1)?.content;
    if (content?.trim()) nonEmpty.push([k, content]);
  }
  if (!nonEmpty.length) return undefined;
  const preferredKind = evalCase && 'artifactKind' in evalCase.body ? evalCase.body.artifactKind : undefined;
  const tagSet = new Set((evalCase?.tags ?? []).map((t) => t.toLowerCase()));
  const primary = nonEmpty.filter(([k]) => !isSecondaryArtifactKey(k));
  const pool = primary.length > 0 ? primary : nonEmpty;
  const matched = (preferredKind && pool.find(([k]) => k === preferredKind))
    ?? pool.find(([k]) => isPrimaryUiKey(k))
    ?? pool.find(([k]) => PRIMARY_ARTIFACT_KINDS.has(k.toLowerCase()))
    ?? pool.find(([k]) => tagSet.has(k.toLowerCase()));
  if (matched) return { artifactKey: matched[0], rawContent: matched[1] };
  if (pool.length === 1) return { artifactKey: pool[0]![0], rawContent: pool[0]![1] };
  return {
    artifactKey: pool[0]![0],
    rawContent: pool.map(([k, content]) => `### ${k}\n\n${content}`).join('\n\n'),
  };
}

function isArtifactEnvelope(d: unknown): d is { kind: string; content: string } {
  if (!d || typeof d !== 'object') return false;
  const o = d as Record<string, unknown>;
  return typeof o.kind === 'string' && o.kind.trim().length > 0 && typeof o.content === 'string' && o.content.trim().length > 0;
}

function extractDeliveredArtifact(delivered: unknown[]): { rawContent: string; artifactKey?: string } | undefined {
  if (!delivered.length) return undefined;
  const envelopes = delivered.filter(isArtifactEnvelope);
  if (envelopes.length > 0) {
    const primary = envelopes.filter((e) => !isSecondaryArtifactKey(e.kind));
    const pool = primary.length > 0 ? primary : envelopes;
    const picked = pool.findLast((e) => isPrimaryUiKey(e.kind))
      ?? pool.findLast((e) => PRIMARY_ARTIFACT_KINDS.has(e.kind.toLowerCase()))
      ?? pool.at(-1)!;
    return { artifactKey: picked.kind, rawContent: picked.content };
  }
  const ghReview = delivered.find(isGitHubReviewDelivery);
  if (ghReview) {
    return { artifactKey: 'github.review', rawContent: formatGitHubReviewDelivery(ghReview) };
  }
  const text = delivered.map((d) => (typeof d === 'string' ? d : JSON.stringify(d))).join('\n\n');
  return text.trim() ? { rawContent: text } : undefined;
}

async function readTrialArtifact(
  trial: EvalTrial | undefined,
  evalCase: EvalCase | undefined,
  ctx: Pick<ArenaContext, 'sessionsDir' | 'readAbOutput'>,
): Promise<{ rawContent: string; artifactKey?: string; session?: SessionRecord }> {
  const key = trial?.sessionKey;
  if (key && ctx.sessionsDir && key.startsWith('eval:') && !key.includes('..')) {
    const dir = resolveEvalSessionDir(ctx.sessionsDir, key);
    if (dir) {
      const rec = await readSession(dir);
      const selected = selectSessionArtifact(rec, evalCase);
      if (selected) return { ...selected, session: rec };
      if (rec.outcome.status === 'done' && rec.outcome.answer.trim()) {
        return { rawContent: rec.outcome.answer.trim(), session: rec };
      }
    }
  }
  if (key && ctx.readAbOutput) {
    const text = await ctx.readAbOutput(key);
    if (text !== undefined) return { rawContent: text };
  }
  return extractDeliveredArtifact(trial?.delivered ?? []) ?? { rawContent: '' };
}

function buildBlindArtifact(pairToken: string, side: 'a' | 'b', evalCase: EvalCase | undefined, loaded: { rawContent: string; artifactKey?: string }): BlindArtifact {
  const info = inferModality(evalCase, loaded.artifactKey, loaded.rawContent);
  const isUi = info.renderModality === 'html' || info.renderModality === 'a2ui';
  const caseArtifactKind = evalCase && 'artifactKind' in evalCase.body ? evalCase.body.artifactKind : undefined;
  const base = `/apps/eval/arena/${encodeURIComponent(pairToken)}/sides/${side}`;
  return {
    kind: info.kind,
    artifactKind: loaded.artifactKey ?? caseArtifactKind ?? null,
    renderModality: info.renderModality,
    mediaType: info.mediaType,
    previewUrl: isUi ? `${base}/preview` : null,
    sourceUrl: `${base}/source`,
    content: isUi ? null : loaded.rawContent,
    modality: info.modality,
  };
}

function formatPrompt(evalCase: EvalCase | undefined, caseId: string): string {
  if (!evalCase) return caseId;
  if (evalCase.track === 'agent') {
    const inputs = (evalCase.body as AgentCaseBody).inputs?.filter((s) => s.trim());
    if (inputs?.length) return inputs.join('\n\n');
  }
  return evalCase.title || caseId;
}

function firstTrialByCase(trials: EvalTrial[]): Map<string, EvalTrial> {
  const map = new Map<string, EvalTrial>();
  for (const t of trials) {
    if (!map.has(t.caseId) || t.repeatIndex === 0) map.set(t.caseId, t);
  }
  return map;
}

function parseStringListMin2(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length < 2 || raw.some((x) => typeof x !== 'string' || !x.trim())) {
    throw new UnprocessableEntity(`${field} must be an array of at least 2 non-empty strings`, 'validation');
  }
  return raw.map((x) => (x as string).trim());
}

function parseOptionalBool(raw: unknown, field: string): boolean | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 'false') return raw === 'true';
  throw new UnprocessableEntity(`${field} must be a boolean`, 'validation');
}

export function validateArenaFilter(raw: Record<string, unknown>): ArenaFilter {
  const filter: ArenaFilter = {};
  for (const k of ['suiteId', 'matrixId', 'datasetId', 'track', 'comparisonId', 'sessionKey'] as const) {
    const v = raw[k];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string') throw new UnprocessableEntity(`${k} must be a string`, 'validation');
    filter[k] = v.trim();
  }
  if (raw.modality !== undefined && raw.modality !== null && raw.modality !== '') {
    if (typeof raw.modality !== 'string' || !MODALITIES.has(raw.modality as Modality)) {
      throw new UnprocessableEntity('modality must be one of ui, prose, code, analysis', 'validation');
    }
    filter.modality = raw.modality as Modality;
  }
  const modelPool = parseStringListMin2(raw.modelPool, 'modelPool');
  const runIds = parseStringListMin2(raw.runIds, 'runIds');
  const includeRetired = parseOptionalBool(raw.includeRetired, 'includeRetired');
  if (modelPool) filter.modelPool = modelPool;
  if (runIds) filter.runIds = runIds;
  if (includeRetired !== undefined) filter.includeRetired = includeRetired;
  return filter;
}

async function resolveActiveModels(ctx: ArenaContext, filter: ArenaFilter): Promise<Set<string> | undefined> {
  if (filter.includeRetired || filter.modelPool || filter.comparisonId || filter.runIds || filter.matrixId) return undefined;
  if (!ctx.listCandidateModelKeys) return undefined;
  const keys = await ctx.listCandidateModelKeys();
  return keys.length > 0 ? new Set(keys) : undefined;
}

function selectCandidateRuns(store: EvalStore, filter: ArenaFilter, activeModels?: Set<string>): { runs: EvalRun[]; allowSameModel: boolean } {
  if (filter.comparisonId) {
    const cmp = store.getComparison(filter.comparisonId);
    if (!cmp) throw new NotFound(`no such comparison: ${filter.comparisonId}`);
    const runs = [store.getRun(cmp.baselineRunId), store.getRun(cmp.candidateRunId)].filter((r): r is EvalRun => Boolean(r));
    return { runs, allowSameModel: true };
  }
  if (filter.runIds) {
    const runs = filter.runIds.map((id) => store.getRun(id)).filter((r): r is EvalRun => Boolean(r));
    return { runs, allowSameModel: true };
  }
  let runs = store.listRuns({
    suiteId: filter.suiteId,
    datasetId: filter.datasetId,
    track: filter.track === 'agent' || filter.track === 'judge' ? filter.track : undefined,
    limit: 500,
  }).filter((r) => r.status === 'completed' || r.status === 'failed');
  if (filter.matrixId) runs = runs.filter((r) => r.matrixId === filter.matrixId);
  if (filter.modelPool) {
    const pool = new Set(filter.modelPool);
    runs = runs.filter((r) => pool.has(primaryModelKey(r.subject)));
  } else if (activeModels) {
    runs = runs.filter((r) => activeModels.has(primaryModelKey(r.subject)));
  }
  if (!filter.matrixId) {
    // Keep the newest completed run (highest datasetVersion, then createdAt) per (model, dataset).
    const best = new Map<string, EvalRun>();
    for (const r of runs) {
      const key = `${primaryModelKey(r.subject)}|${r.datasetId}`;
      const prev = best.get(key);
      if (!prev || r.datasetVersion > prev.datasetVersion || (r.datasetVersion === prev.datasetVersion && r.createdAt > prev.createdAt)) {
        best.set(key, r);
      }
    }
    runs = [...best.values()];
  }
  return { runs, allowSameModel: false };
}

function collectPairCases(
  r1: EvalRun,
  r2: EvalRun,
  t1Map: Map<string, EvalTrial>,
  t2Map: Map<string, EvalTrial>,
  cMap: Map<string, EvalCase>,
  modalityFilter: Modality | undefined,
): CandidatePair[] {
  const [m1, m2] = [primaryModelKey(r1.subject), primaryModelKey(r2.subject)];
  const out: CandidatePair[] = [];
  for (const [caseId, t1] of t1Map) {
    const t2 = t2Map.get(caseId);
    if (!t2) continue;
    const caseMeta = cMap.get(caseId);
    const modality = inferModality(caseMeta).modality;
    if (modalityFilter && modality !== modalityFilter) continue;
    out.push({
      pairKey: unorderedPairKey(r1.datasetId, caseId, r1.id, r2.id),
      datasetId: r1.datasetId, suiteId: r1.suiteId ?? r2.suiteId, caseId, caseMeta,
      run1: r1, run2: r2, trial1: t1, trial2: t2, model1: m1, model2: m2,
      modality, datasetVersion: Math.max(r1.datasetVersion, r2.datasetVersion),
    });
  }
  return out;
}

function buildEligiblePairs(store: EvalStore, filter: ArenaFilter, activeModels?: Set<string>): { allPairs: CandidatePair[]; votedKeys: Set<string>; humanPrefs: AbPreference[] } {
  const { runs, allowSameModel } = selectCandidateRuns(store, filter, activeModels);
  const byDataset = new Map<string, EvalRun[]>();
  for (const r of runs) byDataset.set(r.datasetId, [...(byDataset.get(r.datasetId) ?? []), r]);
  const humanPrefs = store.listPreferences({ datasetId: filter.datasetId, source: 'human' });
  const votedKeys = new Set(humanPrefs.map((p) => unorderedPairKey(p.datasetId, p.caseId, p.leftRunId, p.rightRunId)));
  const caseCache = new Map<string, Map<string, EvalCase>>();
  const trialsCache = new Map<string, Map<string, EvalTrial>>();
  const trialsOf = (runId: string) => trialsCache.get(runId) ?? (trialsCache.set(runId, firstTrialByCase(store.listTrials(runId))), trialsCache.get(runId)!);
  const casesOf = (dsId: string, ver: number) => {
    const ck = `${dsId}@${ver}`;
    return caseCache.get(ck) ?? (caseCache.set(ck, new Map(store.getVersionCases(dsId, ver).map((c) => [c.id, c]))), caseCache.get(ck)!);
  };
  const allPairs: CandidatePair[] = [];

  for (const [datasetId, dsRuns] of byDataset) {
    for (let i = 0; i < dsRuns.length; i++) {
      for (let j = i + 1; j < dsRuns.length; j++) {
        const [r1, r2] = [dsRuns[i]!, dsRuns[j]!];
        if (!allowSameModel && primaryModelKey(r1.subject) === primaryModelKey(r2.subject)) continue;
        allPairs.push(...collectPairCases(r1, r2, trialsOf(r1.id), trialsOf(r2.id), casesOf(datasetId, r1.datasetVersion), filter.modality));
      }
    }
  }
  return { allPairs, votedKeys, humanPrefs };
}

function summarizeVoteMetrics(prefs: AbPreference[]) {
  const votesByModality: Record<string, number> = {};
  let absSum = 0;
  let ties = 0;
  for (const p of prefs) {
    const mod = p.modality ?? 'prose';
    votesByModality[mod] = (votesByModality[mod] ?? 0) + 1;
    const sc = scoreFromPreference(p);
    absSum += Math.abs(sc);
    if (Math.abs(sc) < TIE_DEAD_ZONE) ties++;
  }
  const n = prefs.length;
  return {
    votesByModality,
    meanAbsScore: n > 0 ? round4(absSum / n) : null,
    tieRate: n > 0 ? round4(ties / n) : null,
  };
}

function progressFromPairs(
  ctx: ArenaContext,
  filter: ArenaFilter,
  allPairs: CandidatePair[],
  votedKeys: Set<string>,
  humanPrefs: AbPreference[],
): ArenaProgress {
  const skips = filter.sessionKey ? ctx.store.listArenaSkips(filter.sessionKey) : new Set<string>();
  const votedPairs = allPairs.filter((p) => votedKeys.has(p.pairKey)).length;
  const unvoted = allPairs.filter((p) => !votedKeys.has(p.pairKey));
  const skippedThisSession = unvoted.filter((p) => skips.has(p.pairKey)).length;
  const remainingPairs = unvoted.length;
  const scopedPrefs = filter.modality ? humanPrefs.filter((p) => (p.modality ?? 'prose') === filter.modality) : humanPrefs;
  return {
    eligiblePairs: allPairs.length,
    votedPairs,
    skippedThisSession,
    remainingPairs,
    exhausted: remainingPairs === 0,
    sessionKey: filter.sessionKey ?? null,
    ...summarizeVoteMetrics(scopedPrefs),
    computedAt: ctx.now().toISOString(),
  };
}

/** Computes Arena progress for the given filter scope. */
export async function getArenaProgress(ctx: ArenaContext, filter: ArenaFilter = {}): Promise<ArenaProgress> {
  const activeModels = await resolveActiveModels(ctx, filter);
  const { allPairs, votedKeys, humanPrefs } = buildEligiblePairs(ctx.store, filter, activeModels);
  return progressFromPairs(ctx, filter, allPairs, votedKeys, humanPrefs);
}

const NEAR_IDENTICAL_THRESHOLD = 0.08;
const DIVERGENCE_SHORTLIST_LIMIT = 24;

function metadataTastePriority(p: CandidatePair): number {
  const out1 = p.trial1.metrics.tokens.output;
  const out2 = p.trial2.metrics.tokens.output;
  if ((out1 === 0) !== (out2 === 0)) return -1;
  const passParity = p.trial1.passed === true && p.trial2.passed === true
    ? 0.6
    : p.trial1.passed !== p.trial2.passed
      ? -0.8
      : -0.6;
  const s1 = trialScore(p.trial1);
  const s2 = trialScore(p.trial2);
  const scoreParity = s1 !== null && s2 !== null ? (1 - Math.min(1, Math.abs(s1 - s2))) * 0.2 : 0;
  const maxOut = Math.max(out1, out2);
  const lenContrast = maxOut > 0 ? Math.min(1, Math.abs(out1 - out2) / maxOut) * 0.2 : 0;
  return passParity + scoreParity + lenContrast;
}

function extractVerdict(text: string): string | undefined {
  const m = /^##\s*verdict\b[\s\S]{0,160}?\b(approve|request[_ ]changes|comment)\b/im.exec(text);
  if (m) return m[1]!.toLowerCase().replace(/\s+/g, '_');
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const v = typeof obj.verdict === 'string'
      ? obj.verdict
      : typeof obj.overallStatus === 'string'
        ? obj.overallStatus
        : isGitHubReviewDelivery(obj) && typeof obj.event === 'string'
          ? obj.event
          : undefined;
    return v ? v.trim().toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function asText(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function sleeperDecisionKey(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj.kind === 'lineup' && Array.isArray(obj.starters)) {
      return (obj.starters as Array<Record<string, unknown>>)
        .filter((s) => s.action && s.action !== 'keep')
        .map((s) => `${asText(s.slot)}:${asText((s.player as Record<string, unknown> | undefined)?.name)}`)
        .sort()
        .join('|');
    }
    if (obj.kind === 'waivers') {
      if (Array.isArray(obj.candidates)) {
        const first = obj.candidates[0] as Record<string, unknown> | undefined;
        return asText((first?.player as Record<string, unknown> | undefined)?.name).toLowerCase();
      }
      if (Array.isArray(obj.claims)) {
        const first = obj.claims[0] as Record<string, unknown> | undefined;
        return asText((first?.add as Record<string, unknown> | undefined)?.name).toLowerCase();
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function coreDecisionAgreement(a: string, b: string): 'same' | 'different' | 'unknown' {
  const vA = extractVerdict(a);
  const vB = extractVerdict(b);
  if (vA && vB) return vA === vB ? 'same' : 'different';
  const sA = sleeperDecisionKey(a);
  const sB = sleeperDecisionKey(b);
  if (sA !== undefined && sB !== undefined) return sA === sB ? 'same' : 'different';
  return 'unknown';
}

function tokenizeSample(text: string): Set<string> {
  const out = new Set<string>();
  const re = /[a-z0-9_/-]{2,}/g;
  const lower = text.slice(0, 24_000).toLowerCase();
  let m: RegExpExecArray | null;
  while ((m = re.exec(lower)) !== null) {
    out.add(m[0]);
    if (out.size >= 2000) break;
  }
  return out;
}

/** Measures normalized dissimilarity in [0, 1] between two outputs (0 = identical, 1 = disjoint). */
export function contentDivergence(a: string, b: string): number {
  const ta = a.trim();
  const tb = b.trim();
  if (ta === tb) return 0;
  if (!ta || !tb) return 1;
  const sa = tokenizeSample(ta);
  const sb = tokenizeSample(tb);
  const [small, big] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  let inter = 0;
  for (const tok of small) if (big.has(tok)) inter++;
  const union = sa.size + sb.size - inter;
  const jaccardDist = union > 0 ? 1 - inter / union : 0;
  const lenDiff = Math.abs(ta.length - tb.length) / Math.max(ta.length, tb.length, 1);
  return round4(0.75 * jaccardDist + 0.25 * lenDiff);
}

function compareCandidatesMeta(a: CandidatePair, b: CandidatePair): number {
  const md = metadataTastePriority(b) - metadataTastePriority(a);
  if (Math.abs(md) > 1e-6) return md;
  if (a.datasetVersion !== b.datasetVersion) return b.datasetVersion - a.datasetVersion;
  return a.pairKey.localeCompare(b.pairKey);
}

function shortlistCandidates(unvoted: CandidatePair[], skips: Set<string>, pairVotes: Map<string, number>): CandidatePair[] {
  const unskipped = unvoted.filter((p) => !skips.has(p.pairKey));
  const active = unskipped.length > 0 ? unskipped : unvoted;
  let minVotes = Infinity;
  for (const p of active) minVotes = Math.min(minVotes, pairVotes.get(modelPairKey(p.model1, p.model2)) ?? 0);
  const pool = active.filter((p) => (pairVotes.get(modelPairKey(p.model1, p.model2)) ?? 0) === minVotes);

  const byDataset = new Map<string, CandidatePair[]>();
  for (const p of pool) {
    const list = byDataset.get(p.datasetId) ?? [];
    list.push(p);
    byDataset.set(p.datasetId, list);
  }
  const queues = [...byDataset.values()].map((list) => list.sort(compareCandidatesMeta));
  queues.sort((a, b) => compareCandidatesMeta(a[0]!, b[0]!));

  const shortlist: CandidatePair[] = [];
  for (let round = 0; shortlist.length < DIVERGENCE_SHORTLIST_LIMIT; round++) {
    let added = false;
    for (const q of queues) {
      if (round < q.length && shortlist.length < DIVERGENCE_SHORTLIST_LIMIT) {
        shortlist.push(q[round]!);
        added = true;
      }
    }
    if (!added) break;
  }
  return shortlist;
}

type LoadedTrialArtifact = { rawContent: string; artifactKey?: string; session?: SessionRecord };
const SHORTLIST_READ_BATCH = 6;

function styleContrastScore(rawA: string, rawB: string, modality: Modality, diff: number): number {
  if (modality === 'ui') return diff * 0.65;
  // Peak taste signal for text is expressive/structural contrast on the same topic (~0.45-0.65 diff), not unrelated content.
  const sweetSpot = Math.max(0, 1 - Math.abs(diff - 0.52) / 0.52) * 0.45;
  const lenA = rawA.trim().length;
  const lenB = rawB.trim().length;
  const lenRatio = Math.abs(lenA - lenB) / Math.max(lenA, lenB, 1);
  return sweetSpot + lenRatio * 0.2;
}

async function scoreCandidate(
  ctx: ArenaContext,
  cand: CandidatePair,
): Promise<{ cand: CandidatePair; loaded1?: LoadedTrialArtifact; loaded2?: LoadedTrialArtifact; score: number }> {
  const meta = metadataTastePriority(cand);
  try {
    const [loaded1, loaded2] = await Promise.all([
      readTrialArtifact(cand.trial1, cand.caseMeta, ctx),
      readTrialArtifact(cand.trial2, cand.caseMeta, ctx),
    ]);
    const hasEmpty = !loaded1.rawContent.trim() || !loaded2.rawContent.trim();
    if (hasEmpty) return { cand, loaded1, loaded2, score: -2 + meta * 0.1 };
    const diff = contentDivergence(loaded1.rawContent, loaded2.rawContent);
    if (diff < NEAR_IDENTICAL_THRESHOLD) return { cand, loaded1, loaded2, score: -1.5 + meta * 0.1 };
    const agreement = coreDecisionAgreement(loaded1.rawContent, loaded2.rawContent);
    const agreementBonus = cand.modality === 'ui' || agreement === 'same' ? 0.35 : agreement === 'different' ? -0.75 : 0;
    const score = meta + agreementBonus + styleContrastScore(loaded1.rawContent, loaded2.rawContent, cand.modality, diff);
    return { cand, loaded1, loaded2, score };
  } catch {
    return { cand, score: meta * 0.3 - 1 };
  }
}

async function pickMostDivergentPair(
  ctx: ArenaContext,
  unvoted: CandidatePair[],
  skips: Set<string>,
  humanPrefs: AbPreference[],
  runModel: Map<string, string>,
): Promise<{ picked: CandidatePair; loaded1: LoadedTrialArtifact; loaded2: LoadedTrialArtifact }> {
  const pairVotes = new Map<string, number>();
  for (const p of humanPrefs) {
    const [m1, m2] = [runModel.get(p.leftRunId), runModel.get(p.rightRunId)];
    if (!m1 || !m2 || m1 === m2) continue;
    const k = modelPairKey(m1, m2);
    pairVotes.set(k, (pairVotes.get(k) ?? 0) + 1);
  }
  const shortlist = shortlistCandidates(unvoted, skips, pairVotes);
  const scored: Array<{ cand: CandidatePair; loaded1?: LoadedTrialArtifact; loaded2?: LoadedTrialArtifact; score: number }> = [];
  for (let i = 0; i < shortlist.length; i += SHORTLIST_READ_BATCH) {
    scored.push(...(await Promise.all(shortlist.slice(i, i + SHORTLIST_READ_BATCH).map((c) => scoreCandidate(ctx, c)))));
  }
  scored.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-6) return b.score - a.score;
    return compareCandidatesMeta(a.cand, b.cand);
  });
  const best = scored[0]!;
  const loaded1 = best.loaded1 ?? (await readTrialArtifact(best.cand.trial1, best.cand.caseMeta, ctx));
  const loaded2 = best.loaded2 ?? (await readTrialArtifact(best.cand.trial2, best.cand.caseMeta, ctx));
  return { picked: best.cand, loaded1, loaded2 };
}

/** Selects the next high-information blind Arena pair and mints an opaque expiring pairToken. */
export async function nextArenaPair(ctx: ArenaContext, filter: ArenaFilter = {}): Promise<BlindPair> {
  const activeModels = await resolveActiveModels(ctx, filter);
  const { allPairs, votedKeys, humanPrefs } = buildEligiblePairs(ctx.store, filter, activeModels);
  const skips = filter.sessionKey ? ctx.store.listArenaSkips(filter.sessionKey) : new Set<string>();
  const unvoted = allPairs.filter((p) => !votedKeys.has(p.pairKey));
  const progress = progressFromPairs(ctx, filter, allPairs, votedKeys, humanPrefs);
  if (!unvoted.length) return { exhausted: true, progress };

  const runModel = new Map<string, string>();
  for (const r of ctx.store.listRuns({ limit: 500 })) runModel.set(r.id, primaryModelKey(r.subject));
  const { picked, loaded1, loaded2 } = await pickMostDivergentPair(ctx, unvoted, skips, humanPrefs, runModel);
  const swapped = ctx.coinFlip ? ctx.coinFlip() : randomInt(2) === 1;
  const posA = swapped ? { run: picked.run2, trial: picked.trial2, loaded: loaded2 } : { run: picked.run1, trial: picked.trial1, loaded: loaded1 };
  const posB = swapped ? { run: picked.run1, trial: picked.trial1, loaded: loaded1 } : { run: picked.run2, trial: picked.trial2, loaded: loaded2 };
  const pairToken = `ap_${randomBytes(18).toString('hex')}`;
  const expiresAt = new Date(+ctx.now() + TOKEN_TTL_MS).toISOString();
  const artifactA = buildBlindArtifact(pairToken, 'a', picked.caseMeta, posA.loaded);
  const artifactB = buildBlindArtifact(pairToken, 'b', picked.caseMeta, posB.loaded);
  const modality = artifactA.modality ?? artifactB.modality ?? picked.modality;
  ctx.store.createBlindPair({
    token: pairToken,
    datasetId: picked.datasetId,
    caseId: picked.caseId,
    leftRunId: posA.run.id,
    rightRunId: posB.run.id,
    positionARunId: posA.run.id,
    positionBRunId: posB.run.id,
    positionATrialId: posA.trial.id,
    positionBTrialId: posB.trial.id,
    suiteId: picked.suiteId,
    sessionKey: filter.sessionKey,
    modality,
    artifactKind: artifactA.kind,
    expiresAt,
  });
  return {
    pairToken,
    expiresAt,
    datasetId: picked.datasetId,
    caseId: picked.caseId,
    prompt: formatPrompt(picked.caseMeta, picked.caseId),
    sideA: { position: 'a', artifact: artifactA },
    sideB: { position: 'b', artifact: artifactB },
    exhausted: false,
    progress,
  };
}

function requireActivePair(ctx: ArenaContext, pairToken: string): BlindPairRecord {
  const pair = ctx.store.getBlindPair(pairToken);
  if (!pair) throw new NotFound('no such arena pair token', 'pair-token-not-found');
  if (pair.votedAt) throw new Gone('arena pair token has already been consumed', 'pair-token-consumed');
  if (pair.expiresAt && Date.parse(pair.expiresAt) <= +ctx.now()) {
    throw new Gone('arena pair token has expired', 'pair-token-expired');
  }
  return pair;
}

/** Loads the token-scoped blind artifact payload for preview or source endpoints without leaking identity. */
export async function loadBlindSideAsset(
  ctx: ArenaContext,
  pairToken: string,
  side: string,
): Promise<{ pair: BlindPairRecord; side: 'a' | 'b'; artifact: BlindArtifact; rawContent: string }> {
  if (side !== 'a' && side !== 'b') throw new UnprocessableEntity('side must be "a" or "b"', 'validation');
  const pair = requireActivePair(ctx, pairToken);
  const runId = side === 'a' ? pair.positionARunId : pair.positionBRunId;
  const trialId = side === 'a' ? pair.positionATrialId : pair.positionBTrialId;
  const run = ctx.store.getRun(runId);
  const trial = trialId ? ctx.store.getTrial(trialId) : ctx.store.listTrials(runId).find((t) => t.caseId === pair.caseId);
  const caseMeta = run ? ctx.store.getVersionCases(run.datasetId, run.datasetVersion).find((c) => c.id === pair.caseId) : undefined;
  const loaded = await readTrialArtifact(trial, caseMeta, ctx);
  const artifact = buildBlindArtifact(pair.token, side, caseMeta, loaded);
  return { pair, side, artifact, rawContent: loaded.rawContent };
}

function validateVoteTags(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 5) throw new UnprocessableEntity('tags must be an array of at most 5 strings', 'validation');
  const seen = new Set<string>();
  for (const t of raw) {
    if (typeof t !== 'string' || !t.trim() || t.length > 40 || seen.has(t)) {
      throw new UnprocessableEntity('each tag must be a unique non-empty string up to 40 characters', 'validation');
    }
    seen.add(t);
  }
  return [...seen];
}

function validateVoteWhy(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || raw.length > 500) throw new UnprocessableEntity('why must be a string up to 500 characters', 'validation');
  return raw.trim() || undefined;
}

function validateVoteBody(raw: Record<string, unknown>): { score: number; why?: string; tags: string[]; sessionKey?: string; includeRetired?: boolean } {
  for (const key of Object.keys(raw)) {
    if (!VOTE_ALLOWED_KEYS.has(key)) throw new UnprocessableEntity(`unexpected field: ${key}`, 'validation');
  }
  const score = raw.score;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < -1 || score > 1) {
    throw new UnprocessableEntity('score must be a finite number in [-1, 1]', 'validation');
  }
  const sessionKey = raw.sessionKey === undefined
    ? undefined
    : typeof raw.sessionKey === 'string' && raw.sessionKey.trim()
      ? raw.sessionKey.trim()
      : (() => { throw new UnprocessableEntity('sessionKey must be a non-empty string', 'validation'); })();
  const includeRetired = parseOptionalBool(raw.includeRetired, 'includeRetired');
  return { score, why: validateVoteWhy(raw.why), tags: validateVoteTags(raw.tags), sessionKey, includeRetired };
}

function trialStatsOf(trial: EvalTrial | undefined): SideStats {
  if (!trial) {
    return { passed: false, rubricScore: null, latencyMs: null, tokensPerActiveSec: null, cacheHitRate: null };
  }
  const tok = trial.metrics.tokens;
  const promptTotal = tok.input + tok.cacheRead;
  const genTotal = tok.output + tok.reasoning;
  const activeMs = trial.metrics.activeMs;
  const tokensPerActiveSec = activeMs > 0 && genTotal > 0 ? Math.round((genTotal / (activeMs / 1000)) * 10) / 10 : null;
  const cacheHitRate = promptTotal > 0 ? round4(tok.cacheRead / promptTotal) : null;
  return {
    passed: Boolean(trial.passed),
    rubricScore: trialScore(trial),
    latencyMs: activeMs > 0 || totalTokensOf(tok) > 0 ? activeMs : null,
    tokensPerActiveSec,
    cacheHitRate,
  };
}

function revealedSideOf(store: EvalStore, position: 'a' | 'b', runId: string, trialId: string | undefined, caseId: string): RevealedSide {
  const run = store.getRun(runId);
  const trial = trialId ? store.getTrial(trialId) : store.listTrials(runId).find((t) => t.caseId === caseId);
  return {
    position,
    modelId: run ? primaryModelKey(run.subject) : runId,
    runId,
    trialId: trial?.id ?? null,
    stats: trialStatsOf(trial),
  };
}

/** Consumes a single-use Arena pairToken, records the graded vote, and reveals both sides + stats. */
export async function submitArenaVote(ctx: ArenaContext, pairToken: string, rawBody: Record<string, unknown>): Promise<PostVoteReveal> {
  const { score, why, tags, sessionKey, includeRetired } = validateVoteBody(rawBody);
  const pair = requireActivePair(ctx, pairToken);
  if (!ctx.store.markBlindPairVoted(pair.token)) {
    throw new Gone('arena pair token has already been consumed', 'pair-token-consumed');
  }
  const derivedWinner = deriveArenaWinner(score);
  const pref = ctx.store.savePreference({
    datasetId: pair.datasetId,
    caseId: pair.caseId,
    leftRunId: pair.positionARunId,
    rightRunId: pair.positionBRunId,
    winner: arenaWinnerToAb(derivedWinner),
    score,
    why: why ?? null,
    note: why,
    tags,
    blind: true,
    source: 'human',
    modality: pair.modality,
    artifactKind: pair.artifactKind,
    sessionKey: sessionKey ?? pair.sessionKey ?? null,
  });
  ctx.onHumanVote?.(pref, pair.suiteId);
  const progress = await getArenaProgress(ctx, {
    datasetId: pair.datasetId,
    sessionKey: sessionKey ?? pair.sessionKey,
    ...(includeRetired && { includeRetired: true }),
  });
  return {
    preferenceId: pref.id,
    score,
    derivedWinner,
    sideA: revealedSideOf(ctx.store, 'a', pair.positionARunId, pair.positionATrialId, pair.caseId),
    sideB: revealedSideOf(ctx.store, 'b', pair.positionBRunId, pair.positionBTrialId, pair.caseId),
    progress,
  };
}

/** Session-scoped deprioritization of an Arena pair (never permanently excludes the pair). */
export async function skipArenaPair(ctx: ArenaContext, pairToken: string, rawBody: Record<string, unknown>): Promise<{ skipped: boolean; pairToken: string; progress: ArenaProgress }> {
  const pair = requireActivePair(ctx, pairToken);
  if (rawBody.sessionKey !== undefined && typeof rawBody.sessionKey !== 'string') {
    throw new UnprocessableEntity('sessionKey must be a string', 'validation');
  }
  const includeRetired = parseOptionalBool(rawBody.includeRetired, 'includeRetired');
  const sessionKey = (typeof rawBody.sessionKey === 'string' && rawBody.sessionKey.trim()) || pair.sessionKey || 'default';
  const pairKey = unorderedPairKey(pair.datasetId, pair.caseId, pair.positionARunId, pair.positionBRunId);
  ctx.store.addArenaSkip(sessionKey, pairKey);
  return {
    skipped: true,
    pairToken: pair.token,
    progress: await getArenaProgress(ctx, {
      datasetId: pair.datasetId,
      sessionKey,
      ...(includeRetired && { includeRetired: true }),
    }),
  };
}

function classifyScoreBucket(score: number): 'strongA' | 'slightA' | 'tie' | 'slightB' | 'strongB' {
  if (Math.abs(score) < TIE_DEAD_ZONE) return 'tie';
  if (score <= -0.75) return 'strongA';
  if (score < 0) return 'slightA';
  if (score >= 0.75) return 'strongB';
  return 'slightB';
}

/** Aggregates graded score distribution, tie rate, modality breakdown, and per-model W/T/L stats. */
export function getArenaStats(ctx: ArenaContext, filter: ArenaFilter = {}): ArenaStats {
  const runs = ctx.store.listRuns({
    suiteId: filter.suiteId,
    datasetId: filter.datasetId,
    track: filter.track === 'agent' || filter.track === 'judge' ? filter.track : undefined,
    limit: 500,
  });
  const allowedRuns = new Set(filter.matrixId ? runs.filter((r) => r.matrixId === filter.matrixId).map((r) => r.id) : runs.map((r) => r.id));
  const runModel = new Map(runs.map((r) => [r.id, primaryModelKey(r.subject)]));
  const allHuman = ctx.store.listPreferences({ datasetId: filter.datasetId, source: 'human', modality: filter.modality });
  const scoped = (filter.suiteId || filter.matrixId || filter.track)
    ? allHuman.filter((p) => allowedRuns.has(p.leftRunId) && allowedRuns.has(p.rightRunId))
    : allHuman;

  const distribution = { strongA: 0, slightA: 0, tie: 0, slightB: 0, strongB: 0 };
  const perModelMap = new Map<string, { votes: number; wins: number; ties: number; losses: number; marginSum: number }>();
  const ensure = (id: string) => {
    let entry = perModelMap.get(id);
    if (!entry) { entry = { votes: 0, wins: 0, ties: 0, losses: 0, marginSum: 0 }; perModelMap.set(id, entry); }
    return entry;
  };
  for (const p of scoped) {
    const score = scoreFromPreference(p);
    distribution[classifyScoreBucket(score)]++;
    const [mA, mB] = [runModel.get(p.leftRunId), runModel.get(p.rightRunId)];
    if (!mA || !mB || mA === mB) continue;
    const [eA, eB] = [ensure(mA), ensure(mB)];
    eA.votes++; eB.votes++;
    eA.marginSum += -score; eB.marginSum += score;
    const w = deriveArenaWinner(score);
    if (w === 'tie') { eA.ties++; eB.ties++; }
    else if (w === 'a') { eA.wins++; eB.losses++; }
    else { eB.wins++; eA.losses++; }
  }
  const perModel = [...perModelMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([modelId, m]) => ({
      modelId, votes: m.votes, wins: m.wins, ties: m.ties, losses: m.losses,
      meanMargin: m.votes > 0 ? round4(m.marginSum / m.votes) : null,
    }));
  return { totalVotes: scoped.length, distribution, ...summarizeVoteMetrics(scoped), perModel };
}
