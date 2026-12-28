import { createHash, randomUUID } from 'node:crypto';
import { openSqlite, pageCursor, prepareCache, withTransaction } from '@quack/sdk';
import type {
  CursorPage, InterestProfile, InterestProfileUpdate, Item, ItemDisposition, ItemState, ItemUpdate,
  Mute, MuteCreate, MuteScope, RawCandidate, Report, Run, RunStatus, RunTrigger,
  Source, SourceCreate, SourceError, SourceKind, SourceStatus, SourceUpdate, StagedCandidate, SyncStatus,
} from './types.ts';

const SCHEMA = `
create table if not exists sources (
  id text primary key, principal text not null, kind text not null, name text not null, description text,
  status text not null, config_json text not null, poll_interval_minutes integer not null,
  created_at text not null, updated_at text not null, last_polled_at text, last_successful_poll_at text,
  sync_status text not null, last_attempt_at text, consecutive_failures integer not null default 0,
  last_error_json text, deleted_at text
);
create index if not exists idx_sources_principal on sources (principal, deleted_at, created_at desc, id desc);
create table if not exists interest_profiles (
  principal text primary key, id text not null, interests_json text not null,
  exclusions_json text not null, categories_json text not null, updated_at text not null
);
create table if not exists staged_candidates (
  id text primary key, principal text not null, source_id text not null, source_kind text not null,
  source_name text not null, source_item_id text not null, dedupe_key text not null, title text not null,
  url text not null, canonical_url text, summary text, author text, version text, published_at text,
  discovered_at text not null, consumed_run_id text, unique (principal, dedupe_key)
);
create index if not exists idx_staged_unconsumed on staged_candidates (principal, consumed_run_id, source_id);
create table if not exists runs (
  id text primary key, principal text not null, status text not null, triggered_by text not null,
  automation_id text, source_ids_json text not null, sources_checked integer not null default 0,
  discovered_count integer not null default 0, new_candidate_count integer not null default 0,
  kept_count integer not null default 0, filtered_count integer not null default 0, report_id text,
  started_at text, completed_at text, created_at text not null, error_json text, phase text,
  source_errors_json text not null default '[]'
);
create index if not exists idx_runs_principal on runs (principal, created_at desc, id desc);
create table if not exists reports (
  id text primary key, principal text not null, version integer not null, run_id text not null,
  title text not null, summary text not null, highlights_json text not null, generated_at text not null,
  published_at text not null, artifact_id text not null, artifact_version integer, kept_count integer not null,
  filtered_count integer not null, sources_checked integer not null, unread_count integer not null, item_ids_json text not null
);
create index if not exists idx_reports_principal on reports (principal, version desc, id desc);
create table if not exists items (
  id text primary key, principal text not null, disposition text not null, state text not null,
  saved integer not null default 0, category_id text, title text not null, summary text, why_it_matters text,
  skip_rationale text, url text not null, canonical_url text, source_id text not null, source_kind text not null,
  source_name text, author text, version text, merged_from_json text not null, relevance_score real,
  report_id text, run_id text not null, published_at text, discovered_at text not null,
  feedback text not null default 'none', created_at text not null, updated_at text not null, sort_ts text not null
);
create index if not exists idx_items_principal on items (principal, disposition, sort_ts desc, id desc);
create index if not exists idx_items_report on items (principal, report_id);
create index if not exists idx_items_source on items (principal, source_id, disposition);
create index if not exists idx_items_feedback on items (principal, updated_at desc) where feedback != 'none';
create table if not exists mutes (
  id text primary key, principal text not null, scope text not null, source_id text,
  value text, reason text, created_at text not null, deleted_at text
);
create index if not exists idx_mutes_principal on mutes (principal, deleted_at, created_at desc, id desc);
create table if not exists idempotency_keys (
  principal text not null, scope text not null, idem_key text not null, body_hash text not null,
  status integer not null, headers_json text not null, body_json text not null, created_at text not null,
  primary key (principal, scope, idem_key)
);
`;

