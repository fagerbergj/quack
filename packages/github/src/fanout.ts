import { minTrust, submitToSession, type TriggerActionResult, type TrustLevel } from '@quack/sdk';
import { listOpenPulls, type GithubApp, type InstalledRepo } from './app.ts';

const DAY_MS = 86_400_000;

export type FanoutDeps = {
  distributorUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
};

type ParsedFanout = {
  skill: string;
  sessionPrefix: string;
  branchPrefix?: string;
  titlePrefix: string;
  prompt?: string;
  includeRepos?: Set<string>;
  excludeRepos: Set<string>;
  maxActiveDays?: number;
  agent: string;
  dryRun: boolean;
};

const fail = (status: number, detail: string): TriggerActionResult => ({ ok: false, status, detail });

function optionalString(params: Record<string, unknown>, key: string): string | undefined | null {
  const v = params[key];
  if (v === undefined || v === '') return undefined;
  return typeof v === 'string' ? v.trim() : null;
}

function parseMaxActiveDays(raw: unknown): number | undefined | null {
  if (raw === undefined || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseBoolean(raw: unknown): boolean | null {
  if (raw === undefined || raw === '') return false;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return v === 'true' ? true : v === 'false' ? false : null;
}

const parseRepoSet = (raw: string | undefined) =>
  new Set((raw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));

function parseFanoutParams(params: Record<string, unknown>): ParsedFanout | TriggerActionResult {
  const skill = optionalString(params, 'skill');
  const sessionPrefix = optionalString(params, 'sessionPrefix');
  if (!skill || !sessionPrefix) return fail(400, 'fanout_repos requires non-empty string params "skill" and "sessionPrefix"');
  const branchPrefix = optionalString(params, 'branchPrefix');
  const titlePrefix = optionalString(params, 'titlePrefix');
  const prompt = optionalString(params, 'prompt');
  const repoRaw = optionalString(params, 'repo');
  const excludeRaw = optionalString(params, 'excludeRepos');
  const agent = optionalString(params, 'agent');
  if ([branchPrefix, titlePrefix, prompt, repoRaw, excludeRaw, agent].includes(null)) {
    return fail(400, 'optional string params must be strings');
  }
  const maxActiveDays = parseMaxActiveDays(params.maxActiveDays);
  if (maxActiveDays === null) return fail(400, 'maxActiveDays must be a positive number');
  const dryRun = parseBoolean(params.dryRun);
  if (dryRun === null) return fail(400, 'dryRun must be a boolean');
  const includeRepos = parseRepoSet(repoRaw ?? undefined);
  return {
    skill,
    sessionPrefix,
    ...(branchPrefix && { branchPrefix }),
    titlePrefix: titlePrefix || 'Maintenance',
    ...(prompt && { prompt }),
    ...(includeRepos.size > 0 && { includeRepos }),
    excludeRepos: parseRepoSet(excludeRaw ?? undefined),
    ...(maxActiveDays !== undefined && { maxActiveDays }),
    agent: agent || 'quack',
    dryRun,
  };
}

function shouldSkipRepo(repo: InstalledRepo, parsed: ParsedFanout, nowMs: number): boolean {
  const lower = repo.fullName.toLowerCase();
  if (parsed.includeRepos && !parsed.includeRepos.has(lower)) return true;
  if (parsed.excludeRepos.has(lower)) return true;
  return !parsed.includeRepos && isStale(repo, nowMs, parsed.maxActiveDays);
}

function isStale(repo: InstalledRepo, nowMs: number, maxActiveDays: number | undefined): boolean {
  if (maxActiveDays === undefined) return false;
  if (!repo.pushedAt) return true;
  const pushedMs = Date.parse(repo.pushedAt);
  return !Number.isFinite(pushedMs) || nowMs - pushedMs > maxActiveDays * DAY_MS;
}

async function hasOpenBranchPr(app: GithubApp, repo: InstalledRepo, branchPrefix: string): Promise<boolean> {
  const pulls = await listOpenPulls(app, repo.owner, repo.repo, (p) => p.headRef.startsWith(branchPrefix));
  return pulls.some((p) => p.headRef.startsWith(branchPrefix));
}

async function dispatchOne(
  app: GithubApp,
  deps: FanoutDeps,
  parsed: ParsedFanout,
  repo: InstalledRepo,
  todayIso: string,
  callerTrust?: TrustLevel,
): Promise<{ status: 'dispatched' | 'skipped' | 'failed'; reason?: string }> {
  try {
    if (parsed.branchPrefix && (await hasOpenBranchPr(app, repo, parsed.branchPrefix))) {
      return { status: 'skipped' };
    }
    if (parsed.dryRun) return { status: 'dispatched' };
    const base = `Run ${parsed.skill} for ${repo.fullName}.`;
    const input = parsed.prompt ? `${base}\n\n${parsed.prompt}` : base;
    const trust = minTrust(repo.private ? 'private' : 'public', callerTrust) ?? 'public';
    const res = await submitToSession(
      deps.distributorUrl,
      {
        key: `${parsed.sessionPrefix}:${repo.fullName}`,
        agent: parsed.agent,
        trust,
        title: `${parsed.titlePrefix}: ${repo.fullName}`,
        skills: [parsed.skill],
        input,
        requestId: `fanout:${parsed.skill}:${repo.fullName}:${todayIso}`,
        whenBusy: 'followUp',
      },
      deps.fetch,
    );
    if (!res.ok) return { status: 'failed', reason: `${repo.fullName}: HTTP ${res.status}` };
    return { status: 'dispatched' };
  } catch (err) {
    return { status: 'failed', reason: `${repo.fullName}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function formatFanoutResult(parsed: ParsedFanout, dispatched: string[], skipped: string[], failed: string[]): TriggerActionResult {
  const dryData = parsed.dryRun ? { dryRun: true } : {};
  if (dispatched.length === 0 && failed.length > 0) {
    return {
      ok: false,
      status: 502,
      detail: `dispatched 0 repo(s), skipped ${skipped.length}, failed ${failed.length}: ${failed.join('; ')}`,
      data: { ...dryData, dispatched, skipped, failed },
    };
  }
  const suffix = failed.length ? `, failed ${failed.length}` : '';
  const detail = parsed.dryRun
    ? `dry run: would dispatch ${dispatched.length} repo(s), skip ${skipped.length}${dispatched.length ? ` (${dispatched.join(', ')})` : ''}${suffix}`
    : `dispatched ${dispatched.length} repo(s), skipped ${skipped.length}${suffix}`;
  return { ok: true, status: 200, detail, data: { ...dryData, dispatched, skipped, ...(failed.length && { failed }) } };
}

/** Deterministically fans out one scheduled session per active installed repository, skipping excluded, stale, or open-PR repos. */
export async function fanoutRepos(app: GithubApp, deps: FanoutDeps, params: Record<string, unknown>, callerTrust?: TrustLevel): Promise<TriggerActionResult> {
  const parsed = parseFanoutParams(params);
  if ('ok' in parsed) return parsed;
  let repos: InstalledRepo[];
  try {
    repos = await app.listInstallationRepos();
  } catch (err) {
    return fail(502, `could not list installation repositories: ${err instanceof Error ? err.message : String(err)}`);
  }
  const nowMs = (deps.now ?? Date.now)();
  const todayIso = new Date(nowMs).toISOString().slice(0, 10);
  const dispatched: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  for (const repo of repos) {
    if (shouldSkipRepo(repo, parsed, nowMs)) {
      skipped.push(repo.fullName);
      continue;
    }
    const out = await dispatchOne(app, deps, parsed, repo, todayIso, callerTrust);
    if (out.status === 'dispatched') dispatched.push(repo.fullName);
    else if (out.status === 'skipped') skipped.push(repo.fullName);
    else failed.push(out.reason ?? repo.fullName);
  }
  return formatFanoutResult(parsed, dispatched, skipped, failed);
}
