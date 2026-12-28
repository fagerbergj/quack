import { randomUUID } from 'node:crypto';
import type { DomainEvent } from '@quack/sdk';
import { AdapterError, fetchSourceCandidates, type AdapterOptions } from './adapters.ts';
import { groupFilterTarget, mergeCandidateGroups, preFilterReason, type CandidateGroup } from './curator.ts';
import type { NewsDb, NewItemRecord } from './db.ts';
import { NEWS_REPORT_KIND } from './report.ts';
import type {
  DiscoveredItemInput, Mute, NewsReportArtifact, PollCandidatesResult, PolledCandidateGroup,
  PublishDecisionInput, PublishReportInput, PublishReportResult, Run, RunSourceError, RunStatus,
  RunTrigger, Source, SourceConfig, SourceError, SourceKind, SourcePollResult, SourceTestResult, StagedCandidate,
} from './types.ts';
import { validatePublicHttpsUrl } from './validate.ts';

export type DispatchRunFn = (opts: {
  principal: string;
  run: Run;
  sessionKey: string;
  sourceIds?: string[];
  forceAllSources?: boolean;
  note?: string | null;
}) => Promise<void>;

export type NewsRunnerDeps = {
  db: NewsDb;
  adapterOpts: AdapterOptions;
  dispatchRun?: DispatchRunFn;
  emit?: (event: DomainEvent) => void;
  now: () => number;
  staleRunMs?: number;
};

const TERMINAL_RUN_STATUSES = new Set<RunStatus>(['completed', 'partially_completed', 'failed']);
const DEFAULT_STALE_RUN_MS = 30 * 60_000;
const STALE_RUN_ERROR: SourceError = { code: 'run_abandoned', message: 'Run expired before publishing; claimed candidates were released.' };
const DEFAULT_SKIP_RATIONALE = 'Did not meet report signal bar.';
const SUMMARY_PREVIEW_LIMIT = 600;

/** Resolves the session key hosting News Report curation turns and sealed `news.report` artifacts. */
export function reportSessionKey(principal: string): string {
  if (!principal || principal === 'tailnet') return 'news:reports';
  const slug = principal.replace(/^person:/, '').replace(/[^A-Za-z0-9._-]+/g, '-');
  return `news:reports-${slug || 'user'}`;
}

const toSourceError = (err: unknown): SourceError =>
  err instanceof AdapterError ? { code: err.code, message: err.message } : { code: 'source_error', message: err instanceof Error ? err.message : String(err) };

const trimOrNull = (v: string | null | undefined): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const normalizeUrl = (url: string): string => url.trim().replace(/\/+$/, '').toLowerCase();
const clampScore = (v: number | null | undefined): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;

function isSourceDue(s: Source, nowMs: number): boolean {
  if (!s.lastPolledAt) return true;
  const lastMs = Date.parse(s.lastPolledAt);
  return !Number.isFinite(lastMs) || nowMs - lastMs >= s.pollIntervalMinutes * 60_000;
}

function selectSources(active: Source[], opts: { sourceIds?: string[]; forceAllSources?: boolean }, nowMs: number): Source[] {
  if (opts.sourceIds?.length) {
    const want = new Set(opts.sourceIds);
    return active.filter((s) => want.has(s.id));
  }
  return opts.forceAllSources ? active : active.filter((s) => isSourceDue(s, nowMs));
}

function toPolledGroup(group: CandidateGroup, groupIndex: number, mutes: Mute[], exclusions: string[]): PolledCandidateGroup {
  const p = group.primary;
  return {
    groupIndex,
    title: p.title,
    url: p.url,
    sourceId: p.sourceId,
    sourceName: p.sourceName,
    sourceKind: p.sourceKind,
    author: p.author ?? null,
    version: p.version ?? null,
    publishedAt: p.publishedAt ?? null,
    summary: p.summary ? p.summary.slice(0, SUMMARY_PREVIEW_LIMIT) : null,
    mergedFrom: group.mergedFrom,
    preFilteredReason: preFilterReason(groupFilterTarget(group), mutes, exclusions) ?? null,
  };
}

