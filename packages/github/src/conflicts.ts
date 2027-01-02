import type { AppContext, TriggerActionResult } from '@quack/sdk';
import { GithubError, NoInstallation, pagedGet, RateLimited, type GithubApp } from './app.ts';
import {
  classifyMergeability,
  emitMergeabilityIfChanged,
  type MergeabilityPrPayload,
  type MergeabilityState,
  type MergeabilityStore,
} from './mergeability.ts';

const NAME_RE = /^[\w.-]+$/;
const DEFAULT_MAX_PRS = 20;
const MAX_PRS_CAP = 50;
const DEFAULT_RETRY_DELAYS_MS = [1_500, 3_000] as const;
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type MergeabilityCheckDeps = {
  emit?: AppContext['emit'];
  states: MergeabilityStore;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: readonly number[];
};

type ParsedMergeabilityParams = {
  owner: string;
  repo: string;
  baseRef?: string;
  baseSha?: string;
  authors?: Set<string>;
  includeDrafts: boolean;
  maxPrs: number;
};

const fail = (status: number, detail: string): TriggerActionResult => ({ ok: false, status, detail });

/** Maps GitHub App transport and installation errors to trigger-action HTTP results. */
export function githubActionError(err: unknown): TriggerActionResult {
  if (err instanceof NoInstallation) return fail(404, err.message);
  if (err instanceof RateLimited) return fail(503, err.message);
  if (err instanceof GithubError) return fail(err.status >= 500 || err.status === 401 ? 502 : err.status, err.message);
  return fail(500, err instanceof Error ? err.message : String(err));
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

function parseMergeabilityParams(params: Record<string, unknown>): ParsedMergeabilityParams | TriggerActionResult {
  const owner = optionalStr(params, 'owner') ?? '';
  const repo = optionalStr(params, 'repo') ?? '';
  if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) return fail(400, 'check_pr_mergeability requires valid owner and repo');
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

async function resolveBase(app: GithubApp, parsed: ParsedMergeabilityParams): Promise<{ baseRef: string; isPrivate?: boolean } | TriggerActionResult> {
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
): Promise<{ outcome: 'known' | 'pending' | 'skip'; state?: MergeabilityState; pr?: MergeabilityPrPayload }> {
  const fetchDetail = async () =>
    (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}`)).json as MergeabilityPrPayload | undefined;
  let pr = await fetchDetail();
  for (let i = 0; pr && pr.state === 'open' && (includeDrafts || !pr.draft); i++) {
    const state = classifyMergeability(pr);
    if (state) return { outcome: 'known', state, pr };
    if (i >= retryDelaysMs.length) return { outcome: 'pending', pr };
    await sleep(retryDelaysMs[i]!);
    pr = await fetchDetail();
  }
  return { outcome: 'skip' };
}

function matchesCandidate(pr: MergeabilityPrPayload, parsed: ParsedMergeabilityParams): boolean {
  if (typeof pr.number !== 'number') return false;
  if (!parsed.includeDrafts && pr.draft) return false;
  if (parsed.authors && !parsed.authors.has(String(pr.user?.login ?? '').toLowerCase())) return false;
  return true;
}

async function scanCandidates(
  app: GithubApp,
  deps: MergeabilityCheckDeps,
  parsed: ParsedMergeabilityParams,
  candidates: MergeabilityPrPayload[],
  isPrivate: boolean | undefined,
): Promise<{ checked: number; conflictingNums: number[]; changed: number; emitted: number; pending: number }> {
  const sleep = deps.sleep ?? defaultSleep;
  const retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let checked = 0;
  let changed = 0;
  let emitted = 0;
  let pending = 0;
  const conflictingNums: number[] = [];
  for (const item of candidates) {
    const inspected = await inspectPrMergeability(app, parsed.owner, parsed.repo, item.number!, parsed.includeDrafts, sleep, retryDelaysMs);
    if (inspected.outcome === 'skip') continue;
    checked++;
    if (inspected.outcome === 'pending' || !inspected.pr) { pending++; continue; }
    if (inspected.state === 'conflicting') conflictingNums.push(item.number!);
    const out = emitMergeabilityIfChanged(deps.states, deps.emit, parsed.owner, parsed.repo, inspected.pr, {
      ...(parsed.baseSha && { baseSha: parsed.baseSha }),
      ...(isPrivate !== undefined && { isPrivate }),
    });
    if (out.changed) changed++;
    if (out.emitted) emitted++;
  }
  return { checked, conflictingNums, changed, emitted, pending };
}

async function collectMatchingCandidates(app: GithubApp, parsed: ParsedMergeabilityParams, baseRef: string): Promise<MergeabilityPrPayload[]> {
  const candidates: MergeabilityPrPayload[] = [];
  const listPath = `/repos/${parsed.owner}/${parsed.repo}/pulls?state=open&base=${encodeURIComponent(baseRef)}&per_page=30`;
  await pagedGet<MergeabilityPrPayload>(app, parsed.owner, parsed.repo, listPath, {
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

/** Deterministically checks open PRs targeting a base branch for mergeability transitions and emits `github.pr.mergeability_changed` events. */
export async function checkPrMergeability(
  app: GithubApp,
  deps: MergeabilityCheckDeps,
  params: Record<string, unknown>,
): Promise<TriggerActionResult> {
  const parsed = parseMergeabilityParams(params);
  if ('ok' in parsed) return parsed;
  try {
    const resolved = await resolveBase(app, parsed);
    if ('ok' in resolved) return resolved;
    const candidates = await collectMatchingCandidates(app, parsed, resolved.baseRef);
    const { checked, conflictingNums, changed, emitted, pending } = await scanCandidates(app, deps, parsed, candidates, resolved.isPrivate);
    const conflicting = conflictingNums.length;
    const numsNote = conflicting ? ` (#${conflictingNums.join(', #')})` : '';
    const detail = `checked ${checked} PR(s) on ${parsed.owner}/${parsed.repo}@${resolved.baseRef}: ${conflicting} conflicting${numsNote}, ${changed} changed, ${emitted} emitted, ${pending} pending`;
    return { ok: true, status: 200, detail, data: { checked, conflicting, changed, emitted, pending } };
  } catch (err) {
    return githubActionError(err);
  }
}
