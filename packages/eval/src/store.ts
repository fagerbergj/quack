import { randomUUID } from 'node:crypto';
import { openSqlite, prepareCache } from '@quack/sdk';
import { blobRefsInBody } from './blobs.ts';
import { modelKey } from './rates.ts';
import { hashCase, initEvalDb, num, optStr, str, toCase, toRun, toSuite, toTrial, type DbRow, type NewCaseInput, type NewRunInput } from './store-schema.ts';
import type {
  AbPositionOutcome,
  AbPreference,
  AbSource,
  AbWinner,
  AgentCaseBody,
  AgentLabels,
  ArtifactKind,
  ComparisonReport,
  Dataset,
  DatasetVersion,
  EvalCase,
  EvalMatrix,
  EvalRun,
  EvalTrack,
  EvalTrial,
  IdempotencyRecord,
  JudgeCaseBody,
  JudgeKind,
  JudgeLabels,
  Modality,
  ModelRate,
  PageCursor,
  RunProgress,
  RunStatus,
  RunSummary,
  Suite,
  TasteProfileScope,
  TasteScopeType,
  TasteTrait,
  TrialMetrics,
  TrialStatus,
  VerdictPositionOutcome,
} from './types.ts';

export { hashCase, type NewCaseInput, type NewRunInput };
export type BlindPairRecord = {
  token: string;
  datasetId: string;
  caseId: string;
  leftRunId: string;
  rightRunId: string;
  positionARunId: string;
  positionBRunId: string;
  positionATrialId?: string;
  positionBTrialId?: string;
  suiteId?: string;
  sessionKey?: string;
  modality?: Modality;
  artifactKind?: ArtifactKind;
  expiresAt?: string;
  createdAt: string;
  votedAt?: string;
};

export type StoredTasteProfileRow = {
  id: string;
  scope: TasteProfileScope;
  version: number;
  basedOnVoteCount: number;
  lastSynthesizedAt: string | null;
  guidance: string;
  traits: TasteTrait[];
  createdAt: string;
  updatedAt: string;
};

export type EvalStore = ReturnType<typeof openEvalStore>;

const TERMINAL_STATUSES = new Set<RunStatus>(['completed', 'failed', 'cancelled']);
const EMPTY_METRICS: TrialMetrics = {
  wallMs: 0, queueWaitMs: 0, activeMs: 0, judgeMs: 0, turns: 0, revisions: 0,
  requestsByModel: {}, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }, estimatedCostUsd: 0,
};

function deriveMatrixStatus(runs: EvalRun[]): RunStatus {
  if (runs.some((r) => r.status === 'running')) return 'running';
  if (runs.some((r) => r.status === 'queued')) return runs.some((r) => r.status !== 'queued') ? 'running' : 'queued';
  if (runs.length > 0 && runs.every((r) => r.status === 'completed')) return 'completed';
  if (runs.some((r) => r.status === 'cancelled')) return 'cancelled';
  return 'failed';
}

function hydrateRateRow(r: DbRow): ModelRate {
  const parsed = JSON.parse(str(r.rates_json)) as ModelRate;
  const updatedAt = optStr(r.updated_at) ?? optStr(r.created_at) ?? parsed.updatedAt;
  const effectiveFrom = optStr(r.effective_from) ?? parsed.effectiveFrom ?? updatedAt;
  return { ...parsed, ...(effectiveFrom && { effectiveFrom }), ...(updatedAt && { updatedAt }) };
}

function pushKeyset(col: string, dir: 'ASC' | 'DESC', cursor: PageCursor | undefined, clauses: string[], params: Array<string | number>): void {
  if (!cursor) return;
  const op = dir === 'ASC' ? '>' : '<';
  clauses.push(`(${col} ${op} ? OR (${col} = ? AND id ${op} ?))`);
  params.push(cursor.k, cursor.k, cursor.id);
}

