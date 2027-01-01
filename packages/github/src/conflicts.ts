import type { AppContext, DomainEvent, TriggerActionResult } from '@quack/sdk';
import { GithubError, NoInstallation, pagedGet, RateLimited, type GithubApp } from './app.ts';

const NAME_RE = /^[\w.-]+$/;
const DEFAULT_MAX_PRS = 20;
const MAX_PRS_CAP = 50;
const DEFAULT_RETRY_DELAYS_MS = [1_500, 3_000] as const;
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type ConflictPrPayload = {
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

export type ConflictCheckDeps = {
  emit?: AppContext['emit'];
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: readonly number[];
};

type ParsedConflictParams = {
  owner: string;
  repo: string;
  baseRef?: string;
  baseSha?: string;
  authors?: Set<string>;
  includeDrafts: boolean;
  maxPrs: number;
};

const fail = (status: number, detail: string): TriggerActionResult => ({ ok: false, status, detail });
const strOf = (v: unknown, fallback = ''): string => (typeof v === 'string' && v ? v : fallback);

/** Maps GitHub App transport and installation errors to trigger-action HTTP results. */
export function githubActionError(err: unknown): TriggerActionResult {
  if (err instanceof NoInstallation) return fail(404, err.message);
  if (err instanceof RateLimited) return fail(503, err.message);
  if (err instanceof GithubError) return fail(err.status >= 500 || err.status === 401 ? 502 : err.status, err.message);
  return fail(500, err instanceof Error ? err.message : String(err));
}

/** True when GitHub reports a pull request cannot merge cleanly due to conflicts. */
export const isPrConflicting = (pr: Pick<ConflictPrPayload, 'mergeable' | 'mergeable_state'> | undefined): boolean =>
  Boolean(pr && (pr.mergeable === false || pr.mergeable_state === 'dirty'));

const labelNames = (labels: ConflictPrPayload['labels']): string[] =>
  Array.isArray(labels)
    ? labels.map((l) => (typeof l === 'string' ? l : strOf(l?.name))).filter(Boolean)
    : [];

/** Builds a deduplicated `github.pr.conflicting` domain event for a conflicting pull request. */
export function prConflictingEvent(
  owner: string,
  repo: string,
  pr: ConflictPrPayload,
  opts?: { baseSha?: string; isPrivate?: boolean },
): DomainEvent | undefined {
  if (typeof pr.number !== 'number' || !Number.isInteger(pr.number) || pr.number < 1) return undefined;
  const headSha = strOf(pr.head?.sha);
  if (!headSha) return undefined;
  const baseSha = opts?.baseSha || strOf(pr.base?.sha);
  const fullRepo = `${owner}/${repo}`;
  const isPrivate = opts?.isPrivate ?? Boolean(pr.base?.repo?.private);
  return {
    id: `github:conflict:${fullRepo}#${pr.number}:${baseSha}:${headSha}`,
    type: 'github.pr.conflicting',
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
      labels: labelNames(pr.labels),
      url: strOf(pr.html_url, `https://github.com/${fullRepo}/pull/${pr.number}`),
    },
  };
}

function optionalStr(params: Record<string, unknown>, key: string): string | undefined | null {
  const v = params[key];
  if (v === undefined || v === '') return undefined;
  return typeof v === 'string' ? v.trim() : null;
}

function parseBool(raw: unknown): boolean | null {
  if (raw === undefined || raw === '') return false;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return v === 'true' ? true : v === 'false' ? false : null;
}

function parseMaxPrs(raw: unknown): number | null {
  if (raw === undefined || raw === '') return DEFAULT_MAX_PRS;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_PRS_CAP) : null;
}

