import { randomUUID } from 'node:crypto';
import type { DomainEvent } from '@quack/sdk';
import { AdapterError, fetchSourceCandidates, type AdapterOptions } from './adapters.ts';
import { mergeCandidateGroups, type CandidateGroup, type CuratedDecision, type CuratorFn } from './curator.ts';
import type { NewsDb, NewItemRecord } from './db.ts';
import type {
  NewsReportArtifact,
  Run,
  RunSourceError,
  RunStatus,
  RunTrigger,
  Source,
  SourceConfig,
  SourceError,
  SourceKind,
  SourcePollResult,
  SourceTestResult,
} from './types.ts';

export type PublishArtifactFn = (
  principal: string,
  artifact: NewsReportArtifact,
) => Promise<{ artifactId: string; artifactVersion: number | null }>;

export type NewsRunnerDeps = {
  db: NewsDb;
  adapterOpts: AdapterOptions;
  curate: CuratorFn;
  publishArtifact?: PublishArtifactFn;
  emit?: (event: DomainEvent) => void;
  now: () => number;
};

function toSourceError(err: unknown): SourceError {
  if (err instanceof AdapterError) return { code: err.code, message: err.message };
  return { code: 'source_error', message: err instanceof Error ? err.message : String(err) };
}

function isSourceDue(s: Source, nowMs: number): boolean {
  if (!s.lastPolledAt) return true;
  const lastMs = Date.parse(s.lastPolledAt);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= s.pollIntervalMinutes * 60_000;
}

function buildItemRecord(
  group: CandidateGroup,
  decision: CuratedDecision,
  runId: string,
  reportId: string | null,
): NewItemRecord {
  const isCurated = decision.disposition === 'curated';
  const p = group.primary;
  return {
    id: `itm_${randomUUID().slice(0, 12)}`,
    disposition: decision.disposition,
    state: 'unread',
    saved: false,
    categoryId: decision.categoryId,
    title: decision.title || p.title,
    summary: p.summary ?? null,
    whyItMatters: isCurated ? (decision.whyItMatters || `Surfaced from ${p.sourceName}.`) : null,
    skipRationale: isCurated ? null : (decision.skipRationale || 'Filtered by curator.'),
    url: p.url,
    canonicalUrl: p.canonicalUrl ?? null,
    sourceId: p.sourceId,
    sourceKind: p.sourceKind,
    sourceName: p.sourceName,
    author: p.author ?? null,
    version: p.version ?? null,
    mergedFrom: group.mergedFrom,
    relevanceScore: decision.relevanceScore,
    reportId: isCurated ? reportId : null,
    runId,
    publishedAt: p.publishedAt ?? null,
    discoveredAt: p.discoveredAt,
    feedback: 'none',
  };
}

