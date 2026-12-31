import { minTrust, submitToSession, type TriggerActionResult, type TrustLevel } from '@quack/sdk';
import type { GithubApp, InstalledRepo } from './app.ts';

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
  excludeRepos: Set<string>;
  maxActiveDays?: number;
  agent: string;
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

function parseFanoutParams(params: Record<string, unknown>): ParsedFanout | TriggerActionResult {
  const skill = optionalString(params, 'skill');
  const sessionPrefix = optionalString(params, 'sessionPrefix');
  if (!skill || !sessionPrefix) return fail(400, 'fanout_repos requires non-empty string params "skill" and "sessionPrefix"');
  const branchPrefix = optionalString(params, 'branchPrefix');
  const titlePrefix = optionalString(params, 'titlePrefix');
  const prompt = optionalString(params, 'prompt');
  const excludeRaw = optionalString(params, 'excludeRepos');
  const agent = optionalString(params, 'agent');
  if ([branchPrefix, titlePrefix, prompt, excludeRaw, agent].includes(null)) {
    return fail(400, 'optional string params must be strings');
  }
  const maxActiveDays = parseMaxActiveDays(params.maxActiveDays);
  if (maxActiveDays === null) return fail(400, 'maxActiveDays must be a positive number');
  const excludeRepos = new Set((excludeRaw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  return {
    skill,
    sessionPrefix,
    ...(branchPrefix && { branchPrefix }),
    titlePrefix: titlePrefix || 'Maintenance',
    ...(prompt && { prompt }),
    excludeRepos,
    ...(maxActiveDays !== undefined && { maxActiveDays }),
    agent: agent || 'quack',
  };
}

function isStale(repo: InstalledRepo, nowMs: number, maxActiveDays: number | undefined): boolean {
  if (maxActiveDays === undefined) return false;
  if (!repo.pushedAt) return true;
  const pushedMs = Date.parse(repo.pushedAt);
  return !Number.isFinite(pushedMs) || nowMs - pushedMs > maxActiveDays * DAY_MS;
}

async function hasOpenBranchPr(app: GithubApp, repo: InstalledRepo, branchPrefix: string): Promise<boolean> {
  const res = await app.asInstallation(repo.owner, repo.repo, 'GET', `/repos/${repo.owner}/${repo.repo}/pulls?state=open&per_page=50`);
  if (!Array.isArray(res.json)) return false;
  return (res.json as Array<{ head?: { ref?: unknown } }>).some((p) => typeof p?.head?.ref === 'string' && p.head.ref.startsWith(branchPrefix));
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
    const base = `Load the ${parsed.skill} skill for ${repo.fullName}.`;
    const input = parsed.prompt ? `${base}\n\n${parsed.prompt}` : base;
    const trust = minTrust(repo.private ? 'private' : 'public', callerTrust) ?? 'public';
    const res = await submitToSession(
      deps.distributorUrl,
      {
        key: `${parsed.sessionPrefix}:${repo.fullName}`,
        agent: parsed.agent,
        trust,
        title: `${parsed.titlePrefix}: ${repo.fullName}`,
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
    if (parsed.excludeRepos.has(repo.fullName.toLowerCase()) || isStale(repo, nowMs, parsed.maxActiveDays)) {
      skipped.push(repo.fullName);
      continue;
    }
    const out = await dispatchOne(app, deps, parsed, repo, todayIso, callerTrust);
    if (out.status === 'dispatched') dispatched.push(repo.fullName);
    else if (out.status === 'skipped') skipped.push(repo.fullName);
    else failed.push(out.reason ?? repo.fullName);
  }
  if (dispatched.length === 0 && failed.length > 0) {
    return { ok: false, status: 502, detail: `dispatched 0 repo(s), skipped ${skipped.length}, failed ${failed.length}: ${failed.join('; ')}`, data: { dispatched, skipped, failed } };
  }
  const suffix = failed.length ? `, failed ${failed.length}` : '';
  return { ok: true, status: 200, detail: `dispatched ${dispatched.length} repo(s), skipped ${skipped.length}${suffix}`, data: { dispatched, skipped, ...(failed.length && { failed }) } };
}
