import type { AbPreference, AbWinner, ArenaWinner, RatingCi } from './types.ts';

export const MIN_VOTES_FOR_RATING = 5;
export const TIE_DEAD_ZONE = 0.25;

const ELO_SCALE = 400 / Math.LN10;
const BASE_RATING = 1500;
const L2_PRIOR = 0.05;
const MAX_ITERS = 40;

export type GradedComparison = {
  modelA: string;
  modelB: string;
  score: number;
};

export type ModelRatingResult = {
  modelId: string;
  rating: number | null;
  ratingCi: RatingCi | null;
  voteCount: number;
  provisional: boolean;
  wins: number;
  ties: number;
  losses: number;
  winRate: number | null;
  meanMargin: number | null;
};

const round4 = (n: number): number => {
  const v = Math.round(n * 10_000) / 10_000;
  return v === 0 ? 0 : v;
};

/** Derives the 3-way Arena winner from a continuous score in [-1, 1] using the |score| < 0.25 dead zone. */
export function deriveArenaWinner(score: number): ArenaWinner {
  if (Math.abs(score) < TIE_DEAD_ZONE) return 'tie';
  return score < 0 ? 'a' : 'b';
}

export function arenaWinnerToAb(w: ArenaWinner): AbWinner {
  return w === 'a' ? 'left' : w === 'b' ? 'right' : 'tie';
}

export function abWinnerToArena(w: AbWinner): ArenaWinner {
  return w === 'left' ? 'a' : w === 'right' ? 'b' : 'tie';
}

/** Extracts a signed score in [-1, 1] (negative = left/A, positive = right/B) from any preference. */
export function scoreFromPreference(p: Pick<AbPreference, 'score' | 'winner'>): number {
  if (typeof p.score === 'number' && Number.isFinite(p.score)) return Math.max(-1, Math.min(1, p.score));
  return p.winner === 'left' ? -1 : p.winner === 'right' ? 1 : 0;
}

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, x))));

function fitTheta(models: string[], comparisons: GradedComparison[]): { theta: number[]; hessian: number[] } {
  const idx = new Map(models.map((m, i) => [m, i]));
  const n = models.length;
  const theta = Array.from({ length: n }, () => 0);
  let hessian = Array.from({ length: n }, () => L2_PRIOR);
  if (n < 2 || comparisons.length === 0) return { theta, hessian };

  for (let iter = 0; iter < MAX_ITERS; iter++) {
    const grad = Array.from({ length: n }, () => 0);
    hessian = Array.from({ length: n }, () => L2_PRIOR);
    for (const c of comparisons) {
      const i = idx.get(c.modelA);
      const j = idx.get(c.modelB);
      if (i === undefined || j === undefined || i === j) continue;
      const wB = (Math.max(-1, Math.min(1, c.score)) + 1) / 2;
      const wA = 1 - wB;
      const p = sigmoid(theta[i]! - theta[j]!);
      const varP = Math.max(1e-6, p * (1 - p));
      grad[i]! += wA - p;
      grad[j]! += wB - (1 - p);
      hessian[i]! += varP;
      hessian[j]! += varP;
    }
    let maxStep = 0;
    for (let i = 0; i < n; i++) {
      grad[i]! -= L2_PRIOR * theta[i]!;
      // Damped Jacobi Newton step (0.5 factor accounts for symmetric off-diagonal coupling).
      const step = Math.max(-1, Math.min(1, (0.5 * grad[i]!) / hessian[i]!));
      theta[i]! += step;
      if (Math.abs(step) > maxStep) maxStep = Math.abs(step);
    }
    const mean = theta.reduce((s, v) => s + v, 0) / n;
    for (let i = 0; i < n; i++) theta[i]! -= mean;
    if (maxStep < 1e-6) break;
  }
  return { theta, hessian };
}

type Tally = { wins: number; ties: number; losses: number; marginSum: number };

function tallyComparisons(comparisons: GradedComparison[]): Map<string, Tally> {
  const tallies = new Map<string, Tally>();
  const ensure = (id: string): Tally => {
    let t = tallies.get(id);
    if (!t) {
      t = { wins: 0, ties: 0, losses: 0, marginSum: 0 };
      tallies.set(id, t);
    }
    return t;
  };
  for (const c of comparisons) {
    if (c.modelA === c.modelB) continue;
    const ta = ensure(c.modelA);
    const tb = ensure(c.modelB);
    const w = deriveArenaWinner(c.score);
    ta.marginSum += -c.score;
    tb.marginSum += c.score;
    if (w === 'tie') { ta.ties++; tb.ties++; }
    else if (w === 'a') { ta.wins++; tb.losses++; }
    else { tb.wins++; ta.losses++; }
  }
  return tallies;
}

/** Computes 1500-centered Bradley-Terry ratings with 95% CIs from graded pairwise comparisons. */
export function computeBradleyTerryRatings(
  comparisons: GradedComparison[],
  minVotes = MIN_VOTES_FOR_RATING,
): Map<string, ModelRatingResult> {
  const tallies = tallyComparisons(comparisons);
  const models = [...tallies.keys()].sort((a, b) => a.localeCompare(b));
  const { theta, hessian } = fitTheta(models, comparisons);
  const out = new Map<string, ModelRatingResult>();
  for (let i = 0; i < models.length; i++) {
    const modelId = models[i]!;
    const t = tallies.get(modelId)!;
    const voteCount = t.wins + t.ties + t.losses;
    const provisional = voteCount < minVotes;
    const winRate = voteCount > 0 ? round4((t.wins + 0.5 * t.ties) / voteCount) : null;
    const meanMargin = voteCount > 0 ? round4(t.marginSum / voteCount) : null;
    if (provisional) {
      out.set(modelId, { modelId, rating: null, ratingCi: null, voteCount, provisional: true, wins: t.wins, ties: t.ties, losses: t.losses, winRate, meanMargin });
      continue;
    }
    const rating = Math.round(BASE_RATING + ELO_SCALE * theta[i]!);
    const se = 1 / Math.sqrt(Math.max(1e-6, hessian[i]!));
    const halfCi = Math.round(1.96 * ELO_SCALE * se);
    out.set(modelId, {
      modelId, rating, ratingCi: { low: rating - halfCi, high: rating + halfCi },
      voteCount, provisional: false, wins: t.wins, ties: t.ties, losses: t.losses, winRate, meanMargin,
    });
  }
  return out;
}
