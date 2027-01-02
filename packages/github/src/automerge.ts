import type { AppContext, TriggerActionResult } from '@quack/sdk';
import { GithubError, type GithubApp } from './app.ts';
import { githubActionError } from './conflicts.ts';
import { allCheckRuns, allReviews } from './feedback.ts';
import {
  emitMergeabilityIfChanged,
  isPrConflicting,
  PASSING_CONCLUSIONS,
  type MergeabilityPrPayload,
  type MergeabilityStore,
} from './mergeability.ts';
import type { AutoMergeSettings, MergeMethod } from './settings.ts';

const SHA_RE = /^[0-9a-f]{40}$/;
const NAME_RE = /^[\w.-]+$/;
const CONFLICT_MSG_RE = /not mergeable|merge conflict|conflict/i;
const METHODS = new Set<string>(['squash', 'merge', 'rebase']);

type AutoMergeDeps = { emit?: AppContext['emit']; states?: MergeabilityStore };
type ParsedMerge = { owner: string; repo: string; number: number; headSha: string; method: MergeMethod };
type LivePr = MergeabilityPrPayload & {
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } };
  base?: { sha?: string; ref?: string; repo?: { full_name?: string; private?: boolean } };
};
type RawReview = { user?: { login?: string }; state?: string; commit_id?: string };

const fail = (status: number, detail: string): TriggerActionResult => ({ ok: false, status, detail });

const parsePositiveInt = (v: unknown): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : typeof v === 'string' && /^[1-9]\d*$/.test(v.trim()) ? Number(v.trim()) : NaN;

function parseMergeParams(params: Record<string, unknown>, policy: AutoMergeSettings): ParsedMerge | TriggerActionResult {
  const owner = typeof params.owner === 'string' ? params.owner.trim() : '';
  const repo = typeof params.repo === 'string' ? params.repo.trim() : '';
  const number = parsePositiveInt(params.number);
  const headSha = typeof params.headSha === 'string' ? params.headSha.trim().toLowerCase() : '';
  const allowedMethods = policy.methods?.length ? policy.methods : (['squash'] as MergeMethod[]);
  const method = (typeof params.method === 'string' && params.method.trim() ? params.method.trim().toLowerCase() : allowedMethods[0]!) as MergeMethod;
  if (!NAME_RE.test(owner) || !NAME_RE.test(repo) || !Number.isInteger(number) || number < 1) return fail(400, 'need valid owner, repo, and positive pull request number');
  if (!SHA_RE.test(headSha)) return fail(400, 'headSha must be a 40-character lowercase hex SHA');
  if (!METHODS.has(method) || !allowedMethods.includes(method)) return fail(403, `merge method "${method}" is not allowed by autoMerge policy`);
  return { owner, repo, number, headSha, method };
}

function latestReviewsByUser(reviews: RawReview[]): Map<string, { state: string; commitId: string }> {
  const latest = new Map<string, { state: string; commitId: string }>();
  for (const r of reviews) {
    const login = (r.user?.login ?? '').toLowerCase();
    const state = (r.state ?? '').toUpperCase();
    if (!login || state === 'PENDING' || state === 'COMMENTED') continue;
    latest.set(login, { state, commitId: (r.commit_id ?? '').toLowerCase() });
  }
  return latest;
}

async function checkReviews(app: GithubApp, owner: string, repo: string, number: number, headSha: string): Promise<TriggerActionResult | undefined> {
  const botLogin = `${(await app.slug()).toLowerCase()}[bot]`;
  const reviews = (await allReviews(app, owner, repo, `/repos/${owner}/${repo}/pulls/${number}`)) as RawReview[];
  const latest = latestReviewsByUser(reviews);
  const appReview = latest.get(botLogin);
  if (!appReview || appReview.state !== 'APPROVED' || appReview.commitId !== headSha) {
    return fail(403, `autoMerge requires an APPROVED review from ${botLogin} on ${headSha.slice(0, 8)}`);
  }
  const blocker = [...latest.entries()].find(([login, rev]) => login !== botLogin && rev.state === 'CHANGES_REQUESTED' && rev.commitId === headSha);
  if (blocker) return fail(409, `${blocker[0]} requested changes on ${headSha.slice(0, 8)}`);
  return undefined;
}