/** Coordinates source probing, manual polling, and background async curation runs. */
export function createNewsRunner(deps: NewsRunnerDeps) {
  const { db, adapterOpts, curate, emit, now } = deps;
  const inFlight = new Set<Promise<void>>();
  const principalChains = new Map<string, Promise<void>>();
  const iso = () => new Date(now()).toISOString();

  function emitEvent(type: string, data: Record<string, unknown>) {
    emit?.({ id: `news:${randomUUID().slice(0, 12)}`, type, at: now(), data });
  }

  async function probeConfig(
    sourceId: string | null,
    principal: string | null,
    kind: SourceKind,
    config: SourceConfig,
  ): Promise<SourceTestResult> {
    const startMs = now();
    const checkedAt = iso();
    try {
      const candidates = await fetchSourceCandidates(kind, config, adapterOpts);
      const latencyMs = Math.max(0, now() - startMs);
      const latest = candidates.map((c) => c.publishedAt).filter((d): d is string => Boolean(d)).sort().at(-1) ?? null;
      if (sourceId && principal) db.recordSourcePoll(principal, sourceId, true, checkedAt, null, false);
      return {
        sourceId,
        valid: true,
        checkedAt,
        latencyMs,
        itemCount: candidates.length,
        latestItemAt: latest,
        message: candidates.length ? `Reachable — ${candidates.length} sample item${candidates.length === 1 ? '' : 's'} found.` : 'Reachable — no items currently listed.',
        error: null,
      };
    } catch (err) {
      const error = toSourceError(err);
      if (sourceId && principal) db.recordSourcePoll(principal, sourceId, false, checkedAt, error, false);
      return {
        sourceId,
        valid: false,
        checkedAt,
        latencyMs: Math.max(0, now() - startMs),
        itemCount: null,
        latestItemAt: null,
        message: error.message,
        error,
      };
    }
  }

  async function pollOneSource(principal: string, source: Source, runId?: string): Promise<SourcePollResult> {
    const polledAt = iso();
    try {
      const candidates = await fetchSourceCandidates(source.kind, source.config, adapterOpts);
      const staged = db.stageCandidates(principal, source, candidates, polledAt);
      db.recordSourcePoll(principal, source.id, true, polledAt, null, true);
      return {
        sourceId: source.id,
        polledAt,
        discoveredCount: candidates.length,
        newCandidateCount: staged.newCount,
        duplicateCount: staged.duplicateCount,
        error: null,
      };
    } catch (err) {
      const error = toSourceError(err);
      db.recordSourcePoll(principal, source.id, false, polledAt, error, true);
      emitEvent('news.source.error', {
        sourceId: source.id,
        sourceName: source.name,
        errorCode: error.code,
        runId: runId ?? null,
        occurredAt: polledAt,
      });
      return { sourceId: source.id, polledAt, discoveredCount: 0, newCandidateCount: 0, duplicateCount: 0, error };
    }
  }

  function selectSourcesForRun(principal: string, sourceIds: string[] | undefined, forceAll: boolean): Source[] {
    const active = db.listAllActiveSources(principal);
    if (sourceIds?.length) {
      const wanted = new Set(sourceIds);
      return active.filter((s) => wanted.has(s.id));
    }
    const nowMs = now();
    return forceAll ? active : active.filter((s) => isSourceDue(s, nowMs));
  }

  async function publishCurated(
    principal: string,
    runId: string,
    sourcesCount: number,
    curation: Awaited<ReturnType<CuratorFn>>,
    curatedRecs: NewItemRecord[],
    filteredRecs: NewItemRecord[],
    nowIso: string,
  ): Promise<string | null> {
    if (curatedRecs.length === 0) {
      db.insertItems(principal, filteredRecs, nowIso);
      return null;
    }
    const created = db.createReport(principal, {
      runId,
      title: curation.title || 'News Report',
      summary: curation.summary,
      highlights: curation.highlights,
      generatedAt: nowIso,
      publishedAt: nowIso,
      artifactId: 'news:reports/news.report',
      artifactVersion: null,
      keptCount: curatedRecs.length,
      filteredCount: filteredRecs.length,
      sourcesChecked: sourcesCount,
      unreadCount: curatedRecs.length,
      itemIds: curatedRecs.map((r) => r.id),
    });
    const artifactPayload: NewsReportArtifact = {
      reportId: created.id,
      version: created.version,
      runId,
      title: created.title,
      summary: created.summary,
      highlights: created.highlights,
      generatedAt: nowIso,
      keptCount: curatedRecs.length,
      filteredCount: filteredRecs.length,
      sourcesChecked: sourcesCount,
      items: curatedRecs.map((r) => ({
        id: r.id,
        title: r.title,
        url: r.url,
        categoryId: r.categoryId,
        whyItMatters: r.whyItMatters,
        sourceName: r.sourceName,
        mergedCount: r.mergedFrom.length,
      })),
    };
    const sealed = deps.publishArtifact ? await deps.publishArtifact(principal, artifactPayload).catch(() => undefined) : undefined;
    const report = sealed ? (db.setReportArtifact(principal, created.id, sealed.artifactId, sealed.artifactVersion) ?? created) : created;
    for (const r of [...curatedRecs, ...filteredRecs]) r.reportId = report.id;
    db.insertItems(principal, [...curatedRecs, ...filteredRecs], nowIso);
    emitEvent('news.report.published', {
      reportId: report.id,
      runId,
      artifactId: report.artifactId,
      version: report.artifactVersion ?? report.version,
      keptCount: curatedRecs.length,
      unreadCount: curatedRecs.length,
      publishedAt: nowIso,
    });
    emitEvent('news.item.curated', {
      reportId: report.id,
      runId,
      itemIds: curatedRecs.map((r) => r.id),
      categoryIds: [...new Set(curatedRecs.map((r) => r.categoryId).filter((c): c is string => Boolean(c)))],
    });
    return report.id;
  }

  async function pollSourcesForRun(principal: string, runId: string, sources: Source[]) {
    let discovered = 0;
    let newCandidates = 0;
    const sourceErrors: RunSourceError[] = [];
    for (const s of sources) {
      const res = await pollOneSource(principal, s, runId);
      discovered += res.discoveredCount;
      newCandidates += res.newCandidateCount;
      if (res.error) sourceErrors.push({ sourceId: s.id, sourceName: s.name, error: res.error });
    }
    db.updateRun(principal, runId, {
      sourcesChecked: sources.length,
      discoveredCount: discovered,
      newCandidateCount: newCandidates,
      sourceErrors,
      phase: 'curating',
    });
    return sourceErrors;
  }

  async function executeRun(principal: string, runId: string, sources: Source[], scopedIds?: string[]): Promise<void> {
    db.updateRun(principal, runId, { status: 'running', phase: 'polling', startedAt: iso() });
    const sourceErrors = await pollSourcesForRun(principal, runId, sources);
    const staged = db.claimUnconsumedCandidates(principal, runId, scopedIds);

    if (sources.length > 0 && sourceErrors.length === sources.length && staged.length === 0) {
      const completedAt = iso();
      const err: SourceError = { code: 'all_sources_failed', message: `All ${sources.length} sources failed during polling.` };
      db.updateRun(principal, runId, { status: 'failed', phase: null, completedAt, error: err });
      emitEvent('news.run.failed', { runId, errorCode: err.code, completedAt });
      return;
    }

    const groups = mergeCandidateGroups(staged);
    if (groups.length === 0) {
      const completedAt = iso();
      const status: RunStatus = sourceErrors.length ? 'partially_completed' : 'completed';
      db.updateRun(principal, runId, { status, phase: null, completedAt, reportId: null, keptCount: 0, filteredCount: 0 });
      emitEvent('news.run.completed', { runId, reportId: null, sourcesChecked: sources.length, keptCount: 0, filteredCount: 0, completedAt });
      return;
    }

    try {
      const curation = await curate({
        groups,
        profile: db.getInterestProfile(principal, iso()),
        mutes: db.listAllMutes(principal),
        recentFeedback: db.listRecentFeedback(principal, 20),
      });
      db.updateRun(principal, runId, { phase: 'publishing' });

      const byIdx = new Map(curation.decisions.map((d) => [d.groupIndex, d]));
      const recs = groups.map((g, i) => buildItemRecord(
        g,
        byIdx.get(i) ?? { groupIndex: i, disposition: 'curated', categoryId: null, whyItMatters: null, skipRationale: null, relevanceScore: 0.5 },
        runId,
        null,
      ));
      const curatedRecs = recs.filter((r) => r.disposition === 'curated');
      const filteredRecs = recs.filter((r) => r.disposition === 'filtered');
      const reportId = await publishCurated(principal, runId, sources.length, curation, curatedRecs, filteredRecs, iso());

      const completedAt = iso();
      const status: RunStatus = sourceErrors.length ? 'partially_completed' : 'completed';
      db.updateRun(principal, runId, { status, phase: null, keptCount: curatedRecs.length, filteredCount: filteredRecs.length, reportId, completedAt });
      emitEvent('news.run.completed', { runId, reportId, sourcesChecked: sources.length, keptCount: curatedRecs.length, filteredCount: filteredRecs.length, completedAt });
    } catch (err) {
      db.releaseClaimedCandidates(principal, staged.map((s) => s.id), runId);
      throw err;
    }
  }

  function startRun(
    principal: string,
    opts: { triggeredBy: RunTrigger; automationId?: string | null; sourceIds?: string[]; forceAllSources?: boolean },
  ): Run {
    const sources = selectSourcesForRun(principal, opts.sourceIds, Boolean(opts.forceAllSources));
    const run = db.createRun(principal, {
      triggeredBy: opts.triggeredBy,
      automationId: opts.automationId ?? null,
      sourceIds: sources.map((s) => s.id),
      nowIso: iso(),
    });
    const prev = principalChains.get(principal) ?? Promise.resolve();
    const task = prev.then(() => executeRun(principal, run.id, sources, opts.sourceIds)).catch((err) => {
      const completedAt = iso();
      const error = toSourceError(err);
      db.updateRun(principal, run.id, { status: 'failed', phase: null, completedAt, error });
      emitEvent('news.run.failed', { runId: run.id, errorCode: error.code, completedAt });
    });
    principalChains.set(principal, task);
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
      if (principalChains.get(principal) === task) principalChains.delete(principal);
    });
    return run;
  }

  async function waitIdle(): Promise<void> {
    while (inFlight.size > 0) await Promise.allSettled(inFlight);
  }

  return { probeConfig, pollOneSource, startRun, waitIdle };
}

export type NewsRunner = ReturnType<typeof createNewsRunner>;