const cursorCodec = pageCursor('news-v1');
export const encodeCursor = (parts: [string, string]): string => cursorCodec.encode(JSON.stringify(parts));

export function decodeCursor(raw: string | null): [string, string] | null | undefined {
  if (raw === null) return undefined;
  if (!raw) return null;
  try {
    const decoded = cursorCodec.decode(raw);
    const parsed = decoded ? (JSON.parse(decoded) as unknown) : null;
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') return [parsed[0], parsed[1]];
  } catch { /* invalid cursor */ }
  return null;
}

export const candidateDedupeKey = (sourceId: string, c: RawCandidate): string =>
  createHash('sha256').update(`${sourceId}\0${c.sourceItemId || c.canonicalUrl || c.url}`).digest('hex').slice(0, 32);

type RawRow = Record<string, unknown>;
type SourceRow = RawRow & {
  sync_status: SyncStatus; last_attempt_at: string | null; last_successful_poll_at: string | null;
  consecutive_failures: number; last_error_json: string | null; item_count?: number;
};

function mapPage<R, T>(rows: R[], limit: number, map: (r: R) => T, cursorOf: (item: T) => [string, string]): CursorPage<T> {
  const items = rows.slice(0, limit).map(map);
  const tail = items.at(-1);
  return { items, nextCursor: rows.length > limit && tail ? encodeCursor(cursorOf(tail)) : null, limit };
}

const toCamel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

function camelRow<T>(row: RawRow, opts: { json?: readonly string[]; omit?: readonly string[]; bools?: readonly string[] } = {}): T {
  const jsonSet = new Set(opts.json ?? []);
  const omitSet = new Set(['principal', 'deleted_at', 'sort_ts', ...(opts.omit ?? [])]);
  const boolSet = new Set(opts.bools ?? []);
  const out: RawRow = {};
  for (const [k, v] of Object.entries(row)) {
    if (omitSet.has(k)) continue;
    if (jsonSet.has(k)) out[toCamel(k.replace(/_json$/, ''))] = typeof v === 'string' ? JSON.parse(v) : null;
    else out[toCamel(k)] = boolSet.has(k) ? v === 1 : v;
  }
  return out as T;
}

const mapSource = (r: SourceRow): Source => ({
  ...camelRow<Omit<Source, 'sync' | 'itemCount'>>(r, {
    json: ['config_json'], omit: ['sync_status', 'last_attempt_at', 'consecutive_failures', 'last_error_json', 'item_count'],
  }),
  sync: {
    status: r.sync_status, lastAttemptAt: r.last_attempt_at, lastSuccessfulAt: r.last_successful_poll_at,
    consecutiveFailures: r.consecutive_failures, lastError: r.last_error_json ? (JSON.parse(r.last_error_json) as SourceError) : null,
  },
  itemCount: r.item_count ?? 0,
});
const mapRun = (r: RawRow) => camelRow<Run>(r, { json: ['source_ids_json', 'error_json', 'source_errors_json'] });
const mapReport = (r: RawRow) => camelRow<Report>(r, { json: ['highlights_json', 'item_ids_json'] });
const mapItem = (r: RawRow) => camelRow<Item>(r, { json: ['merged_from_json'], bools: ['saved'] });
const mapMute = (r: RawRow) => camelRow<Mute>(r);
const mapStaged = (r: RawRow) => camelRow<StagedCandidate>(r, { omit: ['consumed_run_id'] });

export type SourceFilter = { kind?: SourceKind; status?: SourceStatus; q?: string; limit: number; after?: [string, string] };
export type RunFilter = { status?: RunStatus; triggeredBy?: RunTrigger; limit: number; after?: [string, string] };
export type ReportFilter = { runId?: string; unreadOnly?: boolean; limit: number; after?: [string, string] };
export type ItemFilter = {
  disposition: ItemDisposition; state?: ItemState; saved?: boolean; categoryId?: string; sourceId?: string;
  reportId?: string; runId?: string; q?: string; limit: number; after?: [string, string];
};
export type NewItemRecord = Omit<Item, 'createdAt' | 'updatedAt'>;
export type IdempotencyRecord = { bodyHash: string; status: number; headers: Record<string, string>; body: unknown };

