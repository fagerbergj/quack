import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { blobRefsInBody } from './blobs.ts';
import { modelKey } from './rates.ts';
import type {
  AbPositionOutcome,
  AbPreference,
  AbSource,
  AbWinner,
  AgentCaseBody,
  AgentLabels,
  CaseProvenance,
  ComparisonReport,
  Dataset,
  DatasetVersion,
  EnvironmentProfile,
  EvalCase,
  EvalCriteria,
  EvalRun,
  EvalSubject,
  EvalTrack,
  EvalTrial,
  JudgeCaseBody,
  JudgeLabels,
  ModelRate,
  RunStatus,
  RunSummary,
  Suite,
  TrialMetrics,
  TrialStatus,
} from './types.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS model_rates (
  model_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  rates_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS datasets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  track TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cases (
  hash TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  track TEXT NOT NULL,
  title TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  body_json TEXT NOT NULL,
  labels_json TEXT NOT NULL,
  provenance_json TEXT NOT NULL,
  draft INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cases_dataset ON cases(dataset_id, draft, id);
CREATE TABLE IF NOT EXISTS dataset_versions (
  dataset_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (dataset_id, version)
);
CREATE TABLE IF NOT EXISTS dataset_version_cases (
  dataset_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  case_hash TEXT NOT NULL,
  PRIMARY KEY (dataset_id, version, seq)
);
CREATE TABLE IF NOT EXISTS suites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  track TEXT NOT NULL,
  body_json TEXT NOT NULL,
  baseline_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  track TEXT NOT NULL,
  suite_id TEXT,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  git_sha TEXT NOT NULL,
  subject_json TEXT NOT NULL,
  dataset_id TEXT NOT NULL,
  dataset_version INTEGER NOT NULL,
  environment_json TEXT,
  criteria_json TEXT NOT NULL,
  repeat INTEGER NOT NULL,
  seed INTEGER NOT NULL,
  is_baseline INTEGER NOT NULL DEFAULT 0,
  baseline_tag TEXT,
  summary_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at DESC);