function parseConflictParams(params: Record<string, unknown>): ParsedConflictParams | TriggerActionResult {
  const owner = optionalStr(params, 'owner') ?? '';
  const repo = optionalStr(params, 'repo') ?? '';
  if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) return fail(400, 'check_pr_conflicts requires valid owner and repo');
  const baseRefRaw = optionalStr(params, 'baseRef');
  const baseSha = optionalStr(params, 'baseSha');
  const authorRaw = optionalStr(params, 'author');
  if ([baseRefRaw, baseSha, authorRaw].includes(null)) return fail(400, 'optional string params must be strings');
  const includeDrafts = parseBool(params.includeDrafts);
  if (includeDrafts === null) return fail(400, 'includeDrafts must be a boolean');
  const maxPrs = parseMaxPrs(params.maxPrs);
  if (maxPrs === null) return fail(400, 'maxPrs must be a positive integer');
  const authorList = (authorRaw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const baseRef = baseRefRaw ? baseRefRaw.replace(/^refs\/heads\//, '') : undefined;
  return {
    owner,
    repo,
    ...(baseRef && { baseRef }),
    ...(baseSha && { baseSha }),
    ...(authorList.length > 0 && { authors: new Set(authorList) }),
    includeDrafts,
    maxPrs,
  };
}

async function resolveBase(app: GithubApp, parsed: ParsedConflictParams): Promise<{ baseRef: string; isPrivate?: boolean } | TriggerActionResult> {
  if (parsed.baseRef) return { baseRef: parsed.baseRef };
  const res = await app.asInstallation(parsed.owner, parsed.repo, 'GET', `/repos/${parsed.owner}/${parsed.repo}`);
  if (res.status === 404 || !res.json) return fail(404, `repository ${parsed.owner}/${parsed.repo} not found`);
  const raw = res.json as { default_branch?: string; private?: boolean };
  return { baseRef: raw.default_branch || 'main', ...(typeof raw.private === 'boolean' && { isPrivate: raw.private }) };
}

async function inspectPrMergeability(
  app: GithubApp,
  owner: string,
  repo: string,
  number: number,
  includeDrafts: boolean,
  sleep: (ms: number) => Promise<void>,
  retryDelaysMs: readonly number[],
): Promise<{ outcome: 'conflicting' | 'clean' | 'pending' | 'skip'; pr?: ConflictPrPayload }> {
  const fetchDetail = async () =>
    (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}`)).json as ConflictPrPayload | undefined;
  let pr = await fetchDetail();
  for (let i = 0; pr && pr.state === 'open' && (includeDrafts || !pr.draft); i++) {
    if (isPrConflicting(pr)) return { outcome: 'conflicting', pr };
    if (pr.mergeable !== null && pr.mergeable_state !== 'unknown') return { outcome: 'clean', pr };
    if (i >= retryDelaysMs.length) return { outcome: 'pending', pr };
    await sleep(retryDelaysMs[i]!);
    pr = await fetchDetail();
  }
  return { outcome: 'skip' };
}

function matchesCandidate(pr: ConflictPrPayload, parsed: ParsedConflictParams): boolean {
  if (typeof pr.number !== 'number') return false;
  if (!parsed.includeDrafts && pr.draft) return false;
  if (parsed.authors && !parsed.authors.has(String(pr.user?.login ?? '').toLowerCase())) return false;
  return true;
}

async function scanCandidates(
  app: GithubApp,
  deps: ConflictCheckDeps,
  parsed: ParsedConflictParams,
  candidates: ConflictPrPayload[],
  isPrivate: boolean | undefined,
): Promise<{ checked: number; conflictingNums: number[]; emitted: number; pending: number }> {
  const sleep = deps.sleep ?? defaultSleep;
  const retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let checked = 0;
  let emitted = 0;
  let pending = 0;
  const conflictingNums: number[] = [];
  for (const item of candidates) {
    const inspected = await inspectPrMergeability(app, parsed.owner, parsed.repo, item.number!, parsed.includeDrafts, sleep, retryDelaysMs);
    if (inspected.outcome === 'skip') continue;
    checked++;
    if (inspected.outcome === 'pending') pending++;
    if (inspected.outcome !== 'conflicting' || !inspected.pr) continue;
    conflictingNums.push(item.number!);
    const ev = prConflictingEvent(parsed.owner, parsed.repo, inspected.pr, {
      ...(parsed.baseSha && { baseSha: parsed.baseSha }),
      ...(isPrivate !== undefined && { isPrivate }),
    });
    if (ev && deps.emit) {
      deps.emit(ev);
      emitted++;
    }
  }
  return { checked, conflictingNums, emitted, pending };
}

async function collectMatchingCandidates(app: GithubApp, parsed: ParsedConflictParams, baseRef: string): Promise<ConflictPrPayload[]> {
  const candidates: ConflictPrPayload[] = [];
  const listPath = `/repos/${parsed.owner}/${parsed.repo}/pulls?state=open&base=${encodeURIComponent(baseRef)}&per_page=30`;
  await pagedGet<ConflictPrPayload>(app, parsed.owner, parsed.repo, listPath, {
    onPage: (page) => {
      for (const pr of page) {
        if (!matchesCandidate(pr, parsed)) continue;
        candidates.push(pr);
        if (candidates.length >= parsed.maxPrs) return false;
      }
    },
  });
  return candidates;
}

/** Deterministically checks open PRs targeting a base branch for merge conflicts and emits `github.pr.conflicting` events. */
export async function checkPrConflicts(
  app: GithubApp,
  deps: ConflictCheckDeps,
  params: Record<string, unknown>,
): Promise<TriggerActionResult> {
  const parsed = parseConflictParams(params);
  if ('ok' in parsed) return parsed;
  try {
    const resolved = await resolveBase(app, parsed);
    if ('ok' in resolved) return resolved;
    const candidates = await collectMatchingCandidates(app, parsed, resolved.baseRef);
    const { checked, conflictingNums, emitted, pending } = await scanCandidates(app, deps, parsed, candidates, resolved.isPrivate);
    const conflicting = conflictingNums.length;
    const numsNote = conflicting ? ` (#${conflictingNums.join(', #')})` : '';
    const detail = `checked ${checked} PR(s) on ${parsed.owner}/${parsed.repo}@${resolved.baseRef}: ${conflicting} conflicting${numsNote}, ${emitted} emitted, ${pending} pending`;
    return { ok: true, status: 200, detail, data: { checked, conflicting, emitted, pending } };
  } catch (err) {
    return githubActionError(err);
  }
}
