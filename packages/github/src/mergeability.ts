import type { AppContext, DomainEvent } from '@quack/sdk';

export type MergeabilityState = 'ready' | 'conflicting' | 'checks_failed' | 'blocked';
export type MergeabilitySnapshot = { state: MergeabilityState; headSha: string; baseSha: string };
export type MergeabilityTransition = { changed: boolean; previousState: MergeabilityState | '' };
export type MergeabilityStore = {
  recordMergeability(fullName: string, number: number, next: MergeabilitySnapshot): MergeabilityTransition;
};

export type MergeabilityPrPayload = {
  number?: number;
  state?: string;
  draft?: boolean;
  title?: string;
  html_url?: string;
  mergeable?: boolean | null;
  mergeable_state?: string;
  user?: { login?: string } | null;
  head?: { sha?: string; ref?: string } | null;
  base?: { sha?: string; ref?: string; repo?: { private?: boolean; full_name?: string } | null } | null;
  labels?: Array<{ name?: string } | string>;
};

export type MergeabilityEventOpts = {
  baseSha?: string;
  isPrivate?: boolean;
  checksConclusion?: string;
};

export const FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);
export const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

const BLOCKED_STATES = new Set(['blocked', 'behind', 'draft']);
const READY_STATES = new Set(['clean', 'has_hooks']);

const strOf = (v: unknown, fallback = ''): string => (typeof v === 'string' && v ? v : fallback);
const lower = (v: unknown): string => (typeof v === 'string' ? v.toLowerCase() : '');

const labelNames = (labels: MergeabilityPrPayload['labels']): string[] =>
  Array.isArray(labels)
    ? labels.map((l) => (typeof l === 'string' ? l : strOf(l?.name))).filter(Boolean)
    : [];

/** True when GitHub reports a pull request cannot merge cleanly due to conflicts. */
export const isPrConflicting = (pr: Pick<MergeabilityPrPayload, 'mergeable' | 'mergeable_state'> | undefined): boolean =>
  Boolean(pr && (pr.mergeable === false || lower(pr.mergeable_state) === 'dirty'));

/** Classifies a pull request into a unified mergeability state, or undefined while pending/unknown. */
export function classifyMergeability(
  pr: Pick<MergeabilityPrPayload, 'mergeable' | 'mergeable_state' | 'draft'> | undefined,
  checksConclusion?: string,
): MergeabilityState | undefined {
  if (!pr) return undefined;
  const ms = lower(pr.mergeable_state);
  const cc = lower(checksConclusion);
  if (isPrConflicting(pr)) return 'conflicting';
  if (FAILURE_CONCLUSIONS.has(cc) || ms === 'unstable') return 'checks_failed';
  if (cc === 'pending' || pr.mergeable === null || ms === 'unknown') return undefined;
  if (pr.draft || BLOCKED_STATES.has(ms)) return 'blocked';
  return READY_STATES.has(ms) || pr.mergeable === true ? 'ready' : undefined;
}

/** Aggregates all check runs on a commit into failure, pending, or success. */
export function aggregateCheckRuns(
  runs: ReadonlyArray<{ status?: string; conclusion?: string | null }>,
): 'failure' | 'pending' | 'success' {
  if (runs.some((r) => r.status === 'completed' && FAILURE_CONCLUSIONS.has(lower(r.conclusion)))) return 'failure';
  if (runs.some((r) => r.status !== 'completed')) return 'pending';
  return 'success';
}

function prMergeabilityEvent(
  owner: string,
  repo: string,
  pr: MergeabilityPrPayload,
  headSha: string,
  baseSha: string,
  mergeability: MergeabilityState,
  previousMergeability: MergeabilityState | '',
  opts?: MergeabilityEventOpts,
): DomainEvent {
  const fullRepo = `${owner}/${repo}`;
  const isPrivate = opts?.isPrivate ?? Boolean(pr.base?.repo?.private);
  return {
    id: `github:mergeability:${fullRepo}#${pr.number}:${baseSha}:${headSha}:${mergeability}`,
    type: 'github.pr.mergeability_changed',
    trust: isPrivate ? 'private' : 'public',
    data: {
      owner,
      repo,
      fullRepo,
      isPrivate,
      number: pr.number,
      state: strOf(pr.state, 'open'),
      draft: Boolean(pr.draft),
      title: strOf(pr.title),
      author: strOf(pr.user?.login),
      headSha,
      headRef: strOf(pr.head?.ref),
      baseRef: strOf(pr.base?.ref),
      baseSha,
      mergeability,
      previousMergeability,
      mergeable: typeof pr.mergeable === 'boolean' ? pr.mergeable : null,
      mergeableState: lower(pr.mergeable_state),
      checksConclusion: lower(opts?.checksConclusion),
      labels: labelNames(pr.labels),
      url: strOf(pr.html_url, `https://github.com/${fullRepo}/pull/${pr.number}`),
    },
  };
}

/** Classifies a PR, records transitions in `states`, and emits `github.pr.mergeability_changed` only when changed. */
export function emitMergeabilityIfChanged(
  states: MergeabilityStore,
  emit: AppContext['emit'] | undefined,
  owner: string,
  repo: string,
  pr: MergeabilityPrPayload | undefined,
  opts?: MergeabilityEventOpts,
): { state?: MergeabilityState; changed: boolean; emitted: boolean } {
  if (!pr || (pr.state && pr.state !== 'open')) return { changed: false, emitted: false };
  if (typeof pr.number !== 'number' || !Number.isInteger(pr.number) || pr.number < 1) return { changed: false, emitted: false };
  const headSha = strOf(pr.head?.sha);
  if (!headSha) return { changed: false, emitted: false };
  const state = classifyMergeability(pr, opts?.checksConclusion);
  if (!state) return { changed: false, emitted: false };
  const baseSha = opts?.baseSha || strOf(pr.base?.sha);
  const { changed, previousState } = states.recordMergeability(`${owner}/${repo}`, pr.number, { state, headSha, baseSha });
  if (!changed) return { state, changed: false, emitted: false };
  if (!emit) return { state, changed: true, emitted: false };
  emit(prMergeabilityEvent(owner, repo, pr, headSha, baseSha, state, previousState, opts));
  return { state, changed: true, emitted: true };
}