/** Durable SQLite store for datasets, versions, suites, runs, trials, rates, and comparisons. */
export function openEvalStore(dbPath: string, now: () => Date = () => new Date()) {
  const db = openSqlite(dbPath);
  initEvalDb(db);
  const stmt = prepareCache(db);
  const iso = () => now().toISOString();

  function listRates(): ModelRate[] {
    return (db.prepare('SELECT rates_json, updated_at FROM model_rates ORDER BY model_key').all() as DbRow[]).map(hydrateRateRow);
  }

  function getRate(provider: string, modelId: string): ModelRate | undefined {
    const r = db.prepare('SELECT rates_json, updated_at FROM model_rates WHERE model_key = ?').get(modelKey(provider, modelId)) as DbRow | undefined;
    return r ? hydrateRateRow(r) : undefined;
  }

  function listRateHistory(provider?: string, modelId?: string): ModelRate[] {
    if (provider && modelId) {
      return (db.prepare('SELECT rates_json, effective_from, created_at FROM model_rate_history WHERE model_key = ? ORDER BY effective_from DESC, rowid DESC').all(modelKey(provider, modelId)) as DbRow[]).map(hydrateRateRow);
    }
    return (db.prepare('SELECT rates_json, effective_from, created_at FROM model_rate_history ORDER BY effective_from DESC, rowid DESC').all() as DbRow[]).map(hydrateRateRow);
  }

  function getRateAt(provider: string, modelId: string, atIso: string): ModelRate | undefined {
    const r = db.prepare('SELECT rates_json, effective_from, created_at FROM model_rate_history WHERE model_key = ? AND effective_from <= ? ORDER BY effective_from DESC, rowid DESC LIMIT 1')
      .get(modelKey(provider, modelId), atIso) as DbRow | undefined;
    return r ? hydrateRateRow(r) : undefined;
  }

  function putRate(rate: ModelRate): ModelRate {
    const at = iso();
    const effectiveFrom = rate.effectiveFrom ?? at;
    const key = modelKey(rate.provider, rate.modelId);
    const clean: ModelRate = { ...rate, effectiveFrom, updatedAt: at };
    const histId = `rate_${randomUUID().slice(0, 12)}`;
    let latestRate: ModelRate;
    db.exec('BEGIN');
    try {
      db.prepare('INSERT INTO model_rate_history (id, model_key, provider, model_id, rates_json, effective_from, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(histId, key, rate.provider, rate.modelId, JSON.stringify(clean), effectiveFrom, at);
      const latest = db.prepare('SELECT rates_json, effective_from, created_at FROM model_rate_history WHERE model_key = ? ORDER BY effective_from DESC, rowid DESC LIMIT 1').get(key) as DbRow;
      latestRate = hydrateRateRow(latest);
      db.prepare(`INSERT INTO model_rates (model_key, provider, model_id, rates_json, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(model_key) DO UPDATE SET rates_json = excluded.rates_json, updated_at = excluded.updated_at`)
        .run(key, rate.provider, rate.modelId, JSON.stringify(latestRate), latestRate.updatedAt ?? at);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return latestRate;
  }

  function hydrateDataset(r: DbRow): Dataset {
    const id = str(r.id);
    const ver = num((db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM dataset_versions WHERE dataset_id = ?').get(id) as DbRow).v);
    const drafts = num((db.prepare('SELECT COUNT(*) AS n FROM cases WHERE dataset_id = ? AND draft = 1').get(id) as DbRow).n);
    return { id, name: str(r.name), track: r.track as EvalTrack, description: str(r.description), latestVersion: ver, draftCount: drafts, createdAt: str(r.created_at), updatedAt: str(r.updated_at) };
  }

  function listDatasets(track?: EvalTrack, page?: { limit?: number; cursor?: PageCursor }): Dataset[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (track) { clauses.push('track = ?'); params.push(track); }
    pushKeyset('name', 'ASC', page?.cursor, clauses, params);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql = page?.limit !== undefined ? ' LIMIT ?' : '';
    if (page?.limit !== undefined) params.push(page.limit);
    const rows = db.prepare(`SELECT * FROM datasets ${where} ORDER BY name ASC, id ASC${limitSql}`).all(...params) as DbRow[];
    return rows.map(hydrateDataset);
  }

  function getDataset(idOrName: string): Dataset | undefined {
    const r = db.prepare('SELECT * FROM datasets WHERE id = ? OR name = ?').get(idOrName, idOrName) as DbRow | undefined;
    return r ? hydrateDataset(r) : undefined;
  }

  function createDataset(input: { id?: string; name: string; track: EvalTrack; description?: string }): Dataset {
    const id = input.id ?? `ds_${randomUUID().slice(0, 12)}`;
    const at = iso();
    db.prepare('INSERT INTO datasets (id, name, track, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, input.name, input.track, input.description ?? '', at, at);
    return getDataset(id)!;
  }

  function addDraftCase(input: NewCaseInput): EvalCase {
    const id = input.id ?? `case_${randomUUID().slice(0, 10)}`;
    const tags = [...new Set(input.tags ?? [])].sort();
    const labels = input.labels ?? {};
    const hash = hashCase(input.datasetId, input.track, id, input.title, tags, input.body, labels);
    const at = iso();
    db.prepare(`INSERT OR REPLACE INTO cases (hash, id, dataset_id, track, title, tags_json, body_json, labels_json, provenance_json, draft, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(hash, id, input.datasetId, input.track, input.title, JSON.stringify(tags), JSON.stringify(input.body), JSON.stringify(labels), JSON.stringify(input.provenance), at);
    db.prepare('UPDATE datasets SET updated_at = ? WHERE id = ?').run(at, input.datasetId);
    return getCaseByHash(hash)!;
  }

  function getCaseByHash(hash: string): EvalCase | undefined {
    const r = db.prepare('SELECT * FROM cases WHERE hash = ?').get(hash) as DbRow | undefined;
    return r ? toCase(r) : undefined;
  }

  function listDraftCases(datasetId: string): EvalCase[] {
    return (db.prepare('SELECT * FROM cases WHERE dataset_id = ? AND draft = 1 ORDER BY created_at ASC').all(datasetId) as DbRow[]).map(toCase);
  }

  function patchDraftCase(hash: string, patch: { title?: string; tags?: string[]; labels?: AgentLabels | JudgeLabels; body?: AgentCaseBody | JudgeCaseBody }): EvalCase | undefined {
    const existing = getCaseByHash(hash);
    if (!existing) return undefined;
    const next: NewCaseInput = {
      id: existing.id, datasetId: existing.datasetId, track: existing.track,
      title: patch.title ?? existing.title, tags: patch.tags ?? existing.tags,
      body: patch.body ?? existing.body, labels: patch.labels ?? existing.labels,
      provenance: existing.provenance,
    };
    const created = addDraftCase(next);
    if (existing.draft && created.hash !== hash) db.prepare('DELETE FROM cases WHERE hash = ? AND draft = 1').run(hash);
    return created;
  }

  function listVersions(datasetId: string): DatasetVersion[] {
    const rows = db.prepare('SELECT * FROM dataset_versions WHERE dataset_id = ? ORDER BY version DESC').all(datasetId) as DbRow[];
    return rows.map((r) => ({
      datasetId: str(r.dataset_id), version: num(r.version), note: str(r.note), createdAt: str(r.created_at),
      caseHashes: (db.prepare('SELECT case_hash FROM dataset_version_cases WHERE dataset_id = ? AND version = ? ORDER BY seq').all(datasetId, num(r.version)) as DbRow[]).map((x) => str(x.case_hash)),
    }));
  }

  function getVersionCases(datasetId: string, version: number): EvalCase[] {
    const rows = db.prepare(`SELECT c.* FROM dataset_version_cases vc JOIN cases c ON c.hash = vc.case_hash
      WHERE vc.dataset_id = ? AND vc.version = ? ORDER BY vc.seq`).all(datasetId, version) as DbRow[];
    return rows.map(toCase);
  }

  /** Pins an immutable dataset version from the chosen case hashes (defaults to previous version merged with current drafts). */
  function pinVersion(datasetId: string, note = '', explicitHashes?: string[]): DatasetVersion {
    const ds = getDataset(datasetId);
    if (!ds) throw new Error(`no such dataset: ${datasetId}`);
    let hashes = explicitHashes;
    if (!hashes) {
      const prev = ds.latestVersion > 0 ? getVersionCases(datasetId, ds.latestVersion) : [];
      const drafts = listDraftCases(datasetId);
      const byId = new Map<string, string>();
      for (const c of prev) byId.set(c.id, c.hash);
      for (const c of drafts) byId.set(c.id, c.hash);
      hashes = [...byId.values()];
    }
    if (!hashes.length) throw new Error('cannot pin an empty dataset version');
    const version = ds.latestVersion + 1;
    const at = iso();
    db.exec('BEGIN');
    try {
      db.prepare('INSERT INTO dataset_versions (dataset_id, version, note, created_at) VALUES (?, ?, ?, ?)').run(datasetId, version, note, at);
      const ins = db.prepare('INSERT INTO dataset_version_cases (dataset_id, version, seq, case_hash) VALUES (?, ?, ?, ?)');
      hashes.forEach((h, i) => ins.run(datasetId, version, i, h));
      db.prepare('UPDATE cases SET draft = 0 WHERE dataset_id = ? AND hash IN (' + hashes.map(() => '?').join(',') + ')').run(datasetId, ...hashes);
      db.prepare('UPDATE datasets SET updated_at = ? WHERE id = ?').run(at, datasetId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { datasetId, version, note, caseHashes: hashes, createdAt: at };
  }

  function putSuite(input: Omit<Suite, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Suite {
    const existing = input.id ? getSuite(input.id) : getSuiteByName(input.name);
    const id = existing?.id ?? input.id ?? `suite_${randomUUID().slice(0, 10)}`;
    const at = iso();
    const body = { datasetId: input.datasetId, datasetVersion: input.datasetVersion, environment: input.environment, criteria: input.criteria, defaultRepeat: input.defaultRepeat };
    db.prepare(`INSERT INTO suites (id, name, track, body_json, baseline_run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, track = excluded.track, body_json = excluded.body_json, baseline_run_id = excluded.baseline_run_id, updated_at = excluded.updated_at`)
      .run(id, input.name, input.track, JSON.stringify(body), input.baselineRunId ?? null, existing?.createdAt ?? at, at);
    return getSuite(id)!;
  }

  const getSuite = (id: string): Suite | undefined => {
    const r = db.prepare('SELECT * FROM suites WHERE id = ?').get(id) as DbRow | undefined;
    return r ? toSuite(r) : undefined;
  };
  const getSuiteByName = (name: string): Suite | undefined => {
    const r = db.prepare('SELECT * FROM suites WHERE name = ?').get(name) as DbRow | undefined;
    return r ? toSuite(r) : undefined;
  };
  const listSuites = (): Suite[] => (db.prepare('SELECT * FROM suites ORDER BY name').all() as DbRow[]).map(toSuite);
  const deleteSuite = (id: string): boolean => db.prepare('DELETE FROM suites WHERE id = ?').run(id).changes > 0;

  function insertRunAndTrials(input: NewRunInput, cases: EvalCase[], at: string): string {
    const id = input.id ?? `run_${randomUUID().slice(0, 12)}`;
    db.prepare(`INSERT INTO runs (id, track, suite_id, matrix_id, name, status, git_sha, subject_json, dataset_id, dataset_version, environment_json, criteria_json, repeat, seed, created_at)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.track, input.suiteId ?? null, input.matrixId ?? null, input.name, input.gitSha, JSON.stringify(input.subject), input.datasetId, input.datasetVersion, input.environment ? JSON.stringify(input.environment) : null, JSON.stringify(input.criteria), input.repeat, input.seed, at);
    const ins = db.prepare(`INSERT INTO trials (id, run_id, case_id, case_hash, repeat_index, status, delivered_json, metrics_json, created_at) VALUES (?, ?, ?, ?, ?, 'queued', '[]', ?, ?)`);
    for (let rep = 0; rep < input.repeat; rep++) {
      for (const c of cases) ins.run(`tr_${randomUUID().slice(0, 12)}`, id, c.id, c.hash, rep, JSON.stringify(EMPTY_METRICS), at);
    }
    return id;
  }

  function createRun(input: NewRunInput, cases: EvalCase[]): EvalRun {
    const at = iso();
    let id: string;
    db.exec('BEGIN');
    try {
      id = insertRunAndTrials(input, cases, at);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return getRun(id)!;
  }

  function trialProgressByRun(runIds: string[]): Map<string, RunProgress> {
    const out = new Map<string, RunProgress>();
    if (!runIds.length) return out;
    const placeholders = runIds.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT run_id,
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status = 'completed' AND passed = 1 THEN 1 ELSE 0 END) AS passed,
      SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running
      FROM trials WHERE run_id IN (${placeholders}) GROUP BY run_id`).all(...runIds) as DbRow[];
    for (const r of rows) {
      out.set(str(r.run_id), {
        totalTrials: num(r.total),
        completedTrials: num(r.completed),
        failedTrials: num(r.failed),
        passedTrials: num(r.passed),
        runningTrials: num(r.running),
      });
    }
    return out;
  }

  function withActiveProgress(runs: EvalRun[]): EvalRun[] {
    const activeIds = runs.filter((r) => r.status === 'queued' || r.status === 'running').map((r) => r.id);
    if (!activeIds.length) return runs;
    const prog = trialProgressByRun(activeIds);
    return runs.map((r) => (prog.has(r.id) ? { ...r, progress: prog.get(r.id) } : r));
  }

  function getRun(id: string): EvalRun | undefined {
    const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as DbRow | undefined;
    if (!r) return undefined;
    const run = toRun(r);
    if (run.status === 'queued' || run.status === 'running') {
      const progress = trialProgressByRun([run.id]).get(run.id);
      if (progress) return { ...run, progress };
    }
    return run;
  }

  function listRuns(filter?: { track?: EvalTrack; suiteId?: string; datasetId?: string; baselineOnly?: boolean; limit?: number; cursor?: PageCursor }): EvalRun[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.track) { where.push('track = ?'); args.push(filter.track); }
    if (filter?.suiteId) { where.push('suite_id = ?'); args.push(filter.suiteId); }
    if (filter?.datasetId) { where.push('dataset_id = ?'); args.push(filter.datasetId); }
    if (filter?.baselineOnly) where.push('is_baseline = 1');
    pushKeyset('created_at', 'DESC', filter?.cursor, where, args);
    const sql = `SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`;
    args.push(filter?.limit ?? 100);
    return withActiveProgress((db.prepare(sql).all(...args) as DbRow[]).map(toRun));
  }

  function updateRun(id: string, patch: { status?: RunStatus; summary?: RunSummary; error?: string | null; startedAt?: string; finishedAt?: string }): EvalRun | undefined {
    const r = getRun(id);
    if (!r) return undefined;
    db.prepare(`UPDATE runs SET status = ?, summary_json = ?, error = ?, started_at = ?, finished_at = ? WHERE id = ?`).run(
      patch.status ?? r.status,
      patch.summary ? JSON.stringify(patch.summary) : r.summary ? JSON.stringify(r.summary) : null,
      patch.error === undefined ? (r.error ?? null) : patch.error,
      patch.startedAt ?? r.startedAt ?? null,
      patch.finishedAt ?? r.finishedAt ?? null,
      id,
    );
    return getRun(id);
  }

  function setBaseline(runId: string, isBaseline: boolean, tag?: string): EvalRun | undefined {
    const r = getRun(runId);
    if (!r) return undefined;
    db.prepare('UPDATE runs SET is_baseline = ?, baseline_tag = ? WHERE id = ?').run(isBaseline ? 1 : 0, isBaseline ? (tag ?? r.baselineTag ?? null) : null, runId);
    if (isBaseline && r.suiteId) db.prepare('UPDATE suites SET baseline_run_id = ?, updated_at = ? WHERE id = ?').run(runId, iso(), r.suiteId);
    return getRun(runId);
  }

  const listTrials = (runId: string): EvalTrial[] => (stmt('SELECT * FROM trials WHERE run_id = ? ORDER BY repeat_index, case_id').all(runId) as DbRow[]).map(toTrial);
  // Batched projection omitting heavy delivered_json & assertions_json for leaderboard/dashboard aggregation.
  function listTrialSummariesByRuns(runIds: readonly string[]): Map<string, EvalTrial[]> {
    const out = new Map<string, EvalTrial[]>();
    for (const id of runIds) out.set(id, []);
    for (let i = 0; i < runIds.length; i += 400) {
      const slice = runIds.slice(i, i + 400);
      const rows = stmt(
        `SELECT id, run_id, case_id, case_hash, repeat_index, status, session_key, verdict_json, passed, metrics_json, error, started_at, finished_at
         FROM trials WHERE run_id IN (${slice.map(() => '?').join(', ')}) ORDER BY run_id, repeat_index, case_id`,
      ).all(...slice) as DbRow[];
      for (const r of rows) {
        const trial = toTrial({ ...r, delivered_json: '[]', assertions_json: null });
        out.get(trial.runId)!.push(trial);
      }
    }
    return out;
  }
  function listDatasetLatestVersions(): Map<string, number> {
    const rows = stmt('SELECT d.id, COALESCE(MAX(v.version), 0) AS v FROM datasets d LEFT JOIN dataset_versions v ON v.dataset_id = d.id GROUP BY d.id').all() as DbRow[];
    return new Map(rows.map((r) => [str(r.id), num(r.v)]));
  }
  const getTrial = (trialId: string): EvalTrial | undefined => {
    const r = stmt('SELECT * FROM trials WHERE id = ?').get(trialId) as DbRow | undefined;
    return r ? toTrial(r) : undefined;
  };

  const toBoolCol = (v: boolean | null) => (v === null ? null : v ? 1 : 0);
  const toJsonCol = (v: unknown) => (v ? JSON.stringify(v) : null);

  function updateTrial(id: string, patch: { status?: TrialStatus; sessionKey?: string; delivered?: unknown[]; verdict?: unknown; assertions?: unknown; passed?: boolean | null; metrics?: TrialMetrics; error?: string | null; startedAt?: string; finishedAt?: string }): EvalTrial | undefined {
    const t = getTrial(id);
    if (!t) return undefined;
    const next = { ...t, ...patch, error: patch.error === undefined ? t.error : patch.error };
    db.prepare(`UPDATE trials SET status = ?, session_key = ?, delivered_json = ?, verdict_json = ?, assertions_json = ?, passed = ?, metrics_json = ?, error = ?, started_at = ?, finished_at = ? WHERE id = ?`).run(
      next.status, next.sessionKey ?? null, JSON.stringify(next.delivered),
      toJsonCol(next.verdict), toJsonCol(next.assertions), toBoolCol(next.passed), JSON.stringify(next.metrics),
      next.error ?? null, next.startedAt ?? null, next.finishedAt ?? null, id,
    );
    return getTrial(id);
  }

  function resetInterrupted(): number {
    const trials = db.prepare("UPDATE trials SET status = 'queued', started_at = NULL WHERE status = 'running'").run().changes;
    db.prepare("UPDATE runs SET status = 'queued' WHERE status = 'running'").run();
    return Number(trials);
  }

  function listRunsByStatus(statuses: RunStatus[]): EvalRun[] {
    if (!statuses.length) return [];
    const rows = db.prepare(`SELECT * FROM runs WHERE status IN (${statuses.map(() => '?').join(', ')}) ORDER BY created_at ASC, rowid ASC`).all(...statuses) as DbRow[];
    return rows.map(toRun);
  }

  function nextQueuedTrials(limit: number, runIds?: string[]): EvalTrial[] {
    if (runIds) {
      if (!runIds.length) return [];
      const placeholders = runIds.map(() => '?').join(', ');
      const rows = db.prepare(`SELECT t.* FROM trials t JOIN runs r ON r.id = t.run_id
        WHERE t.status = 'queued' AND r.status IN ('queued', 'running') AND t.run_id IN (${placeholders})
        ORDER BY r.created_at ASC, r.rowid ASC, t.repeat_index ASC, t.case_id ASC LIMIT ?`).all(...runIds, limit) as DbRow[];
      return rows.map(toTrial);
    }
    const rows = stmt(`SELECT t.* FROM trials t JOIN runs r ON r.id = t.run_id
      WHERE t.status = 'queued' AND r.status IN ('queued', 'running') ORDER BY r.created_at ASC, r.rowid ASC, t.repeat_index ASC, t.case_id ASC LIMIT ?`).all(limit) as DbRow[];
    return rows.map(toTrial);
  }

  function cancelRun(runId: string): EvalRun | undefined {
    const r = getRun(runId);
    if (!r || TERMINAL_STATUSES.has(r.status)) return r;
    const at = iso();
    db.prepare("UPDATE trials SET status = 'cancelled', finished_at = ? WHERE run_id = ? AND status IN ('queued', 'running')").run(at, runId);
    return updateRun(runId, { status: 'cancelled', finishedAt: at });
  }

  function hydrateMatrix(row: DbRow): EvalMatrix {
    const runIds = JSON.parse(str(row.run_ids_json)) as string[];
    const runs = runIds.map((id) => getRun(id)).filter((r): r is EvalRun => Boolean(r));
    return {
      matrixId: str(row.id),
      name: str(row.name),
      track: row.track as EvalTrack,
      suiteId: optStr(row.suite_id),
      datasetId: str(row.dataset_id),
      datasetVersion: num(row.dataset_version),
      status: deriveMatrixStatus(runs),
      runs,
      createdAt: str(row.created_at),
    };
  }

  function createMatrix(
    meta: { name: string; track: EvalTrack; suiteId?: string; datasetId: string; datasetVersion: number },
    arms: Array<{ input: NewRunInput; cases: EvalCase[] }>,
  ): EvalMatrix {
    const matrixId = `mat_${randomUUID().slice(0, 12)}`;
    const at = iso();
    db.exec('BEGIN');
    try {
      const runIds = arms.map((arm) => insertRunAndTrials({ ...arm.input, matrixId }, arm.cases, at));
      db.prepare('INSERT INTO matrices (id, name, track, suite_id, dataset_id, dataset_version, run_ids_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(matrixId, meta.name, meta.track, meta.suiteId ?? null, meta.datasetId, meta.datasetVersion, JSON.stringify(runIds), at);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return getMatrix(matrixId)!;
  }

  function getMatrix(id: string): EvalMatrix | undefined {
    const r = db.prepare('SELECT * FROM matrices WHERE id = ?').get(id) as DbRow | undefined;
    return r ? hydrateMatrix(r) : undefined;
  }

  function listMatrices(limit = 50): EvalMatrix[] {
    return (db.prepare('SELECT * FROM matrices ORDER BY created_at DESC LIMIT ?').all(limit) as DbRow[]).map(hydrateMatrix);
  }

  function cancelMatrix(id: string): { matrix: EvalMatrix; cancelledRunIds: string[] } | undefined {
    const row = db.prepare('SELECT * FROM matrices WHERE id = ?').get(id) as DbRow | undefined;
    if (!row) return undefined;
    const runIds = JSON.parse(str(row.run_ids_json)) as string[];
    const at = iso();
    const cancelledRunIds: string[] = [];
    db.exec('BEGIN');
    try {
      const cancelTrials = db.prepare("UPDATE trials SET status = 'cancelled', finished_at = ? WHERE run_id = ? AND status IN ('queued', 'running')");
      const cancelRunRow = db.prepare("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status IN ('queued', 'running')");
      for (const runId of runIds) {
        if (cancelRunRow.run(at, runId).changes > 0) {
          cancelTrials.run(at, runId);
          cancelledRunIds.push(runId);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { matrix: getMatrix(id)!, cancelledRunIds };
  }

  function toBlindPair(r: DbRow): BlindPairRecord {
    const [token, datasetId, caseId, leftRunId, rightRunId, positionARunId, positionBRunId, createdAt] =
      [r.token, r.dataset_id, r.case_id, r.left_run_id, r.right_run_id, r.position_a_run_id, r.position_b_run_id, r.created_at].map(str);
    return {
      token: token!, datasetId: datasetId!, caseId: caseId!, leftRunId: leftRunId!, rightRunId: rightRunId!,
      positionARunId: positionARunId!, positionBRunId: positionBRunId!,
      positionATrialId: optStr(r.position_a_trial_id), positionBTrialId: optStr(r.position_b_trial_id),
      suiteId: optStr(r.suite_id), sessionKey: optStr(r.session_key),
      modality: optStr(r.modality) as Modality | undefined, artifactKind: optStr(r.artifact_kind) as ArtifactKind | undefined,
      expiresAt: optStr(r.expires_at), createdAt: createdAt!, votedAt: optStr(r.voted_at),
    };
  }

  function createBlindPair(input: Omit<BlindPairRecord, 'createdAt' | 'votedAt'>): BlindPairRecord {
    const at = iso();
    db.prepare(`INSERT INTO ab_blind_pairs (token, dataset_id, case_id, left_run_id, right_run_id, position_a_run_id, position_b_run_id, position_a_trial_id, position_b_trial_id, suite_id, session_key, modality, artifact_kind, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.token, input.datasetId, input.caseId, input.leftRunId, input.rightRunId,
        input.positionARunId, input.positionBRunId, input.positionATrialId ?? null, input.positionBTrialId ?? null,
        input.suiteId ?? null, input.sessionKey ?? null, input.modality ?? null, input.artifactKind ?? null,
        input.expiresAt ?? null, at,
      );
    return { ...input, createdAt: at };
  }

  function getBlindPair(token: string): BlindPairRecord | undefined {
    const r = db.prepare('SELECT * FROM ab_blind_pairs WHERE token = ?').get(token) as DbRow | undefined;
    return r ? toBlindPair(r) : undefined;
  }

  function markBlindPairVoted(token: string): boolean {
    return db.prepare('UPDATE ab_blind_pairs SET voted_at = ? WHERE token = ? AND voted_at IS NULL').run(iso(), token).changes > 0;
  }

  function addArenaSkip(sessionKey: string, pairKey: string): void {
    db.prepare('INSERT OR REPLACE INTO arena_skips (session_key, pair_key, created_at) VALUES (?, ?, ?)').run(sessionKey, pairKey, iso());
  }

  function listArenaSkips(sessionKey: string): Set<string> {
    const rows = db.prepare('SELECT pair_key FROM arena_skips WHERE session_key = ?').all(sessionKey) as DbRow[];
    return new Set(rows.map((r) => str(r.pair_key)));
  }

  function toTasteProfileRow(r: DbRow): StoredTasteProfileRow {
    const scopeType = str(r.scope_type) as TasteScopeType;
    const rawSuite = str(r.suite_id);
    return {
      id: str(r.id),
      scope: { type: scopeType, suiteId: scopeType === 'suite' ? rawSuite : null },
      version: num(r.version),
      basedOnVoteCount: num(r.based_on_vote_count),
      lastSynthesizedAt: optStr(r.last_synthesized_at) ?? null,
      guidance: str(r.guidance),
      traits: JSON.parse(str(r.traits_json)) as TasteTrait[],
      createdAt: str(r.created_at),
      updatedAt: str(r.updated_at),
    };
  }

  const scopeSuiteCol = (scope: TasteProfileScope): string => (scope.type === 'suite' ? (scope.suiteId ?? '') : '');

  function getLatestTasteProfile(scope: TasteProfileScope): StoredTasteProfileRow | undefined {
    const r = db.prepare('SELECT * FROM taste_profiles WHERE scope_type = ? AND suite_id = ? ORDER BY version DESC LIMIT 1')
      .get(scope.type, scopeSuiteCol(scope)) as DbRow | undefined;
    return r ? toTasteProfileRow(r) : undefined;
  }

  function getTasteProfileVersion(scope: TasteProfileScope, version: number): StoredTasteProfileRow | undefined {
    const r = db.prepare('SELECT * FROM taste_profiles WHERE scope_type = ? AND suite_id = ? AND version = ?')
      .get(scope.type, scopeSuiteCol(scope), version) as DbRow | undefined;
    return r ? toTasteProfileRow(r) : undefined;
  }

  function listAllLatestTasteProfiles(): StoredTasteProfileRow[] {
    const rows = db.prepare(`SELECT tp.* FROM taste_profiles tp
      INNER JOIN (SELECT scope_type, suite_id, MAX(version) AS mv FROM taste_profiles GROUP BY scope_type, suite_id) latest
      ON tp.scope_type = latest.scope_type AND tp.suite_id = latest.suite_id AND tp.version = latest.mv
      ORDER BY tp.scope_type ASC, tp.suite_id ASC`).all() as DbRow[];
    return rows.map(toTasteProfileRow);
  }

  function listTasteProfileVersions(scope: TasteProfileScope, page?: { limit?: number; cursor?: PageCursor }): StoredTasteProfileRow[] {
    const clauses = ['scope_type = ?', 'suite_id = ?'];
    const params: Array<string | number> = [scope.type, scopeSuiteCol(scope)];
    if (page?.cursor) {
      const cv = Number(page.cursor.k);
      clauses.push('(version < ? OR (version = ? AND id < ?))');
      params.push(cv, cv, page.cursor.id);
    }
    const limitSql = page?.limit !== undefined ? ' LIMIT ?' : '';
    if (page?.limit !== undefined) params.push(page.limit);
    const rows = db.prepare(`SELECT * FROM taste_profiles WHERE ${clauses.join(' AND ')} ORDER BY version DESC, id DESC${limitSql}`).all(...params) as DbRow[];
    return rows.map(toTasteProfileRow);
  }

  function saveTasteProfileVersion(input: Omit<StoredTasteProfileRow, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): StoredTasteProfileRow {
    const at = iso();
    const id = input.id ?? `tp_${randomUUID().slice(0, 12)}`;
    db.prepare(`INSERT INTO taste_profiles (id, scope_type, suite_id, version, based_on_vote_count, last_synthesized_at, guidance, traits_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.scope.type, scopeSuiteCol(input.scope), input.version, input.basedOnVoteCount, input.lastSynthesizedAt, input.guidance, JSON.stringify(input.traits), at, at);
    return getTasteProfileVersion(input.scope, input.version)!;
  }

  function saveComparison(report: ComparisonReport): ComparisonReport {
    db.prepare('INSERT OR REPLACE INTO comparisons (id, baseline_run_id, candidate_run_id, body_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(report.id, report.baselineRunId, report.candidateRunId, JSON.stringify(report), report.createdAt);
    return report;
  }

  const getComparison = (id: string): ComparisonReport | undefined => {
    const r = db.prepare('SELECT body_json FROM comparisons WHERE id = ?').get(id) as DbRow | undefined;
    return r ? (JSON.parse(str(r.body_json)) as ComparisonReport) : undefined;
  };

  function listComparisons(limit = 50, cursor?: PageCursor): ComparisonReport[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    pushKeyset('created_at', 'DESC', cursor, clauses, params);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    return (db.prepare(`SELECT body_json FROM comparisons ${where} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params) as DbRow[]).map((r) => JSON.parse(str(r.body_json)) as ComparisonReport);
  }

  const toPreference = (r: DbRow): AbPreference => {
    const note = optStr(r.note);
    const why = optStr(r.why) ?? note ?? null;
    const rawTags = optStr(r.tags_json);
    const tags = rawTags ? (JSON.parse(rawTags) as string[]) : [];
    return {
      id: str(r.id), datasetId: str(r.dataset_id), caseId: str(r.case_id),
      leftRunId: str(r.left_run_id), rightRunId: str(r.right_run_id),
      winner: str(r.winner) as AbWinner,
      score: typeof r.score === 'number' ? r.score : null,
      why,
      ...(note && { note }),
      tags,
      blind: Boolean(r.blind),
      source: (optStr(r.source) as AbSource | undefined) ?? 'human',
      judgeModel: optStr(r.judge_model),
      judgeKind: (optStr(r.judge_kind) as JudgeKind | undefined) ?? null,
      positionOutcome: optStr(r.position_outcome) as AbPositionOutcome | VerdictPositionOutcome | undefined,
      modality: optStr(r.modality) as Modality | undefined,
      artifactKind: optStr(r.artifact_kind) as ArtifactKind | undefined,
      tasteProfileVersion: typeof r.taste_profile_version === 'number' ? r.taste_profile_version : null,
      tasteProfileScope: (optStr(r.taste_profile_scope) as TasteScopeType | undefined) ?? null,
      resolver: optStr(r.resolver) ?? null,
      sessionKey: optStr(r.session_key) ?? null,
      createdAt: str(r.created_at),
    };
  };

  function normalizePreference(input: Omit<AbPreference, 'id' | 'createdAt'>): AbPreference {
    const why = input.why ?? input.note ?? null;
    return {
      ...input,
      source: input.source ?? 'human',
      why,
      ...(why ? { note: input.note ?? why } : {}),
      tags: input.tags ?? [],
      score: input.score ?? null,
      judgeKind: input.judgeKind ?? null,
      tasteProfileVersion: input.tasteProfileVersion ?? null,
      tasteProfileScope: input.tasteProfileScope ?? null,
      resolver: input.resolver ?? null,
      sessionKey: input.sessionKey ?? null,
      id: `pref_${randomUUID().slice(0, 12)}`,
      createdAt: now().toISOString(),
    };
  }

  const nullable = <T>(v: T | null | undefined): T | null => v ?? null;

  function preferenceInsertParams(pref: AbPreference): Array<string | number | null> {
    return [
      pref.id, pref.datasetId, pref.caseId, pref.leftRunId, pref.rightRunId, pref.winner,
      nullable(pref.score), nullable(pref.why), nullable(pref.why), JSON.stringify(pref.tags ?? []), pref.blind ? 1 : 0, pref.source ?? 'human',
      nullable(pref.judgeModel), nullable(pref.judgeKind), nullable(pref.positionOutcome),
      nullable(pref.modality), nullable(pref.artifactKind), nullable(pref.tasteProfileVersion),
      nullable(pref.tasteProfileScope), nullable(pref.resolver), nullable(pref.sessionKey), pref.createdAt,
    ];
  }

  function savePreference(input: Omit<AbPreference, 'id' | 'createdAt'>): AbPreference {
    const pref = normalizePreference(input);
    const tasteFlag = pref.tasteProfileVersion != null ? 1 : 0;
    // Keep baseline (no taste profile) and taste-aligned judge votes distinct for with/without comparison.
    db.prepare(`DELETE FROM ab_preferences WHERE dataset_id = ? AND case_id = ?
      AND ((left_run_id = ? AND right_run_id = ?) OR (left_run_id = ? AND right_run_id = ?))
      AND COALESCE(source, 'human') = ? AND COALESCE(judge_model, '') = ?
      AND (CASE WHEN taste_profile_version IS NULL THEN 0 ELSE 1 END) = ?`)
      .run(pref.datasetId, pref.caseId, pref.leftRunId, pref.rightRunId, pref.rightRunId, pref.leftRunId, pref.source ?? 'human', pref.judgeModel ?? '', tasteFlag);
    db.prepare(`INSERT INTO ab_preferences (
      id, dataset_id, case_id, left_run_id, right_run_id, winner, score, why, note, tags_json, blind, source,
      judge_model, judge_kind, position_outcome, modality, artifact_kind, taste_profile_version, taste_profile_scope, resolver, session_key, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(...preferenceInsertParams(pref));
    return pref;
  }

  function pushRunFilter(leftRunId: string | undefined, rightRunId: string | undefined, clauses: string[], params: Array<string | number>): void {
    if (leftRunId && rightRunId) {
      clauses.push('((left_run_id = ? AND right_run_id = ?) OR (left_run_id = ? AND right_run_id = ?))');
      params.push(leftRunId, rightRunId, rightRunId, leftRunId);
    } else if (leftRunId || rightRunId) {
      const id = (leftRunId ?? rightRunId)!;
      clauses.push('(left_run_id = ? OR right_run_id = ?)');
      params.push(id, id);
    }
  }

  const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

  function listPreferences(filter: {
    datasetId?: string;
    caseId?: string;
    leftRunId?: string;
    rightRunId?: string;
    source?: AbSource;
    judgeModel?: string;
    modality?: Modality;
    tasteProfileVersion?: number;
    ids?: string[];
    limit?: number;
    cursor?: PageCursor;
  } = {}): AbPreference[] {
    if (filter.ids && !filter.ids.length) return [];
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    const eqPairs: ReadonlyArray<[string, string | number | undefined]> = [
      ['dataset_id = ?', filter.datasetId], ['case_id = ?', filter.caseId],
      ["COALESCE(source, 'human') = ?", filter.source],
      ['modality = ?', filter.modality], ['taste_profile_version = ?', filter.tasteProfileVersion],
    ];
    for (const [sql, val] of eqPairs) if (val !== undefined) { clauses.push(sql); params.push(val); }
    if (filter.judgeModel !== undefined) {
      clauses.push("(judge_model = ? OR judge_model LIKE ? ESCAPE '\\')");
      params.push(filter.judgeModel, `% + ${escapeLike(filter.judgeModel)}`);
    }
    if (filter.ids) { clauses.push(`id IN (${filter.ids.map(() => '?').join(', ')})`); params.push(...filter.ids); }
    pushRunFilter(filter.leftRunId, filter.rightRunId, clauses, params);
    pushKeyset('created_at', 'DESC', filter.cursor, clauses, params);
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql = filter.limit !== undefined ? ' LIMIT ?' : '';
    if (filter.limit !== undefined) params.push(filter.limit);
    return (db.prepare(`SELECT * FROM ab_preferences ${where} ORDER BY created_at DESC, id DESC${limitSql}`).all(...params) as DbRow[]).map(toPreference);
  }

  function getIdempotency(scope: string, key: string): IdempotencyRecord | undefined {
    const r = db.prepare('SELECT * FROM idempotency_keys WHERE scope = ? AND key = ?').get(scope, key) as DbRow | undefined;
    if (!r) return undefined;
    return {
      scope: str(r.scope),
      key: str(r.key),
      requestHash: str(r.request_hash),
      status: num(r.status),
      headers: JSON.parse(str(r.headers_json)) as Record<string, string>,
      body: JSON.parse(str(r.body_json)) as unknown,
      createdAt: str(r.created_at),
    };
  }

  function saveIdempotency(rec: Omit<IdempotencyRecord, 'createdAt'>): void {
    db.prepare(`INSERT OR IGNORE INTO idempotency_keys (scope, key, request_hash, status, headers_json, body_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(rec.scope, rec.key, rec.requestHash, rec.status, JSON.stringify(rec.headers), JSON.stringify(rec.body), iso());
  }

  /** Collects every SHA-256 blob hash referenced by any stored case or recorded trial cassette (for safe garbage collection). */
  function referencedBlobs(): Set<string> {
    const refs = new Set<string>();
    for (const r of db.prepare('SELECT body_json FROM cases').all() as DbRow[]) {
      for (const h of blobRefsInBody(JSON.parse(str(r.body_json)) as Record<string, unknown>)) refs.add(h);
    }
    for (const r of db.prepare('SELECT assertions_json FROM trials WHERE assertions_json IS NOT NULL').all() as DbRow[]) {
      const a = JSON.parse(str(r.assertions_json)) as { recordedCassetteBlob?: unknown } | null;
      if (typeof a?.recordedCassetteBlob === 'string') refs.add(a.recordedCassetteBlob);
    }
    return refs;
  }

  /** Preserved eval session keys on non-baseline finished runs older than `cutoffIso`. */
  function prunableSessions(cutoffIso: string): string[] {
    const rows = db.prepare(`SELECT DISTINCT t.session_key FROM trials t JOIN runs r ON r.id = t.run_id
      WHERE t.session_key IS NOT NULL AND r.is_baseline = 0 AND r.status IN ('completed', 'failed', 'cancelled') AND COALESCE(r.finished_at, r.created_at) < ?`).all(cutoffIso) as DbRow[];
    return rows.map((r) => r.session_key as string);
  }

  function insertRunRow(run: EvalRun): void {
    db.prepare(`INSERT OR REPLACE INTO runs (id, track, suite_id, name, status, git_sha, subject_json, dataset_id, dataset_version, environment_json, criteria_json, repeat, seed, is_baseline, baseline_tag, summary_json, error, created_at, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      run.id, run.track, run.suiteId ?? null, run.name, run.status, run.gitSha, JSON.stringify(run.subject), run.datasetId, run.datasetVersion,
      toJsonCol(run.environment), JSON.stringify(run.criteria), run.repeat, run.seed, run.isBaseline ? 1 : 0, run.baselineTag ?? null,
      toJsonCol(run.summary), run.error ?? null, run.createdAt, run.startedAt ?? null, run.finishedAt ?? null,
    );
  }

  function importRun(run: EvalRun, trials: EvalTrial[]): void {
    db.exec('BEGIN');
    try {
      insertRunRow(run);
      const ins = db.prepare(`INSERT OR REPLACE INTO trials (id, run_id, case_id, case_hash, repeat_index, status, session_key, delivered_json, verdict_json, assertions_json, passed, metrics_json, error, created_at, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const t of trials) {
        ins.run(t.id, t.runId, t.caseId, t.caseHash, t.repeatIndex, t.status, t.sessionKey ?? null, JSON.stringify(t.delivered),
          toJsonCol(t.verdict), toJsonCol(t.assertions), toBoolCol(t.passed), JSON.stringify(t.metrics), t.error ?? null, t.createdAt, t.startedAt ?? null, t.finishedAt ?? null);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function importDatasetVersion(dataset: Dataset, version: DatasetVersion, cases: EvalCase[]): void {
    db.exec('BEGIN');
    try {
      db.prepare('INSERT OR IGNORE INTO datasets (id, name, track, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(dataset.id, dataset.name, dataset.track, dataset.description, dataset.createdAt, dataset.updatedAt);
      const insCase = db.prepare(`INSERT OR IGNORE INTO cases (hash, id, dataset_id, track, title, tags_json, body_json, labels_json, provenance_json, draft, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`);
      for (const c of cases) insCase.run(c.hash, c.id, dataset.id, c.track, c.title, JSON.stringify(c.tags), JSON.stringify(c.body), JSON.stringify(c.labels), JSON.stringify(c.provenance), c.createdAt);
      db.prepare('INSERT OR IGNORE INTO dataset_versions (dataset_id, version, note, created_at) VALUES (?, ?, ?, ?)').run(dataset.id, version.version, version.note, version.createdAt);
      const insLink = db.prepare('INSERT OR IGNORE INTO dataset_version_cases (dataset_id, version, seq, case_hash) VALUES (?, ?, ?, ?)');
      version.caseHashes.forEach((h, i) => insLink.run(dataset.id, version.version, i, h));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  return {
    close: () => db.close(),
    listRates, getRate, listRateHistory, getRateAt, putRate,
    listDatasets, getDataset, createDataset, addDraftCase, getCaseByHash, listDraftCases, patchDraftCase, listVersions, getVersionCases, pinVersion,
    putSuite, getSuite, getSuiteByName, listSuites, deleteSuite,
    createRun, getRun, listRuns, listRunsByStatus, updateRun, setBaseline, listTrials, listTrialSummariesByRuns, listDatasetLatestVersions, getTrial, updateTrial, resetInterrupted, nextQueuedTrials, cancelRun,
    createMatrix, getMatrix, listMatrices, cancelMatrix,
    createBlindPair, getBlindPair, markBlindPairVoted, addArenaSkip, listArenaSkips,
    getLatestTasteProfile, getTasteProfileVersion, listAllLatestTasteProfiles, listTasteProfileVersions, saveTasteProfileVersion,
    saveComparison, getComparison, listComparisons, savePreference, listPreferences, getIdempotency, saveIdempotency, referencedBlobs, prunableSessions, importRun, importDatasetVersion,
  };
}