/** Opens and initializes the News Report SQLite database. */
export function openNewsDb(dbPath: string) {
  const db = openSqlite(dbPath, SCHEMA);
  const stmt = prepareCache(db);
  const inTx = <T>(fn: () => T) => withTransaction(db, fn, 'IMMEDIATE');
  const SOURCE_SELECT = `select s.*, (select count(*) from items i where i.principal = s.principal and i.source_id = s.id and i.disposition = 'curated') as item_count from sources s`;

  const softDelete = (table: 'sources' | 'mutes', principal: string, id: string, nowIso: string, setUpdated: boolean): 'deleted' | 'already_deleted' | 'not_found' => {
    const row = stmt(`select principal, deleted_at from ${table} where id = ?`).get(id) as { principal: string; deleted_at: string | null } | undefined;
    if (!row || row.principal !== principal) return 'not_found';
    if (row.deleted_at) return 'already_deleted';
    if (setUpdated) stmt(`update ${table} set deleted_at = ?, updated_at = ? where id = ? and principal = ?`).run(nowIso, nowIso, id, principal);
    else stmt(`update ${table} set deleted_at = ? where id = ? and principal = ?`).run(nowIso, id, principal);
    return 'deleted';
  };

  const getSource = (principal: string, id: string): Source | undefined => {
    const row = stmt(`${SOURCE_SELECT} where s.id = ? and s.principal = ? and s.deleted_at is null`).get(id, principal) as SourceRow | undefined;
    return row ? mapSource(row) : undefined;
  };
  const getRun = (principal: string, id: string): Run | undefined => {
    const row = stmt('select * from runs where id = ? and principal = ?').get(id, principal) as RawRow | undefined;
    return row ? mapRun(row) : undefined;
  };
  const getReport = (principal: string, id: string): Report | undefined => {
    const row = stmt('select * from reports where id = ? and principal = ?').get(id, principal) as RawRow | undefined;
    return row ? mapReport(row) : undefined;
  };
  const getItem = (principal: string, id: string): Item | undefined => {
    const row = stmt('select * from items where id = ? and principal = ?').get(id, principal) as RawRow | undefined;
    return row ? mapItem(row) : undefined;
  };
  const getMute = (principal: string, id: string): Mute | undefined => {
    const row = stmt('select * from mutes where id = ? and principal = ? and deleted_at is null').get(id, principal) as RawRow | undefined;
    return row ? mapMute(row) : undefined;
  };

  function getInterestProfile(principal: string, nowIso: string): InterestProfile {
    const row = stmt('select * from interest_profiles where principal = ?').get(principal) as
      { id: string; interests_json: string; exclusions_json: string; categories_json: string; updated_at: string } | undefined;
    if (row) {
      return {
        id: row.id, interests: JSON.parse(row.interests_json) as string[], exclusions: JSON.parse(row.exclusions_json) as string[],
        categories: JSON.parse(row.categories_json) as InterestProfile['categories'], updatedAt: row.updated_at,
      };
    }
    const id = `prof_${createHash('sha256').update(principal).digest('hex').slice(0, 12)}`;
    stmt(`insert into interest_profiles (principal, id, interests_json, exclusions_json, categories_json, updated_at) values (?, ?, '[]', '[]', '[]', ?)`).run(principal, id, nowIso);
    return { id, interests: [], exclusions: [], categories: [], updatedAt: nowIso };
  }

  return {
    getSource,
    createSource(principal: string, input: SourceCreate, nowIso: string): Source {
      const id = `src_${randomUUID().slice(0, 12)}`;
      stmt(`insert into sources (id, principal, kind, name, description, status, config_json, poll_interval_minutes, created_at, updated_at, sync_status)
        values (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 'never_polled')`)
        .run(id, principal, input.kind, input.name, input.description ?? null, JSON.stringify(input.config), input.pollIntervalMinutes ?? 60, nowIso, nowIso);
      return getSource(principal, id)!;
    },
    listSources(principal: string, f: SourceFilter): CursorPage<Source> {
      const where = ['s.principal = ?', 's.deleted_at is null'];
      const args: Array<string | number> = [principal];
      if (f.kind) { where.push('s.kind = ?'); args.push(f.kind); }
      if (f.status) { where.push('s.status = ?'); args.push(f.status); }
      if (f.q) { const pat = `%${f.q.toLowerCase()}%`; where.push(`(lower(s.name) like ? or lower(coalesce(s.description, '')) like ?)`); args.push(pat, pat); }
      if (f.after) { where.push('(s.created_at < ? or (s.created_at = ? and s.id < ?))'); args.push(f.after[0], f.after[0], f.after[1]); }
      const rows = stmt(`${SOURCE_SELECT} where ${where.join(' and ')} order by s.created_at desc, s.id desc limit ?`).all(...args, f.limit + 1) as SourceRow[];
      return mapPage(rows, f.limit, mapSource, (t) => [t.createdAt, t.id]);
    },
    listAllActiveSources: (principal: string): Source[] =>
      (stmt(`${SOURCE_SELECT} where s.principal = ? and s.deleted_at is null and s.status = 'active' order by s.created_at asc`).all(principal) as SourceRow[]).map(mapSource),
    updateSource(principal: string, id: string, patch: SourceUpdate, nowIso: string): Source | undefined {
      const cur = getSource(principal, id);
      if (!cur) return undefined;
      stmt('update sources set name = ?, description = ?, config_json = ?, poll_interval_minutes = ?, updated_at = ? where id = ? and principal = ?').run(
        patch.name ?? cur.name, patch.description !== undefined ? patch.description : cur.description,
        JSON.stringify(patch.config ?? cur.config), patch.pollIntervalMinutes ?? cur.pollIntervalMinutes, nowIso, id, principal,
      );
      return getSource(principal, id);
    },
    setSourceStatus: (principal: string, id: string, status: SourceStatus, nowIso: string): Source | undefined =>
      stmt('update sources set status = ?, updated_at = ? where id = ? and principal = ? and deleted_at is null').run(status, nowIso, id, principal).changes > 0 ? getSource(principal, id) : undefined,
    deleteSource: (principal: string, id: string, nowIso: string) => softDelete('sources', principal, id, nowIso, true),
    recordSourcePoll(principal: string, id: string, ok: boolean, nowIso: string, error: SourceError | null, updatePollTime = true): void {
      const cur = stmt('select consecutive_failures from sources where id = ? and principal = ?').get(id, principal) as { consecutive_failures: number } | undefined;
      if (!cur) return;
      const failures = ok ? 0 : cur.consecutive_failures + 1;
      const syncStatus: SyncStatus = ok ? 'ok' : failures >= 2 ? 'error' : 'degraded';
      stmt(`update sources set last_polled_at = case when ? then ? else last_polled_at end,
        last_successful_poll_at = case when ? then ? else last_successful_poll_at end,
        sync_status = ?, last_attempt_at = ?, consecutive_failures = ?, last_error_json = ?, updated_at = ?
        where id = ? and principal = ?`).run(
        updatePollTime ? 1 : 0, nowIso, ok && updatePollTime ? 1 : 0, nowIso,
        syncStatus, nowIso, failures, error ? JSON.stringify(error) : null, nowIso, id, principal,
      );
    },
    getInterestProfile,
    replaceInterestProfile(principal: string, update: InterestProfileUpdate, nowIso: string): InterestProfile {
      const cur = getInterestProfile(principal, nowIso);
      const [interests, exclusions, categories] = [update.interests ?? [], update.exclusions ?? [], update.categories ?? []];
      stmt('update interest_profiles set interests_json = ?, exclusions_json = ?, categories_json = ?, updated_at = ? where principal = ?')
        .run(JSON.stringify(interests), JSON.stringify(exclusions), JSON.stringify(categories), nowIso, principal);
      return { id: cur.id, interests, exclusions, categories, updatedAt: nowIso };
    },
    stageCandidates(principal: string, source: Source, candidates: RawCandidate[], nowIso: string): { newCount: number; duplicateCount: number } {
      if (!candidates.length) return { newCount: 0, duplicateCount: 0 };
      const ins = stmt(`insert or ignore into staged_candidates
        (id, principal, source_id, source_kind, source_name, source_item_id, dedupe_key, title, url, canonical_url, summary, author, version, published_at, discovered_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      return inTx(() => {
        let newCount = 0;
        let duplicateCount = 0;
        for (const c of candidates) {
          const res = ins.run(`cand_${randomUUID().slice(0, 12)}`, principal, source.id, source.kind, source.name, c.sourceItemId,
            candidateDedupeKey(source.id, c), c.title, c.url, c.canonicalUrl ?? null, c.summary ?? null, c.author ?? null, c.version ?? null, c.publishedAt ?? null, nowIso);
          if (res.changes > 0) newCount++;
          else duplicateCount++;
        }
        return { newCount, duplicateCount };
      });
    },
    claimUnconsumedCandidates(principal: string, runId: string, sourceIds?: string[]): StagedCandidate[] {
      const where = ['principal = ?', 'consumed_run_id is null'];
      const args: string[] = [principal];
      if (sourceIds?.length) { where.push(`source_id in (${sourceIds.map(() => '?').join(',')})`); args.push(...sourceIds); }
      return inTx(() => {
        const rows = db.prepare(`select * from staged_candidates where ${where.join(' and ')} order by coalesce(published_at, discovered_at) desc, id asc`).all(...args) as RawRow[];
        const upd = stmt('update staged_candidates set consumed_run_id = ? where id = ? and principal = ? and consumed_run_id is null');
        return rows.filter((r) => upd.run(runId, r.id as string, principal).changes > 0).map(mapStaged);
      });
    },
    listClaimedCandidates: (principal: string, runId: string): StagedCandidate[] =>
      (stmt('select * from staged_candidates where principal = ? and consumed_run_id = ? order by coalesce(published_at, discovered_at) desc, id asc').all(principal, runId) as RawRow[]).map(mapStaged),
    releaseStaleRuns(principal: string, staleBeforeIso: string, nowIso: string, error: SourceError, excludeRunId?: string): string[] {
      return inTx(() => {
        const sql = excludeRunId
          ? `select id from runs where principal = ? and status in ('queued', 'running') and coalesce(started_at, created_at) <= ? and id != ?`
          : `select id from runs where principal = ? and status in ('queued', 'running') and coalesce(started_at, created_at) <= ?`;
        const rows = (excludeRunId ? stmt(sql).all(principal, staleBeforeIso, excludeRunId) : stmt(sql).all(principal, staleBeforeIso)) as Array<{ id: string }>;
        if (!rows.length) return [];
        const rel = stmt('update staged_candidates set consumed_run_id = null where principal = ? and consumed_run_id = ?');
        const fail = stmt(`update runs set status = 'failed', phase = null, completed_at = ?, error_json = ? where id = ? and principal = ?`);
        const errJson = JSON.stringify(error);
        for (const r of rows) {
          rel.run(principal, r.id);
          fail.run(nowIso, errJson, r.id, principal);
        }
        return rows.map((r) => r.id);
      });
    },
    createRun(principal: string, opts: { triggeredBy: RunTrigger; automationId?: string | null; sourceIds: string[]; nowIso: string }): Run {
      const id = `run_${randomUUID().slice(0, 12)}`;
      stmt(`insert into runs (id, principal, status, triggered_by, automation_id, source_ids_json, created_at, phase, source_errors_json) values (?, ?, 'queued', ?, ?, ?, ?, 'polling', '[]')`)
        .run(id, principal, opts.triggeredBy, opts.automationId ?? null, JSON.stringify(opts.sourceIds), opts.nowIso);
      return getRun(principal, id)!;
    },
    getRun,
    updateRun(principal: string, id: string, patch: Partial<Run>): Run | undefined {
      const cur = getRun(principal, id);
      if (!cur) return undefined;
      const n: Run = { ...cur, ...patch };
      stmt(`update runs set status = ?, sources_checked = ?, discovered_count = ?, new_candidate_count = ?, kept_count = ?,
        filtered_count = ?, report_id = ?, started_at = ?, completed_at = ?, error_json = ?, phase = ?, source_errors_json = ?
        where id = ? and principal = ?`).run(
        n.status, n.sourcesChecked, n.discoveredCount, n.newCandidateCount, n.keptCount, n.filteredCount,
        n.reportId, n.startedAt, n.completedAt, n.error ? JSON.stringify(n.error) : null, n.phase, JSON.stringify(n.sourceErrors), id, principal,
      );
      return getRun(principal, id);
    },
    listRuns(principal: string, f: RunFilter): CursorPage<Run> {
      const where = ['principal = ?'];
      const args: Array<string | number> = [principal];
      if (f.status) { where.push('status = ?'); args.push(f.status); }
      if (f.triggeredBy) { where.push('triggered_by = ?'); args.push(f.triggeredBy); }
      if (f.after) { where.push('(created_at < ? or (created_at = ? and id < ?))'); args.push(f.after[0], f.after[0], f.after[1]); }
      const rows = stmt(`select * from runs where ${where.join(' and ')} order by created_at desc, id desc limit ?`).all(...args, f.limit + 1) as RawRow[];
      return mapPage(rows, f.limit, mapRun, (t) => [t.createdAt, t.id]);
    },
    createReport(principal: string, input: Omit<Report, 'id' | 'version'>): Report {
      const id = `rep_${randomUUID().slice(0, 12)}`;
      const version = (stmt('select coalesce(max(version), 0) as v from reports where principal = ?').get(principal) as { v: number }).v + 1;
      stmt(`insert into reports (id, principal, version, run_id, title, summary, highlights_json, generated_at, published_at, artifact_id, artifact_version, kept_count, filtered_count, sources_checked, unread_count, item_ids_json)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, principal, version, input.runId, input.title, input.summary, JSON.stringify(input.highlights),
        input.generatedAt, input.publishedAt, input.artifactId, input.artifactVersion, input.keptCount, input.filteredCount,
        input.sourcesChecked, input.unreadCount, JSON.stringify(input.itemIds),
      );
      return getReport(principal, id)!;
    },
    getReport,
    listReports(principal: string, f: ReportFilter): CursorPage<Report> {
      const where = ['r.principal = ?'];
      const args: Array<string | number> = [principal];
      if (f.runId) { where.push('r.run_id = ?'); args.push(f.runId); }
      if (f.unreadOnly) where.push(`exists (select 1 from items i where i.principal = r.principal and i.report_id = r.id and i.disposition = 'curated' and i.state = 'unread')`);
      if (f.after) { const v = Number(f.after[0]); where.push('(r.version < ? or (r.version = ? and r.id < ?))'); args.push(v, v, f.after[1]); }
      const rows = stmt(`select r.* from reports r where ${where.join(' and ')} order by r.version desc, r.id desc limit ?`).all(...args, f.limit + 1) as RawRow[];
      return mapPage(rows, f.limit, mapReport, (t) => [String(t.version), t.id]);
    },
    insertItems(principal: string, records: NewItemRecord[], nowIso: string): void {
      if (!records.length) return;
      const ins = stmt(`insert into items
        (id, principal, disposition, state, saved, category_id, title, summary, why_it_matters, skip_rationale, url, canonical_url, source_id, source_kind, source_name, author, version, merged_from_json, relevance_score, report_id, run_id, published_at, discovered_at, feedback, created_at, updated_at, sort_ts)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      inTx(() => {
        for (const r of records) {
          ins.run(r.id, principal, r.disposition, r.state, r.saved ? 1 : 0, r.categoryId, r.title, r.summary,
            r.whyItMatters, r.skipRationale, r.url, r.canonicalUrl, r.sourceId, r.sourceKind, r.sourceName,
            r.author, r.version, JSON.stringify(r.mergedFrom), r.relevanceScore, r.reportId, r.runId,
            r.publishedAt, r.discoveredAt, r.feedback, nowIso, nowIso, r.publishedAt ?? r.discoveredAt);
        }
      });
    },
    getItem,
    listItems(principal: string, f: ItemFilter): CursorPage<Item> {
      const where = ['principal = ?', 'disposition = ?'];
      const args: Array<string | number> = [principal, f.disposition];
      const eq = (col: string, val: string | number | undefined) => { if (val !== undefined) { where.push(`${col} = ?`); args.push(val); } };
      eq('state', f.state);
      eq('saved', f.saved === undefined ? undefined : f.saved ? 1 : 0);
      eq('category_id', f.categoryId);
      eq('source_id', f.sourceId);
      eq('report_id', f.reportId);
      eq('run_id', f.runId);
      if (f.q) {
        const pat = `%${f.q.toLowerCase()}%`;
        where.push(`(lower(title) like ? or lower(coalesce(summary, '')) like ? or lower(coalesce(why_it_matters, '')) like ? or lower(coalesce(skip_rationale, '')) like ?)`);
        args.push(pat, pat, pat, pat);
      }
      if (f.after) { where.push('(sort_ts < ? or (sort_ts = ? and id < ?))'); args.push(f.after[0], f.after[0], f.after[1]); }
      const rows = stmt(`select * from items where ${where.join(' and ')} order by sort_ts desc, id desc limit ?`).all(...args, f.limit + 1) as RawRow[];
      return mapPage(rows, f.limit, mapItem, (t) => [t.publishedAt ?? t.discoveredAt, t.id]);
    },
    updateItem(principal: string, id: string, patch: ItemUpdate, nowIso: string): Item | undefined {
      const cur = getItem(principal, id);
      if (!cur) return undefined;
      stmt('update items set state = ?, saved = ?, feedback = ?, updated_at = ? where id = ? and principal = ?')
        .run(patch.state ?? cur.state, (patch.saved ?? cur.saved) ? 1 : 0, patch.feedback ?? cur.feedback, nowIso, id, principal);
      return getItem(principal, id);
    },
    restoreItem(principal: string, id: string, nowIso: string): { status: 'ok'; item: Item } | { status: 'not_found' } | { status: 'conflict' } {
      const cur = getItem(principal, id);
      if (!cur) return { status: 'not_found' };
      if (cur.disposition !== 'filtered') return { status: 'conflict' };
      stmt(`update items set disposition = 'curated', state = 'unread', why_it_matters = ?, skip_rationale = null, updated_at = ? where id = ? and principal = ?`)
        .run(cur.whyItMatters || 'Restored manually from filtered items.', nowIso, id, principal);
      return { status: 'ok', item: getItem(principal, id)! };
    },
    listRecentFeedback: (principal: string, limit = 20): Item[] =>
      (stmt(`select * from items where principal = ? and feedback != 'none' order by updated_at desc limit ?`).all(principal, limit) as RawRow[]).map(mapItem),
    createMute(principal: string, input: MuteCreate, nowIso: string): Mute {
      const id = `mute_${randomUUID().slice(0, 12)}`;
      stmt('insert into mutes (id, principal, scope, source_id, value, reason, created_at) values (?, ?, ?, ?, ?, ?, ?)')
        .run(id, principal, input.scope, input.sourceId ?? null, input.value ?? null, input.reason ?? null, nowIso);
      return getMute(principal, id)!;
    },
    getMute,
    listMutes(principal: string, f: { scope?: MuteScope; limit: number; after?: [string, string] }): CursorPage<Mute> {
      const where = ['principal = ?', 'deleted_at is null'];
      const args: Array<string | number> = [principal];
      if (f.scope) { where.push('scope = ?'); args.push(f.scope); }
      if (f.after) { where.push('(created_at < ? or (created_at = ? and id < ?))'); args.push(f.after[0], f.after[0], f.after[1]); }
      const rows = stmt(`select * from mutes where ${where.join(' and ')} order by created_at desc, id desc limit ?`).all(...args, f.limit + 1) as RawRow[];
      return mapPage(rows, f.limit, mapMute, (t) => [t.createdAt, t.id]);
    },
    listAllMutes: (principal: string): Mute[] =>
      (stmt('select * from mutes where principal = ? and deleted_at is null order by created_at desc').all(principal) as RawRow[]).map(mapMute),
    deleteMute: (principal: string, id: string, nowIso: string) => softDelete('mutes', principal, id, nowIso, false),
    getIdempotency(principal: string, scope: string, key: string): IdempotencyRecord | undefined {
      const row = stmt('select body_hash, status, headers_json, body_json from idempotency_keys where principal = ? and scope = ? and idem_key = ?')
        .get(principal, scope, key) as { body_hash: string; status: number; headers_json: string; body_json: string } | undefined;
      return row ? { bodyHash: row.body_hash, status: row.status, headers: JSON.parse(row.headers_json) as Record<string, string>, body: JSON.parse(row.body_json) } : undefined;
    },
    setIdempotency: (principal: string, scope: string, key: string, rec: IdempotencyRecord, nowIso: string) =>
      void stmt('insert or replace into idempotency_keys (principal, scope, idem_key, body_hash, status, headers_json, body_json, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(principal, scope, key, rec.bodyHash, rec.status, JSON.stringify(rec.headers), JSON.stringify(rec.body), nowIso),
    summaryCounts(principal: string) {
      const itemStats = stmt(`select sum(case when disposition = 'curated' and state = 'unread' then 1 else 0 end) as unread,
        sum(case when saved = 1 then 1 else 0 end) as saved, sum(case when disposition = 'filtered' then 1 else 0 end) as filtered
        from items where principal = ?`).get(principal) as { unread: number | null; saved: number | null; filtered: number | null };
      const srcStats = stmt(`select sum(case when status = 'active' then 1 else 0 end) as active,
        sum(case when status = 'paused' then 1 else 0 end) as paused,
        sum(case when status = 'active' and sync_status in ('error', 'degraded') then 1 else 0 end) as errored
        from sources where principal = ? and deleted_at is null`).get(principal) as { active: number | null; paused: number | null; errored: number | null };
      const lastRun = stmt('select id, status from runs where principal = ? order by created_at desc, id desc limit 1').get(principal) as { id: string; status: string } | undefined;
      const lastReport = stmt('select id, generated_at from reports where principal = ? order by version desc, id desc limit 1').get(principal) as { id: string; generated_at: string } | undefined;
      return {
        unreadCount: itemStats.unread ?? 0, savedCount: itemStats.saved ?? 0, filteredCount: itemStats.filtered ?? 0,
        activeSourceCount: srcStats.active ?? 0, pausedSourceCount: srcStats.paused ?? 0, sourceErrorCount: srcStats.errored ?? 0,
        lastRunId: lastRun?.id ?? null, lastRunStatus: lastRun?.status ?? null,
        lastReportId: lastReport?.id ?? null, lastReportGeneratedAt: lastReport?.generated_at ?? null,
      };
    },
    close: () => db.close(),
  };
}

export type NewsDb = ReturnType<typeof openNewsDb>;