function resolveFeedVerdict(
  sourceName: string,
  decision: PublishDecisionInput | undefined,
  opts: { quiet: boolean; blocked: string | undefined; validCats: Set<string> },
): Pick<NewItemRecord, 'disposition' | 'categoryId' | 'whyItMatters' | 'skipRationale'> {
  if (!opts.quiet && !opts.blocked && decision?.disposition === 'curated') {
    const cat = decision.categoryId;
    return {
      disposition: 'curated',
      categoryId: cat && opts.validCats.has(cat) ? cat : null,
      whyItMatters: trimOrNull(decision.whyItMatters) ?? `Surfaced from ${sourceName}.`,
      skipRationale: null,
    };
  }
  const fallbackSkip = opts.quiet ? 'Run completed quietly (no items met signal bar).' : DEFAULT_SKIP_RATIONALE;
  return {
    disposition: 'filtered',
    categoryId: null,
    whyItMatters: null,
    skipRationale: opts.blocked ?? trimOrNull(decision?.skipRationale) ?? fallbackSkip,
  };
}

function buildFeedRecord(
  group: CandidateGroup,
  decision: PublishDecisionInput | undefined,
  opts: { quiet: boolean; blocked: string | undefined; validCats: Set<string>; runId: string },
): NewItemRecord {
  const p = group.primary;
  return {
    id: `itm_${randomUUID().slice(0, 12)}`,
    ...resolveFeedVerdict(p.sourceName, decision, opts),
    state: 'unread',
    saved: false,
    title: trimOrNull(decision?.title) ?? p.title,
    summary: trimOrNull(decision?.summary) ?? p.summary ?? null,
    url: p.url,
    canonicalUrl: p.canonicalUrl ?? null,
    sourceId: p.sourceId,
    sourceKind: p.sourceKind,
    sourceName: p.sourceName,
    author: p.author ?? null,
    version: p.version ?? null,
    mergedFrom: group.mergedFrom,
    relevanceScore: clampScore(decision?.relevanceScore),
    reportId: null,
    runId: opts.runId,
    publishedAt: p.publishedAt ?? null,
    discoveredAt: p.discoveredAt,
    feedback: 'none',
  };
}

function buildDiscoveredRecord(
  item: DiscoveredItemInput,
  opts: { blocked: string | undefined; validCats: Set<string>; runId: string; nowIso: string },
): NewItemRecord {
  const url = item.url.trim();
  const sourceName = trimOrNull(item.sourceName) ?? new URL(url).hostname;
  const keep = !opts.blocked;
  const categoryId = keep && item.categoryId && opts.validCats.has(item.categoryId) ? item.categoryId : null;
  return {
    id: `itm_${randomUUID().slice(0, 12)}`,
    disposition: keep ? 'curated' : 'filtered',
    state: 'unread',
    saved: false,
    categoryId,
    title: item.title.trim(),
    summary: trimOrNull(item.summary),
    whyItMatters: keep ? item.whyItMatters.trim() : null,
    skipRationale: keep ? null : opts.blocked!,
    url,
    canonicalUrl: url,
    sourceId: 'web_discovery',
    sourceKind: 'web',
    sourceName,
    author: trimOrNull(item.author),
    version: null,
    mergedFrom: [{ sourceId: 'web_discovery', sourceItemId: null, url, sourceName, sourceKind: 'web' }],
    relevanceScore: clampScore(item.relevanceScore),
    reportId: null,
    runId: opts.runId,
    publishedAt: trimOrNull(item.publishedAt),
    discoveredAt: opts.nowIso,
    feedback: 'none',
  };
}

function collectDiscoveredRecords(
  items: DiscoveredItemInput[],
  seenUrls: Set<string>,
  opts: { mutes: Mute[]; exclusions: string[]; validCats: Set<string>; runId: string; nowIso: string },
): { curated: NewItemRecord[]; filtered: NewItemRecord[] } | { error: string } {
  const curated: NewItemRecord[] = [];
  const filtered: NewItemRecord[] = [];
  for (let i = 0; i < items.length; i++) {
    const raw = items[i]!;
    if (!trimOrNull(raw.title)) return { error: `discovered_items[${i}].title must be non-empty` };
    if (!trimOrNull(raw.whyItMatters)) return { error: `discovered_items[${i}].whyItMatters must be non-empty` };
    const urlErr = validatePublicHttpsUrl(raw.url, `discovered_items[${i}].url`);
    if (urlErr) return { error: `${urlErr.field}: ${urlErr.message}` };
    const key = normalizeUrl(raw.url);
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    const blocked = preFilterReason({ title: raw.title, summary: raw.summary, author: raw.author }, opts.mutes, opts.exclusions);
    const rec = buildDiscoveredRecord(raw, { blocked, validCats: opts.validCats, runId: opts.runId, nowIso: opts.nowIso });
    if (rec.disposition === 'curated') curated.push(rec);
    else filtered.push(rec);
  }
  return { curated, filtered };
}