CREATE TABLE IF NOT EXISTS trials (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  case_hash TEXT NOT NULL,
  repeat_index INTEGER NOT NULL,
  status TEXT NOT NULL,
  session_key TEXT,
  delivered_json TEXT NOT NULL,
  verdict_json TEXT,
  assertions_json TEXT,
  passed INTEGER,
  metrics_json TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_trials_run ON trials(run_id, repeat_index, case_id);
CREATE TABLE IF NOT EXISTS comparisons (
  id TEXT PRIMARY KEY,
  baseline_run_id TEXT NOT NULL,
  candidate_run_id TEXT NOT NULL,
  body_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ab_preferences (
  id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  left_run_id TEXT NOT NULL,
  right_run_id TEXT NOT NULL,
  winner TEXT NOT NULL,
  note TEXT,
  blind INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'human',
  judge_model TEXT,
  position_outcome TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ab_prefs_dataset ON ab_preferences(dataset_id, created_at DESC);
`;

type DbRow = Record<string, unknown>;
const str = (v: unknown): string => String(v);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number => Number(v);

export const hashCase = (datasetId: string, track: EvalTrack, id: string, title: string, tags: string[], body: AgentCaseBody | JudgeCaseBody, labels: AgentLabels | JudgeLabels): string =>
  createHash('sha256').update(JSON.stringify({ datasetId, track, id, title, tags: [...tags].sort(), body, labels })).digest('hex');

const parse = <T>(s: unknown): T | undefined => (typeof s === 'string' && s ? (JSON.parse(s) as T) : undefined);

function toCase(r: DbRow): EvalCase {
  return {
    hash: str(r.hash), id: str(r.id), datasetId: str(r.dataset_id), track: r.track as EvalTrack, title: str(r.title),
    tags: JSON.parse(str(r.tags_json)), body: JSON.parse(str(r.body_json)), labels: JSON.parse(str(r.labels_json)),
    provenance: JSON.parse(str(r.provenance_json)), draft: Boolean(r.draft), createdAt: str(r.created_at),
  };
}

function toRun(r: DbRow): EvalRun {
  return {
    id: str(r.id), track: r.track as EvalTrack, suiteId: optStr(r.suite_id), name: str(r.name), status: r.status as RunStatus,
    gitSha: str(r.git_sha), subject: JSON.parse(str(r.subject_json)), datasetId: str(r.dataset_id),
    datasetVersion: num(r.dataset_version), environment: parse<EnvironmentProfile>(r.environment_json),
    criteria: JSON.parse(str(r.criteria_json)), repeat: num(r.repeat), seed: num(r.seed),
    isBaseline: Boolean(r.is_baseline), baselineTag: optStr(r.baseline_tag),
    summary: parse<RunSummary>(r.summary_json), error: optStr(r.error),
    createdAt: str(r.created_at), startedAt: optStr(r.started_at), finishedAt: optStr(r.finished_at),
  };
}

function toTrial(r: DbRow): EvalTrial {
  return {
    id: str(r.id), runId: str(r.run_id), caseId: str(r.case_id), caseHash: str(r.case_hash), repeatIndex: num(r.repeat_index),
    status: r.status as TrialStatus, sessionKey: optStr(r.session_key), delivered: JSON.parse(str(r.delivered_json)),
    verdict: parse(r.verdict_json) ?? null, assertions: parse(r.assertions_json),
    passed: r.passed === null ? null : Boolean(r.passed), metrics: JSON.parse(str(r.metrics_json)),
    error: optStr(r.error), createdAt: str(r.created_at), startedAt: optStr(r.started_at), finishedAt: optStr(r.finished_at),
  };
}

function toSuite(r: DbRow): Suite {
  const b = JSON.parse(str(r.body_json)) as Omit<Suite, 'id' | 'name' | 'track' | 'baselineRunId' | 'createdAt' | 'updatedAt'>;
  return { id: str(r.id), name: str(r.name), track: r.track as EvalTrack, ...b, baselineRunId: optStr(r.baseline_run_id) ?? null, createdAt: str(r.created_at), updatedAt: str(r.updated_at) };
}

export type NewCaseInput = {
  id?: string;
  datasetId: string;
  track: EvalTrack;
  title: string;
  tags?: string[];
  body: AgentCaseBody | JudgeCaseBody;
  labels?: AgentLabels | JudgeLabels;
  provenance: CaseProvenance;
};

export type NewRunInput = {
  id?: string;
  track: EvalTrack;
  suiteId?: string;
  name: string;
  gitSha: string;
  subject: EvalSubject;
  datasetId: string;
  datasetVersion: number;
  environment?: EnvironmentProfile;
  criteria: EvalCriteria;
  repeat: number;
  seed: number;
};

export type EvalStore = ReturnType<typeof openEvalStore>;

/** Durable SQLite store for datasets, versions, suites, runs, trials, rates, and comparisons. */
export function openEvalStore(dbPath: string, now: () => Date = () => new Date()) {
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  const abCols = new Set((db.prepare('PRAGMA table_info(ab_preferences)').all() as DbRow[]).map((c) => str(c.name)));
  if (!abCols.has('source')) db.exec("ALTER TABLE ab_preferences ADD COLUMN source TEXT NOT NULL DEFAULT 'human'");
  if (!abCols.has('judge_model')) db.exec('ALTER TABLE ab_preferences ADD COLUMN judge_model TEXT');
  if (!abCols.has('position_outcome')) db.exec('ALTER TABLE ab_preferences ADD COLUMN position_outcome TEXT');
  const iso = () => now().toISOString();

  function listRates(): ModelRate[] {
    return (db.prepare('SELECT rates_json, updated_at FROM model_rates ORDER BY model_key').all() as DbRow[]).map((r) => ({ ...JSON.parse(str(r.rates_json)), updatedAt: str(r.updated_at) }));
  }

  function getRate(provider: string, modelId: string): ModelRate | undefined {
    const r = db.prepare('SELECT rates_json, updated_at FROM model_rates WHERE model_key = ?').get(modelKey(provider, modelId)) as DbRow | undefined;
    return r ? { ...JSON.parse(str(r.rates_json)), updatedAt: str(r.updated_at) } : undefined;
  }

  function putRate(rate: ModelRate): ModelRate {
    const at = iso();
    const clean: ModelRate = { ...rate, updatedAt: at };
    db.prepare(`INSERT INTO model_rates (model_key, provider, model_id, rates_json, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(model_key) DO UPDATE SET rates_json = excluded.rates_json, updated_at = excluded.updated_at`)
      .run(modelKey(rate.provider, rate.modelId), rate.provider, rate.modelId, JSON.stringify(clean), at);
    return clean;
  }

  function hydrateDataset(r: DbRow): Dataset {
    const id = str(r.id);
    const ver = num((db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM dataset_versions WHERE dataset_id = ?').get(id) as DbRow).v);
    const drafts = num((db.prepare('SELECT COUNT(*) AS n FROM cases WHERE dataset_id = ? AND draft = 1').get(id) as DbRow).n);
    return { id, name: str(r.name), track: r.track as EvalTrack, description: str(r.description), latestVersion: ver, draftCount: drafts, createdAt: str(r.created_at), updatedAt: str(r.updated_at) };
  }

  function listDatasets(track?: EvalTrack): Dataset[] {
    const rows = track
      ? (db.prepare('SELECT * FROM datasets WHERE track = ? ORDER BY name').all(track) as DbRow[])
      : (db.prepare('SELECT * FROM datasets ORDER BY name').all() as DbRow[]);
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

  function createRun(input: NewRunInput, cases: EvalCase[]): EvalRun {
    const id = input.id ?? `run_${randomUUID().slice(0, 12)}`;
    const at = iso();
    const emptyMetrics: TrialMetrics = { wallMs: 0, queueWaitMs: 0, activeMs: 0, judgeMs: 0, turns: 0, revisions: 0, requestsByModel: {}, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }, estimatedCostUsd: 0 };
    db.exec('BEGIN');
    try {
      db.prepare(`INSERT INTO runs (id, track, suite_id, name, status, git_sha, subject_json, dataset_id, dataset_version, environment_json, criteria_json, repeat, seed, created_at)
        VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.track, input.suiteId ?? null, input.name, input.gitSha, JSON.stringify(input.subject), input.datasetId, input.datasetVersion, input.environment ? JSON.stringify(input.environment) : null, JSON.stringify(input.criteria), input.repeat, input.seed, at);
      const ins = db.prepare(`INSERT INTO trials (id, run_id, case_id, case_hash, repeat_index, status, delivered_json, metrics_json, created_at) VALUES (?, ?, ?, ?, ?, 'queued', '[]', ?, ?)`);
      for (let rep = 0; rep < input.repeat; rep++) {
        for (const c of cases) ins.run(`tr_${randomUUID().slice(0, 12)}`, id, c.id, c.hash, rep, JSON.stringify(emptyMetrics), at);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return getRun(id)!;
  }

  function getRun(id: string): EvalRun | undefined {
    const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as DbRow | undefined;
    return r ? toRun(r) : undefined;
  }

  function listRuns(filter?: { track?: EvalTrack; suiteId?: string; datasetId?: string; baselineOnly?: boolean; limit?: number }): EvalRun[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.track) { where.push('track = ?'); args.push(filter.track); }
    if (filter?.suiteId) { where.push('suite_id = ?'); args.push(filter.suiteId); }
    if (filter?.datasetId) { where.push('dataset_id = ?'); args.push(filter.datasetId); }
    if (filter?.baselineOnly) where.push('is_baseline = 1');
    const sql = `SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
    args.push(filter?.limit ?? 100);
    return (db.prepare(sql).all(...args) as DbRow[]).map(toRun);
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

  const listTrials = (runId: string): EvalTrial[] => (db.prepare('SELECT * FROM trials WHERE run_id = ? ORDER BY repeat_index, case_id').all(runId) as DbRow[]).map(toTrial);
  const getTrial = (trialId: string): EvalTrial | undefined => {
    const r = db.prepare('SELECT * FROM trials WHERE id = ?').get(trialId) as DbRow | undefined;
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
    const rows = db.prepare(`SELECT * FROM runs WHERE status IN (${statuses.map(() => '?').join(', ')}) ORDER BY created_at ASC`).all(...statuses) as DbRow[];
    return rows.map(toRun);
  }

  function nextQueuedTrials(limit: number, runIds?: string[]): EvalTrial[] {
    if (runIds) {
      if (!runIds.length) return [];
      const placeholders = runIds.map(() => '?').join(', ');
      const rows = db.prepare(`SELECT t.* FROM trials t JOIN runs r ON r.id = t.run_id
        WHERE t.status = 'queued' AND r.status IN ('queued', 'running') AND t.run_id IN (${placeholders})
        ORDER BY r.created_at ASC, t.repeat_index ASC, t.case_id ASC LIMIT ?`).all(...runIds, limit) as DbRow[];
      return rows.map(toTrial);
    }
    const rows = db.prepare(`SELECT t.* FROM trials t JOIN runs r ON r.id = t.run_id
      WHERE t.status = 'queued' AND r.status IN ('queued', 'running') ORDER BY r.created_at ASC, t.repeat_index ASC, t.case_id ASC LIMIT ?`).all(limit) as DbRow[];
    return rows.map(toTrial);
  }

  function cancelRun(runId: string): EvalRun | undefined {
    const r = getRun(runId);
    if (!r) return undefined;
    const at = iso();
    db.prepare("UPDATE trials SET status = 'cancelled', finished_at = ? WHERE run_id = ? AND status IN ('queued', 'running')").run(at, runId);
    return updateRun(runId, { status: 'cancelled', finishedAt: at });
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

  const listComparisons = (limit = 50): ComparisonReport[] =>
    (db.prepare('SELECT body_json FROM comparisons ORDER BY created_at DESC LIMIT ?').all(limit) as DbRow[]).map((r) => JSON.parse(str(r.body_json)) as ComparisonReport);

  const toPreference = (r: DbRow): AbPreference => ({
    id: str(r.id), datasetId: str(r.dataset_id), caseId: str(r.case_id),
    leftRunId: str(r.left_run_id), rightRunId: str(r.right_run_id),
    winner: str(r.winner) as AbWinner, note: optStr(r.note), blind: Boolean(r.blind),
    source: (optStr(r.source) as AbSource | undefined) ?? 'human',
    judgeModel: optStr(r.judge_model),
    positionOutcome: optStr(r.position_outcome) as AbPositionOutcome | undefined,
    createdAt: str(r.created_at),
  });

  function savePreference(input: Omit<AbPreference, 'id' | 'createdAt'>): AbPreference {
    const source: AbSource = input.source ?? 'human';
    const pref: AbPreference = { ...input, source, id: `pref_${randomUUID().slice(0, 12)}`, createdAt: now().toISOString() };
    // Upsert by (dataset, case, unordered run pair, source, judgeModel) so human and per-judge LLM votes coexist cleanly.
    db.prepare(`DELETE FROM ab_preferences WHERE dataset_id = ? AND case_id = ?
      AND ((left_run_id = ? AND right_run_id = ?) OR (left_run_id = ? AND right_run_id = ?))
      AND COALESCE(source, 'human') = ? AND COALESCE(judge_model, '') = ?`)
      .run(pref.datasetId, pref.caseId, pref.leftRunId, pref.rightRunId, pref.rightRunId, pref.leftRunId, source, pref.judgeModel ?? '');
    db.prepare('INSERT INTO ab_preferences (id, dataset_id, case_id, left_run_id, right_run_id, winner, note, blind, source, judge_model, position_outcome, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(pref.id, pref.datasetId, pref.caseId, pref.leftRunId, pref.rightRunId, pref.winner, pref.note ?? null, pref.blind ? 1 : 0, source, pref.judgeModel ?? null, pref.positionOutcome ?? null, pref.createdAt);
    return pref;
  }

  function listPreferences(filter: { datasetId?: string; leftRunId?: string; rightRunId?: string } = {}): AbPreference[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.datasetId) { clauses.push('dataset_id = ?'); params.push(filter.datasetId); }
    if (filter.leftRunId && filter.rightRunId) {
      clauses.push('((left_run_id = ? AND right_run_id = ?) OR (left_run_id = ? AND right_run_id = ?))');
      params.push(filter.leftRunId, filter.rightRunId, filter.rightRunId, filter.leftRunId);
    } else if (filter.leftRunId || filter.rightRunId) {
      const id = (filter.leftRunId ?? filter.rightRunId)!;
      clauses.push('(left_run_id = ? OR right_run_id = ?)');
      params.push(id, id);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return (db.prepare(`SELECT * FROM ab_preferences ${where} ORDER BY created_at DESC`).all(...params) as DbRow[]).map(toPreference);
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
    listRates, getRate, putRate,
    listDatasets, getDataset, createDataset, addDraftCase, getCaseByHash, listDraftCases, patchDraftCase, listVersions, getVersionCases, pinVersion,
    putSuite, getSuite, getSuiteByName, listSuites, deleteSuite,
    createRun, getRun, listRuns, listRunsByStatus, updateRun, setBaseline, listTrials, getTrial, updateTrial, resetInterrupted, nextQueuedTrials, cancelRun,
    saveComparison, getComparison, listComparisons, savePreference, listPreferences, referencedBlobs, prunableSessions, importRun, importDatasetVersion,
  };
}
