import type { TriggerActionResult } from '@quack/sdk';
import { GithubError, NoInstallation, RateLimited, type GithubApp } from './app.ts';
import type { AutoMergeSettings, MergeMethod } from './settings.ts';

const SHA_RE = /^[0-9a-f]{40}$/;
const NAME_RE = /^[\w.-]+$/;
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const METHODS = new Set<string>(['squash', 'merge', 'rebase']);

type ParsedMerge = { owner: string; repo: string; number: number; headSha: string; method: MergeMethod };
type LivePr = {
  state?: string;
  draft?: boolean;
  user?: { login?: string };
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } };
  base?: { repo?: { full_name?: string } };
};
type RawReview = { user?: { login?: string }; state?: string; commit_id?: string };

const fail = (status: number, detail: string): TriggerActionResult => ({ ok: false, status, detail });

function parseMergeParams(params: Record<string, unknown>, policy: AutoMergeSettings): ParsedMerge | TriggerActionResult {
  const owner = typeof params.owner === 'string' ? params.owner.trim() : '';
  const repo = typeof params.repo === 'string' ? params.repo.trim() : '';
  const number = Number(params.number);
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
  const reviews = ((await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`)).json ?? []) as RawReview[];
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
  const checksBody = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=100`)).json as {
    check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }>;
  } | undefined;
  const runs = checksBody?.check_runs ?? [];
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

async function verifyMergeGuards(app: GithubApp, pr: LivePr | undefined, parsed: ParsedMerge, policy: AutoMergeSettings): Promise<TriggerActionResult | undefined> {
  const prErr = checkPrEligibility(pr, parsed, policy);
  if (prErr) return prErr;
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

function errorResult(err: unknown): TriggerActionResult {
  if (err instanceof NoInstallation) return fail(404, err.message);
  if (err instanceof RateLimited) return fail(503, err.message);
  if (err instanceof GithubError) return fail(err.status >= 500 || err.status === 401 ? 502 : err.status, err.message);
  return fail(500, err instanceof Error ? err.message : String(err));
}

/** Deterministically merges an eligible PR only after verifying live author allowlist, exact head SHA, CI checks, and app approval. */
export async function mergePullRequest(app: GithubApp, policy: AutoMergeSettings | undefined, params: Record<string, unknown>): Promise<TriggerActionResult> {
  if (!policy?.authors?.length) return fail(403, 'autoMerge is not enabled in github settings');
  const parsed = parseMergeParams(params, policy);
  if ('ok' in parsed) return parsed;
  const fullRepo = `${parsed.owner}/${parsed.repo}`.toLowerCase();
  if (policy.repos?.length && !policy.repos.some((r) => r.toLowerCase() === fullRepo)) return fail(403, `repository "${parsed.owner}/${parsed.repo}" is not in autoMerge.repos`);
  try {
    const pr = (await app.asInstallation(parsed.owner, parsed.repo, 'GET', `/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}`)).json as LivePr | undefined;
    const guardErr = await verifyMergeGuards(app, pr, parsed, policy);
    if (guardErr) return guardErr;
    const merged = await app.asInstallation(parsed.owner, parsed.repo, 'PUT', `/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}/merge`, { sha: parsed.headSha, merge_method: parsed.method });
    if (merged.status < 200 || merged.status >= 300) return fail(merged.status, `GitHub refused merge (${merged.status})`);
    await cleanupHeadBranch(app, pr, parsed, policy);
    return { ok: true, status: 200, data: { merged: true, sha: parsed.headSha, method: parsed.method } };
  } catch (err) {
    return errorResult(err);
  }
}