/** Coordinates source probing, agentic candidate polling, report publishing, and session run dispatch. */
export function createNewsRunner(deps: NewsRunnerDeps) {
  const { db, adapterOpts, emit, now } = deps;
  const staleRunMs = Math.max(0, deps.staleRunMs ?? DEFAULT_STALE_RUN_MS);
  const inFlight = new Set<Promise<unknown>>();
  const principalChains = new Map<string, Promise<unknown>>();
  const iso = () => new Date(now()).toISOString();
  const emitEvent = (type: string, data: Record<string, unknown>) => emit?.({ id: `news:${randomUUID().slice(0, 12)}`, type, at: now(), data });

  function reclaimStaleRuns(principal: string, excludeRunId?: string): void {
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const staleBeforeIso = new Date(nowMs - staleRunMs).toISOString();
    for (const runId of db.releaseStaleRuns(principal, staleBeforeIso, nowIso, STALE_RUN_ERROR, excludeRunId)) {
      emitEvent('news.run.failed', { runId, errorCode: STALE_RUN_ERROR.code, completedAt: nowIso });
    }
  }

  function serialized<T>(principal: string, fn: () => Promise<T>): Promise<T> {
    const prev = principalChains.get(principal) ?? Promise.resolve();
    const task = prev.catch(() => undefined).then(fn);
    principalChains.set(principal, task);
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
      if (principalChains.get(principal) === task) principalChains.delete(principal);
    });
    return task;
  }

  async function probeConfig(sourceId: string | null, principal: string | null, kind: SourceKind, config: SourceConfig): Promise<SourceTestResult> {
    const startMs = now();
    const checkedAt = iso();
    try {
      const candidates = await fetchSourceCandidates(kind, config, adapterOpts);
      const latestItemAt = candidates.map((c) => c.publishedAt).filter((d): d is string => Boolean(d)).sort().at(-1) ?? null;
      if (sourceId && principal) db.recordSourcePoll(principal, sourceId, true, checkedAt, null, false);
      return {
        sourceId, valid: true, checkedAt, latencyMs: Math.max(0, now() - startMs), itemCount: candidates.length, latestItemAt,
        message: candidates.length ? `Reachable — ${candidates.length} sample item${candidates.length === 1 ? '' : 's'} found.` : 'Reachable — no items currently listed.',
        error: null,
      };
    } catch (err) {
      const error = toSourceError(err);
      if (sourceId && principal) db.recordSourcePoll(principal, sourceId, false, checkedAt, error, false);
      return { sourceId, valid: false, checkedAt, latencyMs: Math.max(0, now() - startMs), itemCount: null, latestItemAt: null, message: error.message, error };
    }
  }

  async function pollOneSource(principal: string, source: Source, runId?: string): Promise<SourcePollResult> {
    const polledAt = iso();
    try {
      const candidates = await fetchSourceCandidates(source.kind, source.config, adapterOpts);
      const staged = db.stageCandidates(principal, source, candidates, polledAt);
      db.recordSourcePoll(principal, source.id, true, polledAt, null, true);
      return { sourceId: source.id, polledAt, discoveredCount: candidates.length, newCandidateCount: staged.newCount, duplicateCount: staged.duplicateCount, error: null };
    } catch (err) {
      const error = toSourceError(err);
      db.recordSourcePoll(principal, source.id, false, polledAt, error, true);
      emitEvent('news.source.error', { sourceId: source.id, sourceName: source.name, errorCode: error.code, runId: runId ?? null, occurredAt: polledAt });
      return { sourceId: source.id, polledAt, discoveredCount: 0, newCandidateCount: 0, duplicateCount: 0, error };
    }
  }

  function buildPollResponse(principal: string, run: Run, claimed: StagedCandidate[]): PollCandidatesResult {
    const profile = db.getInterestProfile(principal, iso());
    const mutes = db.listAllMutes(principal);
    const groups = mergeCandidateGroups(claimed).map((g, idx) => toPolledGroup(g, idx, mutes, profile.exclusions));
    const recentFeedback = db.listRecentFeedback(principal, 20).map((item) => ({
      id: item.id, title: item.title, feedback: item.feedback, categoryId: item.categoryId, sourceName: item.sourceName,
    }));
    return {
      runId: run.id,
      sourcesChecked: run.sourcesChecked,
      discoveredCount: run.discoveredCount,
      newCandidateCount: run.newCandidateCount,
      sourceErrors: run.sourceErrors,
      groups,
      profile,
      mutes,
      recentFeedback,
    };
  }

  function resolvePollRun(
    principal: string,
    opts: { runId?: string; sourceIds?: string[]; forceAllSources?: boolean; triggeredBy?: RunTrigger; automationId?: string | null },
  ): { run: Run; sources: Source[]; scopedIds?: string[]; alreadyPolled: boolean } {
    const active = db.listAllActiveSources(principal);
    if (opts.runId) {
      const existing = db.getRun(principal, opts.runId);
      if (!existing) throw new Error(`Unknown run_id "${opts.runId}".`);
      if (TERMINAL_RUN_STATUSES.has(existing.status)) throw new Error(`Run "${existing.id}" is already finalized (status=${existing.status}).`);
      if (existing.phase === 'curating') return { run: existing, sources: [], alreadyPolled: true };
      const scoped = opts.sourceIds?.length ? opts.sourceIds : existing.sourceIds;
      const sources = opts.forceAllSources && !opts.sourceIds?.length
        ? active
        : active.filter((s) => new Set(scoped).has(s.id));
      return { run: existing, sources, scopedIds: opts.sourceIds?.length ? opts.sourceIds : undefined, alreadyPolled: false };
    }
    const sources = selectSources(active, opts, now());
    const run = db.createRun(principal, {
      triggeredBy: opts.triggeredBy ?? 'automations',
      automationId: opts.automationId ?? null,
      sourceIds: sources.map((s) => s.id),
      nowIso: iso(),
    });
    return { run, sources, scopedIds: opts.sourceIds?.length ? opts.sourceIds : undefined, alreadyPolled: false };
  }

  async function pollCandidates(
    principal: string,
    opts: { runId?: string; sourceIds?: string[]; forceAllSources?: boolean; triggeredBy?: RunTrigger; automationId?: string | null } = {},
  ): Promise<PollCandidatesResult> {
    return serialized(principal, async () => {
      reclaimStaleRuns(principal, opts.runId);
      const { run, sources, scopedIds, alreadyPolled } = resolvePollRun(principal, opts);
      if (alreadyPolled) return buildPollResponse(principal, run, db.listClaimedCandidates(principal, run.id));
      db.updateRun(principal, run.id, { status: 'running', phase: 'polling', startedAt: run.startedAt ?? iso() });
      let discoveredCount = 0;
      let newCandidateCount = 0;
      const sourceErrors: RunSourceError[] = [];
      for (const s of sources) {
        const res = await pollOneSource(principal, s, run.id);
        discoveredCount += res.discoveredCount;
        newCandidateCount += res.newCandidateCount;
        if (res.error) sourceErrors.push({ sourceId: s.id, sourceName: s.name, error: res.error });
      }
      const updated = db.updateRun(principal, run.id, {
        sourcesChecked: sources.length, discoveredCount, newCandidateCount, sourceErrors, phase: 'curating',
      })!;
      const claimed = db.claimUnconsumedCandidates(principal, run.id, scopedIds);
      return buildPollResponse(principal, updated, claimed);
    });
  }

  function finalizeQuietRun(principal: string, run: Run, filteredRecs: NewItemRecord[], nowIso: string): PublishReportResult {
    db.insertItems(principal, filteredRecs, nowIso);
    const allFailed = run.sourcesChecked > 0 && run.sourceErrors.length === run.sourcesChecked && filteredRecs.length === 0;
    if (allFailed) {
      const error: SourceError = { code: 'all_sources_failed', message: `All ${run.sourcesChecked} sources failed during polling.` };
      db.updateRun(principal, run.id, { status: 'failed', phase: null, keptCount: 0, filteredCount: 0, reportId: null, completedAt: nowIso, error });
      emitEvent('news.run.failed', { runId: run.id, errorCode: error.code, completedAt: nowIso });
      return { ok: true, status: 'quiet', runId: run.id, keptCount: 0, filteredCount: 0, runStatus: 'failed', message: error.message };
    }
    const runStatus: RunStatus = run.sourceErrors.length ? 'partially_completed' : 'completed';
    db.updateRun(principal, run.id, { status: runStatus, phase: null, keptCount: 0, filteredCount: filteredRecs.length, reportId: null, completedAt: nowIso });
    emitEvent('news.run.completed', { runId: run.id, reportId: null, sourcesChecked: run.sourcesChecked, keptCount: 0, filteredCount: filteredRecs.length, completedAt: nowIso });
    return { ok: true, status: 'quiet', runId: run.id, keptCount: 0, filteredCount: filteredRecs.length, runStatus, message: 'Quiet run completed; no report published.' };
  }

  function finalizePublishedReport(
    principal: string, run: Run, input: PublishReportInput, curatedRecs: NewItemRecord[], filteredRecs: NewItemRecord[], nowIso: string,
  ): PublishReportResult {
    const title = trimOrNull(input.title) ?? 'News Report';
    const summary = trimOrNull(input.summary) ?? `${curatedRecs.length} curated update${curatedRecs.length === 1 ? '' : 's'} surfaced.`;
    const highlights = (input.highlights ?? []).map((h) => h.trim()).filter(Boolean).slice(0, 5);
    const sessionKey = reportSessionKey(principal);
    const report = db.createReport(principal, {
      runId: run.id, title, summary, highlights, generatedAt: nowIso, publishedAt: nowIso,
      artifactId: `${sessionKey}/${NEWS_REPORT_KIND}`, artifactVersion: input.artifactVersion ?? null,
      keptCount: curatedRecs.length, filteredCount: filteredRecs.length, sourcesChecked: run.sourcesChecked,
      unreadCount: curatedRecs.length, itemIds: curatedRecs.map((r) => r.id),
    });
    const all = [...curatedRecs, ...filteredRecs];
    for (const r of all) r.reportId = report.id;
    db.insertItems(principal, all, nowIso);
    const runStatus: RunStatus = run.sourceErrors.length ? 'partially_completed' : 'completed';
    db.updateRun(principal, run.id, { status: runStatus, phase: null, keptCount: curatedRecs.length, filteredCount: filteredRecs.length, reportId: report.id, completedAt: nowIso });
    const artifact: NewsReportArtifact = {
      reportId: report.id, version: report.version, runId: run.id, title: report.title, summary: report.summary,
      highlights: report.highlights, generatedAt: nowIso, keptCount: curatedRecs.length, filteredCount: filteredRecs.length,
      sourcesChecked: run.sourcesChecked,
      items: curatedRecs.map((r) => ({
        id: r.id, title: r.title, url: r.url, categoryId: r.categoryId, whyItMatters: r.whyItMatters,
        sourceName: r.sourceName, mergedCount: r.mergedFrom.length,
      })),
    };
    emitEvent('news.report.published', {
      reportId: report.id, runId: run.id, artifactId: report.artifactId, version: report.artifactVersion ?? report.version,
      keptCount: curatedRecs.length, unreadCount: curatedRecs.length, publishedAt: nowIso,
    });
    emitEvent('news.item.curated', {
      reportId: report.id, runId: run.id, itemIds: curatedRecs.map((r) => r.id),
      categoryIds: [...new Set(curatedRecs.map((r) => r.categoryId).filter((c): c is string => Boolean(c)))],
    });
    emitEvent('news.run.completed', {
      runId: run.id, reportId: report.id, sourcesChecked: run.sourcesChecked,
      keptCount: curatedRecs.length, filteredCount: filteredRecs.length, completedAt: nowIso,
    });
    return { ok: true, status: 'published', runId: run.id, report, keptCount: curatedRecs.length, filteredCount: filteredRecs.length, artifact };
  }

  async function publishReport(principal: string, input: PublishReportInput): Promise<PublishReportResult> {
    return serialized(principal, async () => {
      const run = db.getRun(principal, input.runId);
      if (!run) return { ok: false, error: `Unknown run_id "${input.runId}". Call news_poll_candidates first.` };
      if (TERMINAL_RUN_STATUSES.has(run.status)) {
        return { ok: false, error: `Run "${run.id}" is already finalized (status=${run.status}${run.reportId ? `, reportId=${run.reportId}` : ''}).` };
      }
      const nowIso = iso();
      db.updateRun(principal, run.id, { phase: 'publishing' });
      const groups = mergeCandidateGroups(db.listClaimedCandidates(principal, run.id));
      const profile = db.getInterestProfile(principal, nowIso);
      const mutes = db.listAllMutes(principal);
      const validCats = new Set(profile.categories.filter((c) => c.enabled).map((c) => c.id));
      const byIdx = new Map((input.decisions ?? []).map((d) => [d.groupIndex, d]));
      const quiet = Boolean(input.quiet);
      const curatedRecs: NewItemRecord[] = [];
      const filteredRecs: NewItemRecord[] = [];
      const seenUrls = new Set<string>();
      for (let i = 0; i < groups.length; i++) {
        const g = groups[i]!;
        const blocked = preFilterReason(groupFilterTarget(g), mutes, profile.exclusions);
        const rec = buildFeedRecord(g, byIdx.get(i), { quiet, blocked, validCats, runId: run.id });
        if (rec.disposition === 'curated') {
          curatedRecs.push(rec);
          seenUrls.add(normalizeUrl(rec.canonicalUrl || rec.url));
        } else {
          filteredRecs.push(rec);
        }
      }
      if (!quiet && input.discoveredItems?.length) {
        const extra = collectDiscoveredRecords(input.discoveredItems, seenUrls, { mutes, exclusions: profile.exclusions, validCats, runId: run.id, nowIso });
        if ('error' in extra) {
          db.updateRun(principal, run.id, { phase: 'curating' });
          return { ok: false, error: extra.error };
        }
        curatedRecs.push(...extra.curated);
        filteredRecs.push(...extra.filtered);
      }
      if (quiet || curatedRecs.length === 0) return finalizeQuietRun(principal, run, filteredRecs, nowIso);
      return finalizePublishedReport(principal, run, input, curatedRecs, filteredRecs, nowIso);
    });
  }

  function startRun(
    principal: string,
    opts: { triggeredBy: RunTrigger; automationId?: string | null; sourceIds?: string[]; forceAllSources?: boolean; note?: string | null },
  ): Run {
    reclaimStaleRuns(principal);
    const active = db.listAllActiveSources(principal);
    const sources = selectSources(active, opts, now());
    const run = db.createRun(principal, {
      triggeredBy: opts.triggeredBy, automationId: opts.automationId ?? null, sourceIds: sources.map((s) => s.id), nowIso: iso(),
    });
    if (!deps.dispatchRun) return run;
    const task = Promise.resolve()
      .then(() => deps.dispatchRun!({
        principal, run, sessionKey: reportSessionKey(principal),
        sourceIds: opts.sourceIds, forceAllSources: opts.forceAllSources, note: opts.note,
      }))
      .then(() => {
        const current = db.getRun(principal, run.id);
        if (current?.status === 'queued') db.updateRun(principal, run.id, { status: 'running', startedAt: iso() });
      })
      .catch((err) => {
        const completedAt = iso();
        const error: SourceError = { code: 'session_dispatch_failed', message: err instanceof Error ? err.message : String(err) };
        db.updateRun(principal, run.id, { status: 'failed', phase: null, completedAt, error });
        emitEvent('news.run.failed', { runId: run.id, errorCode: error.code, completedAt });
      });
    inFlight.add(task);
    void task.finally(() => { inFlight.delete(task); });
    return run;
  }

  return {
    probeConfig,
    pollOneSource,
    pollCandidates,
    publishReport,
    startRun,
    async waitIdle() { while (inFlight.size > 0) await Promise.allSettled(inFlight); },
  };
}

export type NewsRunner = ReturnType<typeof createNewsRunner>;