async function checkCommitCi(app: GithubApp, owner: string, repo: string, headSha: string): Promise<TriggerActionResult | undefined> {
  const runs = await allCheckRuns(app, owner, repo, headSha);
  if (!runs.length) return fail(409, `no check runs recorded for ${headSha.slice(0, 8)}`);
  const bad = runs.find((r) => r.status !== 'completed' || !PASSING_CONCLUSIONS.has(String(r.conclusion ?? '').toLowerCase()));
  if (bad) return fail(409, `check run "${bad.name ?? 'unknown'}" is ${bad.status}/${bad.conclusion ?? 'none'}`);
  const statusBody = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/commits/${headSha}/status`)).json as {
    state?: string; statuses?: unknown[];
  } | undefined;
  if ((statusBody?.statuses?.length ?? 0) > 0 && statusBody?.state !== 'success') {
    return fail(409, `combined commit status is "${statusBody?.state ?? 'unknown'}"`);
  }
  return undefined;
}

function checkPrEligibility(pr: LivePr | undefined, parsed: ParsedMerge, policy: AutoMergeSettings): TriggerActionResult | undefined {
  if (!pr) return fail(404, `pull request ${parsed.owner}/${parsed.repo}#${parsed.number} not found`);
  const author = String(pr.user?.login ?? '').toLowerCase();
  if (!policy.authors.some((a) => a.toLowerCase() === author)) return fail(403, `author "${pr.user?.login ?? ''}" is not in autoMerge.authors`);
  if (pr.state !== 'open') return fail(409, `pull request is ${String(pr.state ?? 'not open')}`);
  if (pr.draft) return fail(409, 'pull request is a draft');
  if (String(pr.head?.sha ?? '').toLowerCase() !== parsed.headSha) return fail(409, `pull request moved to ${String(pr.head?.sha ?? 'unknown')}`);
  return undefined;
}

async function verifyReviewAndCi(app: GithubApp, parsed: ParsedMerge, policy: AutoMergeSettings): Promise<TriggerActionResult | undefined> {
  if (policy.requireAppApproval !== false) {
    const revErr = await checkReviews(app, parsed.owner, parsed.repo, parsed.number, parsed.headSha);
    if (revErr) return revErr;
  }
  if (policy.requireChecksPass !== false) return checkCommitCi(app, parsed.owner, parsed.repo, parsed.headSha);
  return undefined;
}

async function cleanupHeadBranch(app: GithubApp, pr: LivePr | undefined, parsed: ParsedMerge, policy: AutoMergeSettings) {
  const headRepo = pr?.head?.repo?.full_name;
  const headRef = pr?.head?.ref;
  if (!policy.deleteBranch || !headRepo || headRepo !== pr?.base?.repo?.full_name || !headRef) return;
  await app.asInstallation(parsed.owner, parsed.repo, 'DELETE', `/repos/${parsed.owner}/${parsed.repo}/git/refs/heads/${encodeURIComponent(headRef)}`).catch(() => {});
}

function emitConflict(deps: AutoMergeDeps | undefined, parsed: ParsedMerge, pr: LivePr | undefined, forceConflicting = false) {
  if (!deps?.emit || !deps.states || !pr) return;
  const payload: MergeabilityPrPayload = {
    ...pr,
    number: pr.number ?? parsed.number,
    ...(forceConflicting && { mergeable: false, mergeable_state: 'dirty' }),
  };
  emitMergeabilityIfChanged(deps.states, deps.emit, parsed.owner, parsed.repo, payload);
}

const isConflictFailure = (status: number, message: string) =>
  (status === 405 || status === 409) && CONFLICT_MSG_RE.test(message);

/** Deterministically merges an eligible PR only after verifying live author allowlist, exact head SHA, CI checks, and app approval. */
export async function mergePullRequest(
  app: GithubApp,
  policy: AutoMergeSettings | undefined,
  params: Record<string, unknown>,
  deps?: AutoMergeDeps,
): Promise<TriggerActionResult> {
  if (!policy?.authors?.length) return fail(403, 'autoMerge is not enabled in github settings');
  const parsed = parseMergeParams(params, policy);
  if ('ok' in parsed) return parsed;
  const fullRepo = `${parsed.owner}/${parsed.repo}`.toLowerCase();
  if (policy.repos?.length && !policy.repos.some((r) => r.toLowerCase() === fullRepo)) return fail(403, `repository "${parsed.owner}/${parsed.repo}" is not in autoMerge.repos`);
  let pr: LivePr | undefined;
  try {
    pr = (await app.asInstallation(parsed.owner, parsed.repo, 'GET', `/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}`)).json as LivePr | undefined;
    const prErr = checkPrEligibility(pr, parsed, policy);
    if (prErr) return prErr;
    if (isPrConflicting(pr)) {
      emitConflict(deps, parsed, pr);
      return fail(409, 'pull request is not mergeable due to merge conflicts');
    }
    const guardErr = await verifyReviewAndCi(app, parsed, policy);
    if (guardErr) return guardErr;
    const merged = await app.asInstallation(parsed.owner, parsed.repo, 'PUT', `/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}/merge`, { sha: parsed.headSha, merge_method: parsed.method });
    if (merged.status < 200 || merged.status >= 300) {
      const msg = typeof (merged.json as { message?: unknown } | undefined)?.message === 'string' ? (merged.json as { message: string }).message : '';
      if (isConflictFailure(merged.status, msg)) emitConflict(deps, parsed, pr, true);
      return fail(merged.status, `GitHub refused merge (${merged.status})`);
    }
    await cleanupHeadBranch(app, pr, parsed, policy);
    return { ok: true, status: 200, data: { merged: true, sha: parsed.headSha, method: parsed.method } };
  } catch (err) {
    if (err instanceof GithubError && isConflictFailure(err.status, err.message)) emitConflict(deps, parsed, pr, true);
    return githubActionError(err);
  }
}
