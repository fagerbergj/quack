import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AgentCaseBody,
  AgentLabels,
  CaseProvenance,
  EnvironmentProfile,
  EvalCase,
  EvalCriteria,
  EvalRun,
  EvalSubject,
  EvalTrack,
  EvalTrial,
  JudgeCaseBody,
  JudgeLabels,
  RunStatus,
  RunSummary,
  Suite,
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
CREATE TABLE IF NOT EXISTS model_rate_history (
  id TEXT PRIMARY KEY,
  model_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  rates_json TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_rate_history_key ON model_rate_history(model_key, effective_from DESC);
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
  matrix_id TEXT,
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
CREATE INDEX IF NOT EXISTS idx_trials_status_run ON trials(status, run_id);
CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_suite_created ON runs(suite_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_dataset_created ON runs(dataset_id, created_at DESC);
CREATE TABLE IF NOT EXISTS comparisons (
  id TEXT PRIMARY KEY,
  baseline_run_id TEXT NOT NULL,
  candidate_run_id TEXT NOT NULL,
  body_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comparisons_created ON comparisons(created_at DESC, id DESC);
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
CREATE TABLE IF NOT EXISTS matrices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  track TEXT NOT NULL,
  suite_id TEXT,
  dataset_id TEXT NOT NULL,
  dataset_version INTEGER NOT NULL,
  run_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_matrices_created ON matrices(created_at DESC);
CREATE TABLE IF NOT EXISTS ab_blind_pairs (
  token TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  left_run_id TEXT NOT NULL,
  right_run_id TEXT NOT NULL,
  position_a_run_id TEXT NOT NULL,
  position_b_run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  voted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ab_blind_pairs_runs ON ab_blind_pairs(left_run_id, right_run_id, case_id);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status INTEGER NOT NULL,
  headers_json TEXT NOT NULL,
  body_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);
CREATE TABLE IF NOT EXISTS arena_skips (
  session_key TEXT NOT NULL,
  pair_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_key, pair_key)
);
CREATE TABLE IF NOT EXISTS taste_profiles (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  suite_id TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL,
  based_on_vote_count INTEGER NOT NULL DEFAULT 0,
  last_synthesized_at TEXT,
  guidance TEXT NOT NULL DEFAULT '',
  traits_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope_type, suite_id, version)
);
CREATE INDEX IF NOT EXISTS idx_taste_profiles_scope ON taste_profiles(scope_type, suite_id, version DESC);
`;

export type DbRow = Record<string, unknown>;
export const str = (v: unknown): string => String(v);
export const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
export const num = (v: unknown): number => Number(v);
export const parse = <T>(s: unknown): T | undefined => (typeof s === 'string' && s ? (JSON.parse(s) as T) : undefined);

export const hashCase = (datasetId: string, track: EvalTrack, id: string, title: string, tags: string[], body: AgentCaseBody | JudgeCaseBody, labels: AgentLabels | JudgeLabels): string =>
  createHash('sha256').update(JSON.stringify({ datasetId, track, id, title, tags: [...tags].sort(), body, labels })).digest('hex');

export function toCase(r: DbRow): EvalCase {
  return {
    hash: str(r.hash), id: str(r.id), datasetId: str(r.dataset_id), track: r.track as EvalTrack, title: str(r.title),
    tags: JSON.parse(str(r.tags_json)), body: JSON.parse(str(r.body_json)), labels: JSON.parse(str(r.labels_json)),
    provenance: JSON.parse(str(r.provenance_json)), draft: Boolean(r.draft), createdAt: str(r.created_at),
  };
}

export function toRun(r: DbRow): EvalRun {
  const matrixId = optStr(r.matrix_id);
  return {
    id: str(r.id), track: r.track as EvalTrack, suiteId: optStr(r.suite_id), ...(matrixId && { matrixId }), name: str(r.name), status: r.status as RunStatus,
    gitSha: str(r.git_sha), subject: JSON.parse(str(r.subject_json)), datasetId: str(r.dataset_id),
    datasetVersion: num(r.dataset_version), environment: parse<EnvironmentProfile>(r.environment_json),
    criteria: JSON.parse(str(r.criteria_json)), repeat: num(r.repeat), seed: num(r.seed),
    isBaseline: Boolean(r.is_baseline), baselineTag: optStr(r.baseline_tag),
    summary: parse<RunSummary>(r.summary_json), error: optStr(r.error),
    createdAt: str(r.created_at), startedAt: optStr(r.started_at), finishedAt: optStr(r.finished_at),
  };
}

export function toTrial(r: DbRow): EvalTrial {
  return {
    id: str(r.id), runId: str(r.run_id), caseId: str(r.case_id), caseHash: str(r.case_hash), repeatIndex: num(r.repeat_index),
    status: r.status as TrialStatus, sessionKey: optStr(r.session_key), delivered: JSON.parse(str(r.delivered_json)),
    verdict: parse(r.verdict_json) ?? null, assertions: parse(r.assertions_json),
    passed: r.passed === null ? null : Boolean(r.passed), metrics: JSON.parse(str(r.metrics_json)),
    error: optStr(r.error), createdAt: str(r.created_at), startedAt: optStr(r.started_at), finishedAt: optStr(r.finished_at),
  };
}

export function toSuite(r: DbRow): Suite {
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
  matrixId?: string;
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

const AB_PREF_MIGRATIONS: ReadonlyArray<[string, string]> = [
  ['source', "TEXT NOT NULL DEFAULT 'human'"],
  ['judge_model', 'TEXT'],
  ['position_outcome', 'TEXT'],
  ['score', 'REAL'],
  ['why', 'TEXT'],
  ['tags_json', 'TEXT'],
  ['modality', 'TEXT'],
  ['artifact_kind', 'TEXT'],
  ['taste_profile_version', 'INTEGER'],
  ['taste_profile_scope', 'TEXT'],
  ['resolver', 'TEXT'],
  ['judge_kind', 'TEXT'],
  ['session_key', 'TEXT'],
];

const BLIND_PAIR_MIGRATIONS: ReadonlyArray<[string, string]> = [
  ['expires_at', 'TEXT'],
  ['session_key', 'TEXT'],
  ['modality', 'TEXT'],
  ['artifact_kind', 'TEXT'],
  ['position_a_trial_id', 'TEXT'],
  ['position_b_trial_id', 'TEXT'],
  ['suite_id', 'TEXT'],
];

function applyColumnMigrations(db: DatabaseSync, table: string, cols: ReadonlyArray<[string, string]>): void {
  const existing = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as DbRow[]).map((c) => str(c.name)));
  for (const [name, def] of cols) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  }
}

export function initEvalDb(db: DatabaseSync): void {
  db.exec(SCHEMA);
  applyColumnMigrations(db, 'ab_preferences', AB_PREF_MIGRATIONS);
  applyColumnMigrations(db, 'ab_blind_pairs', BLIND_PAIR_MIGRATIONS);
  applyColumnMigrations(db, 'runs', [['matrix_id', 'TEXT']]);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_runs_matrix ON runs(matrix_id);
    CREATE INDEX IF NOT EXISTS idx_ab_prefs_source ON ab_preferences(source, created_at DESC);
  `);
  db.exec(`INSERT OR IGNORE INTO model_rate_history (id, model_key, provider, model_id, rates_json, effective_from, created_at)
    SELECT 'mig_' || model_key || '_' || updated_at, model_key, provider, model_id, rates_json, updated_at, updated_at
    FROM model_rates WHERE model_key NOT IN (SELECT DISTINCT model_key FROM model_rate_history)`);
}
