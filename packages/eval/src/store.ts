import { randomUUID } from 'node:crypto';
import { openSqlite, prepareCache, withTransaction } from '@quack/sdk';
import { blobRefsInBody } from './blobs.ts';
import { modelKey } from './rates.ts';
import { hashCase, initEvalDb, num, optStr, str, toCase, toRun, toSuite, toTrial, type DbRow, type NewCaseInput, type NewRunInput } from './store-schema.ts';
import type {
  AbPositionOutcome, AbPreference, AbSource, AbWinner, AgentCaseBody, AgentLabels, ArtifactKind,
  ComparisonReport, Dataset, DatasetVersion, EvalCase, EvalMatrix, EvalRun, EvalTrack, EvalTrial,
  IdempotencyRecord, JudgeCaseBody, JudgeKind, JudgeLabels, Modality, ModelRate, PageCursor,
  RunProgress, RunStatus, RunSummary, Suite, TasteProfileScope, TasteScopeType, TasteTrait,
  TrialMetrics, TrialStatus, VerdictPositionOutcome,
} from './types.ts';

export { hashCase, type NewCaseInput, type NewRunInput };
export type BlindPairRecord = {
  token: string; datasetId: string; caseId: string; leftRunId: string; rightRunId: string;
  positionARunId: string; positionBRunId: string; positionATrialId?: string; positionBTrialId?: string;
  suiteId?: string; sessionKey?: string; modality?: Modality; artifactKind?: ArtifactKind;
  expiresAt?: string; createdAt: string; votedAt?: string;
};
export type StoredTasteProfileRow = {
  id: string; scope: TasteProfileScope; version: number; basedOnVoteCount: number;
  lastSynthesizedAt: string | null; guidance: string; traits: TasteTrait[]; dismissedTexts: string[]; createdAt: string; updatedAt: string;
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

const toBoolCol = (v: boolean | null) => (v === null ? null : v ? 1 : 0);
const toJsonCol = (v: unknown) => (v ? JSON.stringify(v) : null);
const scopeSuiteCol = (scope: TasteProfileScope) => (scope.type === 'suite' ? (scope.suiteId ?? '') : '');
const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

function toBlindPair(r: DbRow): BlindPairRecord {
  return {
    token: str(r.token), datasetId: str(r.dataset_id), caseId: str(r.case_id), leftRunId: str(r.left_run_id),
    rightRunId: str(r.right_run_id), positionARunId: str(r.position_a_run_id), positionBRunId: str(r.position_b_run_id),
    positionATrialId: optStr(r.position_a_trial_id), positionBTrialId: optStr(r.position_b_trial_id),
    suiteId: optStr(r.suite_id), sessionKey: optStr(r.session_key), modality: optStr(r.modality) as Modality | undefined,
    artifactKind: optStr(r.artifact_kind) as ArtifactKind | undefined, expiresAt: optStr(r.expires_at),
    createdAt: str(r.created_at), votedAt: optStr(r.voted_at),
  };
}

function toTasteProfileRow(r: DbRow): StoredTasteProfileRow {
  const scopeType = str(r.scope_type) as TasteScopeType;
  return {
    id: str(r.id), scope: { type: scopeType, suiteId: scopeType === 'suite' ? str(r.suite_id) : null },
    version: num(r.version), basedOnVoteCount: num(r.based_on_vote_count),
    lastSynthesizedAt: optStr(r.last_synthesized_at) ?? null, guidance: str(r.guidance),
    traits: JSON.parse(str(r.traits_json)) as TasteTrait[],
    dismissedTexts: r.dismissed_json ? (JSON.parse(str(r.dismissed_json)) as string[]) : [],
    createdAt: str(r.created_at), updatedAt: str(r.updated_at),
  };
}

function toPreference(r: DbRow): AbPreference {
  const note = optStr(r.note);
  const rawTags = optStr(r.tags_json);
  return {
    id: str(r.id), datasetId: str(r.dataset_id), caseId: str(r.case_id), leftRunId: str(r.left_run_id), rightRunId: str(r.right_run_id),
    winner: str(r.winner) as AbWinner, score: typeof r.score === 'number' ? r.score : null,
    why: optStr(r.why) ?? note ?? null, ...(note && { note }), tags: rawTags ? (JSON.parse(rawTags) as string[]) : [],
    blind: Boolean(r.blind), source: (optStr(r.source) as AbSource | undefined) ?? 'human', judgeModel: optStr(r.judge_model),
    judgeKind: (optStr(r.judge_kind) as JudgeKind | undefined) ?? null,
    positionOutcome: optStr(r.position_outcome) as AbPositionOutcome | VerdictPositionOutcome | undefined,
    modality: optStr(r.modality) as Modality | undefined, artifactKind: optStr(r.artifact_kind) as ArtifactKind | undefined,
    tasteProfileVersion: typeof r.taste_profile_version === 'number' ? r.taste_profile_version : null,
    tasteProfileScope: (optStr(r.taste_profile_scope) as TasteScopeType | undefined) ?? null,
    resolver: optStr(r.resolver) ?? null, sessionKey: optStr(r.session_key) ?? null, createdAt: str(r.created_at),
  };
}

function buildPreferenceRecord(input: Omit<AbPreference, 'id' | 'createdAt'>, id: string, createdAt: string): AbPreference {
  const why = input.why ?? input.note ?? null;
  return {
    ...input, id, createdAt, source: input.source ?? 'human', why, ...(why ? { note: input.note ?? why } : {}), tags: input.tags ?? [],
    score: input.score ?? null, judgeKind: input.judgeKind ?? null, tasteProfileVersion: input.tasteProfileVersion ?? null,
    tasteProfileScope: input.tasteProfileScope ?? null, resolver: input.resolver ?? null, sessionKey: input.sessionKey ?? null,
  };
}

/** Durable SQLite store for datasets, versions, suites, runs, trials, rates, and comparisons. */
export function openEvalStore(dbPath: string, now: () => Date = () => new Date()) {
  const db = openSqlite(dbPath);
  initEvalDb(db);
  const stmt = prepareCache(db);
  const tx = <T>(fn: () => T) => withTransaction(db, fn);
  const iso = () => now().toISOString();

  function hydrateDataset(r: DbRow): Dataset {
    const id = str(r.id);
    const ver = num((stmt('SELECT COALESCE(MAX(version), 0) AS v FROM dataset_versions WHERE dataset_id = ?').get(id) as DbRow).v);
    const drafts = num((stmt('SELECT COUNT(*) AS n FROM cases WHERE dataset_id = ? AND draft = 1').get(id) as DbRow).n);
    return { id, name: str(r.name), track: r.track as EvalTrack, description: str(r.description), latestVersion: ver, draftCount: drafts, createdAt: str(r.created_at), updatedAt: str(r.updated_at) };
  }

  const getDataset = (idOrName: string): Dataset | undefined => {
    const r = stmt('SELECT * FROM datasets WHERE id = ? OR name = ?').get(idOrName, idOrName) as DbRow | undefined;
    return r ? hydrateDataset(r) : undefined;
  };
  const getCaseByHash = (hash: string): EvalCase | undefined => {
    const r = stmt('SELECT * FROM cases WHERE hash = ?').get(hash) as DbRow | undefined;
    return r ? toCase(r) : undefined;
  };
  const listDraftCases = (datasetId: string): EvalCase[] =>
    (stmt('SELECT * FROM cases WHERE dataset_id = ? AND draft = 1 ORDER BY created_at ASC').all(datasetId) as DbRow[]).map(toCase);
  const getVersionCases = (datasetId: string, version: number): EvalCase[] =>
    (stmt('SELECT c.* FROM dataset_version_cases vc JOIN cases c ON c.hash = vc.case_hash WHERE vc.dataset_id = ? AND vc.version = ? ORDER BY vc.seq').all(datasetId, version) as DbRow[]).map(toCase);

  function addDraftCase(input: NewCaseInput): EvalCase {
    const id = input.id ?? `case_${randomUUID().slice(0, 10)}`;
    const tags = [...new Set(input.tags ?? [])].sort();
    const labels = input.labels ?? {};
    const hash = hashCase(input.datasetId, input.track, id, input.title, tags, input.body, labels);
    const at = iso();
    stmt('INSERT OR REPLACE INTO cases (hash, id, dataset_id, track, title, tags_json, body_json, labels_json, provenance_json, draft, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)')
      .run(hash, id, input.datasetId, input.track, input.title, JSON.stringify(tags), JSON.stringify(input.body), JSON.stringify(labels), JSON.stringify(input.provenance), at);
    stmt('UPDATE datasets SET updated_at = ? WHERE id = ?').run(at, input.datasetId);
    return getCaseByHash(hash)!;
  }

  const getSuite = (id: string): Suite | undefined => { const r = stmt('SELECT * FROM suites WHERE id = ?').get(id) as DbRow | undefined; return r ? toSuite(r) : undefined; };
  const getSuiteByName = (name: string): Suite | undefined => { const r = stmt('SELECT * FROM suites WHERE name = ?').get(name) as DbRow | undefined; return r ? toSuite(r) : undefined; };

  function insertRunAndTrials(input: NewRunInput, cases: EvalCase[], at: string): string {
    const id = input.id ?? `run_${randomUUID().slice(0, 12)}`;
    stmt('INSERT INTO runs (id, track, suite_id, matrix_id, name, status, git_sha, subject_json, dataset_id, dataset_version, environment_json, criteria_json, repeat, seed, created_at) VALUES (?, ?, ?, ?, ?, \'queued\', ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.track, input.suiteId ?? null, input.matrixId ?? null, input.name, input.gitSha, JSON.stringify(input.subject), input.datasetId, input.datasetVersion, toJsonCol(input.environment), JSON.stringify(input.criteria), input.repeat, input.seed, at);
    const ins = stmt("INSERT INTO trials (id, run_id, case_id, case_hash, repeat_index, status, delivered_json, metrics_json, created_at) VALUES (?, ?, ?, ?, ?, 'queued', '[]', ?, ?)");
    const metricsJson = JSON.stringify(EMPTY_METRICS);
    for (let rep = 0; rep < input.repeat; rep++) {
      for (const c of cases) ins.run(`tr_${randomUUID().slice(0, 12)}`, id, c.id, c.hash, rep, metricsJson, at);
    }
    return id;
  }

  function trialProgressByRun(runIds: string[]): Map<string, RunProgress> {
    const out = new Map<string, RunProgress>();
    if (!runIds.length) return out;
    const rows = stmt(`SELECT run_id, COUNT(*) AS total, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, SUM(CASE WHEN status = 'completed' AND passed = 1 THEN 1 ELSE 0 END) AS passed,
      SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running FROM trials WHERE run_id IN (${runIds.map(() => '?').join(', ')}) GROUP BY run_id`).all(...runIds) as DbRow[];
    for (const r of rows) {
      out.set(str(r.run_id), { totalTrials: num(r.total), completedTrials: num(r.completed), failedTrials: num(r.failed), passedTrials: num(r.passed), runningTrials: num(r.running) });
    }
    return out;
  }

  function getRun(id: string): EvalRun | undefined {
    const r = stmt('SELECT * FROM runs WHERE id = ?').get(id) as DbRow | undefined;
    if (!r) return undefined;
    const run = toRun(r);
    if (run.status !== 'queued' && run.status !== 'running') return run;
    const progress = trialProgressByRun([run.id]).get(run.id);
    return progress ? { ...run, progress } : run;
  }

  function updateRun(id: string, patch: { status?: RunStatus; summary?: RunSummary; error?: string | null; startedAt?: string; finishedAt?: string }): EvalRun | undefined {
    const r = getRun(id);
    if (!r) return undefined;
    stmt('UPDATE runs SET status = ?, summary_json = ?, error = ?, started_at = ?, finished_at = ? WHERE id = ?')
      .run(patch.status ?? r.status, toJsonCol(patch.summary ?? r.summary), patch.error === undefined ? (r.error ?? null) : patch.error, patch.startedAt ?? r.startedAt ?? null, patch.finishedAt ?? r.finishedAt ?? null, id);
    return getRun(id);
  }

  const getTrial = (trialId: string): EvalTrial | undefined => { const r = stmt('SELECT * FROM trials WHERE id = ?').get(trialId) as DbRow | undefined; return r ? toTrial(r) : undefined; };

  function hydrateMatrix(row: DbRow): EvalMatrix {
    const runs = (JSON.parse(str(row.run_ids_json)) as string[]).map(getRun).filter((r): r is EvalRun => Boolean(r));
    return {
      matrixId: str(row.id), name: str(row.name), track: row.track as EvalTrack, suiteId: optStr(row.suite_id),
      datasetId: str(row.dataset_id), datasetVersion: num(row.dataset_version), status: deriveMatrixStatus(runs), runs, createdAt: str(row.created_at),
    };
  }
  const getMatrix = (id: string): EvalMatrix | undefined => { const r = stmt('SELECT * FROM matrices WHERE id = ?').get(id) as DbRow | undefined; return r ? hydrateMatrix(r) : undefined; };

  const getTasteProfileVersion = (scope: TasteProfileScope, version: number): StoredTasteProfileRow | undefined => {
    const r = stmt('SELECT * FROM taste_profiles WHERE scope_type = ? AND suite_id = ? AND version = ?').get(scope.type, scopeSuiteCol(scope), version) as DbRow | undefined;
    return r ? toTasteProfileRow(r) : undefined;
  };

  return {
    close: () => db.close(),
    listRates: (): ModelRate[] => (stmt('SELECT rates_json, updated_at FROM model_rates ORDER BY model_key').all() as DbRow[]).map(hydrateRateRow),
    getRate: (provider: string, modelId: string): ModelRate | undefined => {
      const r = stmt('SELECT rates_json, updated_at FROM model_rates WHERE model_key = ?').get(modelKey(provider, modelId)) as DbRow | undefined;
      return r ? hydrateRateRow(r) : undefined;
    },
    listRateHistory: (provider?: string, modelId?: string): ModelRate[] => {
      const rows = provider && modelId
        ? stmt('SELECT rates_json, effective_from, created_at FROM model_rate_history WHERE model_key = ? ORDER BY effective_from DESC, rowid DESC').all(modelKey(provider, modelId))
        : stmt('SELECT rates_json, effective_from, created_at FROM model_rate_history ORDER BY effective_from DESC, rowid DESC').all();
      return (rows as DbRow[]).map(hydrateRateRow);
    },
    getRateAt: (provider: string, modelId: string, atIso: string): ModelRate | undefined => {
      const r = stmt('SELECT rates_json, effective_from, created_at FROM model_rate_history WHERE model_key = ? AND effective_from <= ? ORDER BY effective_from DESC, rowid DESC LIMIT 1').get(modelKey(provider, modelId), atIso) as DbRow | undefined;
      return r ? hydrateRateRow(r) : undefined;
    },
    putRate(rate: ModelRate): ModelRate {
      const at = iso();
      const effectiveFrom = rate.effectiveFrom ?? at;
      const key = modelKey(rate.provider, rate.modelId);
      const clean: ModelRate = { ...rate, effectiveFrom, updatedAt: at };
      return tx(() => {
        stmt('INSERT INTO model_rate_history (id, model_key, provider, model_id, rates_json, effective_from, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(`rate_${randomUUID().slice(0, 12)}`, key, rate.provider, rate.modelId, JSON.stringify(clean), effectiveFrom, at);
        const latestRate = hydrateRateRow(stmt('SELECT rates_json, effective_from, created_at FROM model_rate_history WHERE model_key = ? ORDER BY effective_from DESC, rowid DESC LIMIT 1').get(key) as DbRow);
        stmt('INSERT INTO model_rates (model_key, provider, model_id, rates_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(model_key) DO UPDATE SET rates_json = excluded.rates_json, updated_at = excluded.updated_at')
          .run(key, rate.provider, rate.modelId, JSON.stringify(latestRate), latestRate.updatedAt ?? at);
        return latestRate;
      });
    },
    listDatasets(track?: EvalTrack, page?: { limit?: number; cursor?: PageCursor }): Dataset[] {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (track) { clauses.push('track = ?'); params.push(track); }
      pushKeyset('name', 'ASC', page?.cursor, clauses, params);
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      if (page?.limit !== undefined) params.push(page.limit);
      return (stmt(`SELECT * FROM datasets ${where} ORDER BY name ASC, id ASC${page?.limit !== undefined ? ' LIMIT ?' : ''}`).all(...params) as DbRow[]).map(hydrateDataset);
    },
    getDataset,
    createDataset(input: { id?: string; name: string; track: EvalTrack; description?: string }): Dataset {
      const [id, at] = [input.id ?? `ds_${randomUUID().slice(0, 12)}`, iso()];
      stmt('INSERT INTO datasets (id, name, track, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, input.name, input.track, input.description ?? '', at, at);
      return getDataset(id)!;
    },
    addDraftCase, getCaseByHash, listDraftCases,
    patchDraftCase(hash: string, patch: { title?: string; tags?: string[]; labels?: AgentLabels | JudgeLabels; body?: AgentCaseBody | JudgeCaseBody }): EvalCase | undefined {
      const ex = getCaseByHash(hash);
      if (!ex) return undefined;
      const created = addDraftCase({ id: ex.id, datasetId: ex.datasetId, track: ex.track, title: patch.title ?? ex.title, tags: patch.tags ?? ex.tags, body: patch.body ?? ex.body, labels: patch.labels ?? ex.labels, provenance: ex.provenance });
      if (ex.draft && created.hash !== hash) stmt('DELETE FROM cases WHERE hash = ? AND draft = 1').run(hash);
      return created;
    },
    listVersions: (datasetId: string): DatasetVersion[] =>
      (stmt('SELECT * FROM dataset_versions WHERE dataset_id = ? ORDER BY version DESC').all(datasetId) as DbRow[]).map((r) => ({
        datasetId: str(r.dataset_id), version: num(r.version), note: str(r.note), createdAt: str(r.created_at),
        caseHashes: (stmt('SELECT case_hash FROM dataset_version_cases WHERE dataset_id = ? AND version = ? ORDER BY seq').all(datasetId, num(r.version)) as DbRow[]).map((x) => str(x.case_hash)),
      })),
    getVersionCases,
    pinVersion(datasetId: string, note = '', explicitHashes?: string[]): DatasetVersion {
      const ds = getDataset(datasetId);
      if (!ds) throw new Error(`no such dataset: ${datasetId}`);
      let hashes = explicitHashes;
      if (!hashes) {
        const byId = new Map<string, string>();
        for (const c of ds.latestVersion > 0 ? getVersionCases(datasetId, ds.latestVersion) : []) byId.set(c.id, c.hash);
        for (const c of listDraftCases(datasetId)) byId.set(c.id, c.hash);
        hashes = [...byId.values()];
      }
      if (!hashes.length) throw new Error('cannot pin an empty dataset version');
      const [version, at] = [ds.latestVersion + 1, iso()];
      tx(() => {
        stmt('INSERT INTO dataset_versions (dataset_id, version, note, created_at) VALUES (?, ?, ?, ?)').run(datasetId, version, note, at);
        const ins = stmt('INSERT INTO dataset_version_cases (dataset_id, version, seq, case_hash) VALUES (?, ?, ?, ?)');
        hashes.forEach((h, i) => ins.run(datasetId, version, i, h));
        db.prepare(`UPDATE cases SET draft = 0 WHERE dataset_id = ? AND hash IN (${hashes.map(() => '?').join(',')})`).run(datasetId, ...hashes);
        stmt('UPDATE datasets SET updated_at = ? WHERE id = ?').run(at, datasetId);
      });
      return { datasetId, version, note, caseHashes: hashes, createdAt: at };
    },
    putSuite(input: Omit<Suite, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Suite {
      const existing = input.id ? getSuite(input.id) : getSuiteByName(input.name);
      const [id, at] = [existing?.id ?? input.id ?? `suite_${randomUUID().slice(0, 10)}`, iso()];
      const body = { datasetId: input.datasetId, datasetVersion: input.datasetVersion, environment: input.environment, criteria: input.criteria, defaultRepeat: input.defaultRepeat };
      stmt(`INSERT INTO suites (id, name, track, body_json, baseline_run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, track = excluded.track, body_json = excluded.body_json, baseline_run_id = excluded.baseline_run_id, updated_at = excluded.updated_at`)
        .run(id, input.name, input.track, JSON.stringify(body), input.baselineRunId ?? null, existing?.createdAt ?? at, at);
      return getSuite(id)!;
    },
    getSuite, getSuiteByName,
    listSuites: (): Suite[] => (stmt('SELECT * FROM suites ORDER BY name').all() as DbRow[]).map(toSuite),
    deleteSuite: (id: string): boolean => stmt('DELETE FROM suites WHERE id = ?').run(id).changes > 0,
    createRun: (input: NewRunInput, cases: EvalCase[]): EvalRun => getRun(tx(() => insertRunAndTrials(input, cases, iso())))!,
    getRun,
    listRuns(filter?: { track?: EvalTrack; suiteId?: string; datasetId?: string; baselineOnly?: boolean; limit?: number; cursor?: PageCursor }): EvalRun[] {
      const where: string[] = [];
      const args: Array<string | number> = [];
      if (filter?.track) { where.push('track = ?'); args.push(filter.track); }
      if (filter?.suiteId) { where.push('suite_id = ?'); args.push(filter.suiteId); }
      if (filter?.datasetId) { where.push('dataset_id = ?'); args.push(filter.datasetId); }
      if (filter?.baselineOnly) where.push('is_baseline = 1');
      pushKeyset('created_at', 'DESC', filter?.cursor, where, args);
      const runs = (stmt(`SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...args, filter?.limit ?? 100) as DbRow[]).map(toRun);
      const activeIds = runs.filter((r) => r.status === 'queued' || r.status === 'running').map((r) => r.id);
      if (!activeIds.length) return runs;
      const prog = trialProgressByRun(activeIds);
      return runs.map((r) => (prog.has(r.id) ? { ...r, progress: prog.get(r.id) } : r));
    },
    listRunsByStatus: (statuses: RunStatus[]): EvalRun[] =>
      statuses.length ? (db.prepare(`SELECT * FROM runs WHERE status IN (${statuses.map(() => '?').join(', ')}) ORDER BY created_at ASC, rowid ASC`).all(...statuses) as DbRow[]).map(toRun) : [],
    updateRun,
    setBaseline(runId: string, isBaseline: boolean, tag?: string): EvalRun | undefined {
      const r = getRun(runId);
      if (!r) return undefined;
      stmt('UPDATE runs SET is_baseline = ?, baseline_tag = ? WHERE id = ?').run(isBaseline ? 1 : 0, isBaseline ? (tag ?? r.baselineTag ?? null) : null, runId);
      if (isBaseline && r.suiteId) stmt('UPDATE suites SET baseline_run_id = ?, updated_at = ? WHERE id = ?').run(runId, iso(), r.suiteId);
      return getRun(runId);
    },
    listTrials: (runId: string): EvalTrial[] => (stmt('SELECT * FROM trials WHERE run_id = ? ORDER BY repeat_index, case_id').all(runId) as DbRow[]).map(toTrial),
    listTrialSummariesByRuns(runIds: readonly string[]): Map<string, EvalTrial[]> {
      const out = new Map<string, EvalTrial[]>(runIds.map((id) => [id, []]));
      for (let i = 0; i < runIds.length; i += 400) {
        const slice = runIds.slice(i, i + 400);
        const rows = db.prepare(`SELECT id, run_id, case_id, case_hash, repeat_index, status, session_key, verdict_json, assertions_json, passed, metrics_json, error, started_at, finished_at
          FROM trials WHERE run_id IN (${slice.map(() => '?').join(', ')}) ORDER BY run_id, repeat_index, case_id`).all(...slice) as DbRow[];
        for (const r of rows) { const trial = toTrial({ ...r, delivered_json: '[]' }); out.get(trial.runId)!.push(trial); }
      }
      return out;
    },
    listDatasetLatestVersions: (): Map<string, number> =>
      new Map((stmt('SELECT d.id, COALESCE(MAX(v.version), 0) AS v FROM datasets d LEFT JOIN dataset_versions v ON v.dataset_id = d.id GROUP BY d.id').all() as DbRow[]).map((r) => [str(r.id), num(r.v)])),
    getTrial,
    updateTrial(id: string, patch: { status?: TrialStatus; sessionKey?: string; delivered?: unknown[]; verdict?: unknown; assertions?: unknown; passed?: boolean | null; metrics?: TrialMetrics; error?: string | null; startedAt?: string; finishedAt?: string }): EvalTrial | undefined {
      const t = getTrial(id);
      if (!t) return undefined;
      const n = { ...t, ...patch, error: patch.error === undefined ? t.error : patch.error };
      stmt('UPDATE trials SET status = ?, session_key = ?, delivered_json = ?, verdict_json = ?, assertions_json = ?, passed = ?, metrics_json = ?, error = ?, started_at = ?, finished_at = ? WHERE id = ?')
        .run(n.status, n.sessionKey ?? null, JSON.stringify(n.delivered), toJsonCol(n.verdict), toJsonCol(n.assertions), toBoolCol(n.passed), JSON.stringify(n.metrics), n.error ?? null, n.startedAt ?? null, n.finishedAt ?? null, id);
      return getTrial(id);
    },
    resetInterrupted(): number {
      const trials = stmt("UPDATE trials SET status = 'queued', started_at = NULL WHERE status = 'running'").run().changes;
      stmt("UPDATE runs SET status = 'queued' WHERE status = 'running'").run();
      return Number(trials);
    },
    nextQueuedTrials(limit: number, runIds?: string[]): EvalTrial[] {
      if (runIds && !runIds.length) return [];
      const rows = runIds
        ? db.prepare(`SELECT t.* FROM trials t JOIN runs r ON r.id = t.run_id WHERE t.status = 'queued' AND r.status IN ('queued', 'running') AND t.run_id IN (${runIds.map(() => '?').join(', ')}) ORDER BY r.created_at ASC, r.rowid ASC, t.repeat_index ASC, t.case_id ASC LIMIT ?`).all(...runIds, limit)
        : stmt("SELECT t.* FROM trials t JOIN runs r ON r.id = t.run_id WHERE t.status = 'queued' AND r.status IN ('queued', 'running') ORDER BY r.created_at ASC, r.rowid ASC, t.repeat_index ASC, t.case_id ASC LIMIT ?").all(limit);
      return (rows as DbRow[]).map(toTrial);
    },
    cancelRun(runId: string): EvalRun | undefined {
      const r = getRun(runId);
      if (!r || TERMINAL_STATUSES.has(r.status)) return r;
      const at = iso();
      stmt("UPDATE trials SET status = 'cancelled', finished_at = ? WHERE run_id = ? AND status IN ('queued', 'running')").run(at, runId);
      return updateRun(runId, { status: 'cancelled', finishedAt: at });
    },
    deleteRun(runId: string): { deleted: boolean; sessionKeys: string[] } {
      return tx(() => {
        if (!stmt('SELECT 1 FROM runs WHERE id = ?').get(runId)) return { deleted: false, sessionKeys: [] };
        const sessionKeys = (stmt('SELECT DISTINCT session_key FROM trials WHERE run_id = ? AND session_key IS NOT NULL').all(runId) as DbRow[]).map((r) => str(r.session_key));
        stmt('DELETE FROM trials WHERE run_id = ?').run(runId);
        stmt('DELETE FROM comparisons WHERE baseline_run_id = ? OR candidate_run_id = ?').run(runId, runId);
        stmt('DELETE FROM ab_preferences WHERE left_run_id = ? OR right_run_id = ?').run(runId, runId);
        stmt('DELETE FROM ab_blind_pairs WHERE left_run_id = ? OR right_run_id = ? OR position_a_run_id = ? OR position_b_run_id = ?').run(runId, runId, runId, runId);
        stmt('UPDATE suites SET baseline_run_id = NULL, updated_at = ? WHERE baseline_run_id = ?').run(iso(), runId);
        for (const row of stmt('SELECT id, run_ids_json FROM matrices').all() as DbRow[]) {
          const ids = JSON.parse(str(row.run_ids_json)) as string[];
          if (!ids.includes(runId)) continue;
          const next = ids.filter((id) => id !== runId);
          if (next.length === 0) stmt('DELETE FROM matrices WHERE id = ?').run(str(row.id));
          else stmt('UPDATE matrices SET run_ids_json = ? WHERE id = ?').run(JSON.stringify(next), str(row.id));
        }
        const deleted = stmt('DELETE FROM runs WHERE id = ?').run(runId).changes > 0;
        return { deleted, sessionKeys };
      });
    },
    createMatrix(meta: { name: string; track: EvalTrack; suiteId?: string; datasetId: string; datasetVersion: number }, arms: Array<{ input: NewRunInput; cases: EvalCase[] }>): EvalMatrix {
      const [matrixId, at] = [`mat_${randomUUID().slice(0, 12)}`, iso()];
      tx(() => {
        const runIds = arms.map((arm) => insertRunAndTrials({ ...arm.input, matrixId }, arm.cases, at));
        stmt('INSERT INTO matrices (id, name, track, suite_id, dataset_id, dataset_version, run_ids_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(matrixId, meta.name, meta.track, meta.suiteId ?? null, meta.datasetId, meta.datasetVersion, JSON.stringify(runIds), at);
      });
      return getMatrix(matrixId)!;
    },
    getMatrix,
    listMatrices: (limit = 50): EvalMatrix[] => (stmt('SELECT * FROM matrices ORDER BY created_at DESC LIMIT ?').all(limit) as DbRow[]).map(hydrateMatrix),
    cancelMatrix(id: string): { matrix: EvalMatrix; cancelledRunIds: string[] } | undefined {
      const row = stmt('SELECT * FROM matrices WHERE id = ?').get(id) as DbRow | undefined;
      if (!row) return undefined;
      const at = iso();
      const cancelledRunIds = tx(() => {
        const cancelTrials = stmt("UPDATE trials SET status = 'cancelled', finished_at = ? WHERE run_id = ? AND status IN ('queued', 'running')");
        const cancelRunRow = stmt("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status IN ('queued', 'running')");
        return (JSON.parse(str(row.run_ids_json)) as string[]).filter((runId) => {
          if (cancelRunRow.run(at, runId).changes <= 0) return false;
          cancelTrials.run(at, runId);
          return true;
        });
      });
      return { matrix: getMatrix(id)!, cancelledRunIds };
    },
    createBlindPair(input: Omit<BlindPairRecord, 'createdAt' | 'votedAt'>): BlindPairRecord {
      const at = iso();
      stmt('INSERT INTO ab_blind_pairs (token, dataset_id, case_id, left_run_id, right_run_id, position_a_run_id, position_b_run_id, position_a_trial_id, position_b_trial_id, suite_id, session_key, modality, artifact_kind, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(input.token, input.datasetId, input.caseId, input.leftRunId, input.rightRunId, input.positionARunId, input.positionBRunId, input.positionATrialId ?? null, input.positionBTrialId ?? null, input.suiteId ?? null, input.sessionKey ?? null, input.modality ?? null, input.artifactKind ?? null, input.expiresAt ?? null, at);
      return { ...input, createdAt: at };
    },
    getBlindPair: (token: string): BlindPairRecord | undefined => { const r = stmt('SELECT * FROM ab_blind_pairs WHERE token = ?').get(token) as DbRow | undefined; return r ? toBlindPair(r) : undefined; },
    markBlindPairVoted: (token: string): boolean => stmt('UPDATE ab_blind_pairs SET voted_at = ? WHERE token = ? AND voted_at IS NULL').run(iso(), token).changes > 0,
    addArenaSkip: (sessionKey: string, pairKey: string) => void stmt('INSERT OR REPLACE INTO arena_skips (session_key, pair_key, created_at) VALUES (?, ?, ?)').run(sessionKey, pairKey, iso()),
    listArenaSkips: (sessionKey: string): Set<string> => new Set((stmt('SELECT pair_key FROM arena_skips WHERE session_key = ?').all(sessionKey) as DbRow[]).map((r) => str(r.pair_key))),
    getLatestTasteProfile: (scope: TasteProfileScope): StoredTasteProfileRow | undefined => {
      const r = stmt('SELECT * FROM taste_profiles WHERE scope_type = ? AND suite_id = ? ORDER BY version DESC LIMIT 1').get(scope.type, scopeSuiteCol(scope)) as DbRow | undefined;
      return r ? toTasteProfileRow(r) : undefined;
    },
    getTasteProfileVersion,
    listAllLatestTasteProfiles: (): StoredTasteProfileRow[] =>
      (stmt(`SELECT tp.* FROM taste_profiles tp INNER JOIN (SELECT scope_type, suite_id, MAX(version) AS mv FROM taste_profiles GROUP BY scope_type, suite_id) latest
        ON tp.scope_type = latest.scope_type AND tp.suite_id = latest.suite_id AND tp.version = latest.mv ORDER BY tp.scope_type ASC, tp.suite_id ASC`).all() as DbRow[]).map(toTasteProfileRow),
    listTasteProfileVersions(scope: TasteProfileScope, page?: { limit?: number; cursor?: PageCursor }): StoredTasteProfileRow[] {
      const clauses = ['scope_type = ?', 'suite_id = ?'];
      const params: Array<string | number> = [scope.type, scopeSuiteCol(scope)];
      if (page?.cursor) { const cv = Number(page.cursor.k); clauses.push('(version < ? OR (version = ? AND id < ?))'); params.push(cv, cv, page.cursor.id); }
      if (page?.limit !== undefined) params.push(page.limit);
      return (stmt(`SELECT * FROM taste_profiles WHERE ${clauses.join(' AND ')} ORDER BY version DESC, id DESC${page?.limit !== undefined ? ' LIMIT ?' : ''}`).all(...params) as DbRow[]).map(toTasteProfileRow);
    },
    saveTasteProfileVersion(input: Omit<StoredTasteProfileRow, 'id' | 'createdAt' | 'updatedAt' | 'dismissedTexts'> & { id?: string; dismissedTexts?: string[] }): StoredTasteProfileRow {
      const at = iso();
      stmt('INSERT INTO taste_profiles (id, scope_type, suite_id, version, based_on_vote_count, last_synthesized_at, guidance, traits_json, dismissed_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(input.id ?? `tp_${randomUUID().slice(0, 12)}`, input.scope.type, scopeSuiteCol(input.scope), input.version, input.basedOnVoteCount, input.lastSynthesizedAt, input.guidance, JSON.stringify(input.traits), JSON.stringify(input.dismissedTexts ?? []), at, at);
      return getTasteProfileVersion(input.scope, input.version)!;
    },
    saveComparison: (report: ComparisonReport): ComparisonReport => {
      stmt('INSERT OR REPLACE INTO comparisons (id, baseline_run_id, candidate_run_id, body_json, created_at) VALUES (?, ?, ?, ?, ?)').run(report.id, report.baselineRunId, report.candidateRunId, JSON.stringify(report), report.createdAt);
      return report;
    },
    getComparison: (id: string): ComparisonReport | undefined => { const r = stmt('SELECT body_json FROM comparisons WHERE id = ?').get(id) as DbRow | undefined; return r ? (JSON.parse(str(r.body_json)) as ComparisonReport) : undefined; },
    listComparisons(limit = 50, cursor?: PageCursor): ComparisonReport[] {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      pushKeyset('created_at', 'DESC', cursor, clauses, params);
      return (stmt(`SELECT body_json FROM comparisons ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params, limit) as DbRow[]).map((r) => JSON.parse(str(r.body_json)) as ComparisonReport);
    },
    savePreference(input: Omit<AbPreference, 'id' | 'createdAt'>): AbPreference {
      const pref = buildPreferenceRecord(input, `pref_${randomUUID().slice(0, 12)}`, iso());
      // Keep baseline (no taste profile) and taste-aligned judge votes distinct for with/without comparison.
      stmt(`DELETE FROM ab_preferences WHERE dataset_id = ? AND case_id = ?
        AND ((left_run_id = ? AND right_run_id = ?) OR (left_run_id = ? AND right_run_id = ?))
        AND COALESCE(source, 'human') = ? AND COALESCE(judge_model, '') = ? AND (CASE WHEN taste_profile_version IS NULL THEN 0 ELSE 1 END) = ?`)
        .run(pref.datasetId, pref.caseId, pref.leftRunId, pref.rightRunId, pref.rightRunId, pref.leftRunId, pref.source!, pref.judgeModel ?? '', pref.tasteProfileVersion != null ? 1 : 0);
      stmt(`INSERT INTO ab_preferences (id, dataset_id, case_id, left_run_id, right_run_id, winner, score, why, note, tags_json, blind, source, judge_model, judge_kind, position_outcome, modality, artifact_kind, taste_profile_version, taste_profile_scope, resolver, session_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        pref.id, pref.datasetId, pref.caseId, pref.leftRunId, pref.rightRunId, pref.winner, pref.score!, pref.why!, pref.why!,
        JSON.stringify(pref.tags), pref.blind ? 1 : 0, pref.source!, pref.judgeModel ?? null, pref.judgeKind!,
        pref.positionOutcome ?? null, pref.modality ?? null, pref.artifactKind ?? null, pref.tasteProfileVersion!,
        pref.tasteProfileScope!, pref.resolver!, pref.sessionKey!, pref.createdAt,
      );
      return pref;
    },
    listPreferences(f: { datasetId?: string; caseId?: string; leftRunId?: string; rightRunId?: string; source?: AbSource; judgeModel?: string; modality?: Modality; tasteProfileVersion?: number; ids?: string[]; limit?: number; cursor?: PageCursor } = {}): AbPreference[] {
      if (f.ids && !f.ids.length) return [];
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      for (const [sql, val] of [['dataset_id = ?', f.datasetId], ['case_id = ?', f.caseId], ["COALESCE(source, 'human') = ?", f.source], ['modality = ?', f.modality], ['taste_profile_version = ?', f.tasteProfileVersion]] as const) {
        if (val !== undefined) { clauses.push(sql); params.push(val); }
      }
      if (f.judgeModel !== undefined) { clauses.push("(judge_model = ? OR judge_model LIKE ? ESCAPE '\\')"); params.push(f.judgeModel, `% + ${escapeLike(f.judgeModel)}`); }
      if (f.ids) { clauses.push(`id IN (${f.ids.map(() => '?').join(', ')})`); params.push(...f.ids); }
      if (f.leftRunId && f.rightRunId) { clauses.push('((left_run_id = ? AND right_run_id = ?) OR (left_run_id = ? AND right_run_id = ?))'); params.push(f.leftRunId, f.rightRunId, f.rightRunId, f.leftRunId); }
      else if (f.leftRunId || f.rightRunId) { const id = (f.leftRunId ?? f.rightRunId)!; clauses.push('(left_run_id = ? OR right_run_id = ?)'); params.push(id, id); }
      pushKeyset('created_at', 'DESC', f.cursor, clauses, params);
      if (f.limit !== undefined) params.push(f.limit);
      return (db.prepare(`SELECT * FROM ab_preferences ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC${f.limit !== undefined ? ' LIMIT ?' : ''}`).all(...params) as DbRow[]).map(toPreference);
    },
    getIdempotency(scope: string, key: string): IdempotencyRecord | undefined {
      const r = stmt('SELECT * FROM idempotency_keys WHERE scope = ? AND key = ?').get(scope, key) as DbRow | undefined;
      return r ? { scope: str(r.scope), key: str(r.key), requestHash: str(r.request_hash), status: num(r.status), headers: JSON.parse(str(r.headers_json)) as Record<string, string>, body: JSON.parse(str(r.body_json)) as unknown, createdAt: str(r.created_at) } : undefined;
    },
    saveIdempotency: (rec: Omit<IdempotencyRecord, 'createdAt'>) =>
      void stmt('INSERT OR IGNORE INTO idempotency_keys (scope, key, request_hash, status, headers_json, body_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(rec.scope, rec.key, rec.requestHash, rec.status, JSON.stringify(rec.headers), JSON.stringify(rec.body), iso()),
    referencedBlobs(): Set<string> {
      const refs = new Set<string>();
      for (const r of stmt('SELECT body_json FROM cases').all() as DbRow[]) for (const h of blobRefsInBody(JSON.parse(str(r.body_json)) as Record<string, unknown>)) refs.add(h);
      for (const r of stmt('SELECT assertions_json FROM trials WHERE assertions_json IS NOT NULL').all() as DbRow[]) {
        const a = JSON.parse(str(r.assertions_json)) as { recordedCassetteBlob?: unknown } | null;
        if (typeof a?.recordedCassetteBlob === 'string') refs.add(a.recordedCassetteBlob);
      }
      return refs;
    },
    prunableSessions: (cutoffIso: string): string[] =>
      (stmt("SELECT DISTINCT t.session_key FROM trials t JOIN runs r ON r.id = t.run_id WHERE t.session_key IS NOT NULL AND r.is_baseline = 0 AND r.status IN ('completed', 'failed', 'cancelled') AND COALESCE(r.finished_at, r.created_at) < ?").all(cutoffIso) as DbRow[]).map((r) => r.session_key as string),
    importRun(run: EvalRun, trials: EvalTrial[]): void {
      tx(() => {
        stmt('INSERT OR REPLACE INTO runs (id, track, suite_id, name, status, git_sha, subject_json, dataset_id, dataset_version, environment_json, criteria_json, repeat, seed, is_baseline, baseline_tag, summary_json, error, created_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(run.id, run.track, run.suiteId ?? null, run.name, run.status, run.gitSha, JSON.stringify(run.subject), run.datasetId, run.datasetVersion, toJsonCol(run.environment), JSON.stringify(run.criteria), run.repeat, run.seed, run.isBaseline ? 1 : 0, run.baselineTag ?? null, toJsonCol(run.summary), run.error ?? null, run.createdAt, run.startedAt ?? null, run.finishedAt ?? null);
        const ins = stmt('INSERT OR REPLACE INTO trials (id, run_id, case_id, case_hash, repeat_index, status, session_key, delivered_json, verdict_json, assertions_json, passed, metrics_json, error, created_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const t of trials) {
          ins.run(t.id, t.runId, t.caseId, t.caseHash, t.repeatIndex, t.status, t.sessionKey ?? null, JSON.stringify(t.delivered), toJsonCol(t.verdict), toJsonCol(t.assertions), toBoolCol(t.passed), JSON.stringify(t.metrics), t.error ?? null, t.createdAt, t.startedAt ?? null, t.finishedAt ?? null);
        }
      });
    },
    importDatasetVersion(dataset: Dataset, version: DatasetVersion, cases: EvalCase[]): void {
      tx(() => {
        stmt('INSERT OR IGNORE INTO datasets (id, name, track, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(dataset.id, dataset.name, dataset.track, dataset.description, dataset.createdAt, dataset.updatedAt);
        const insCase = stmt('INSERT OR IGNORE INTO cases (hash, id, dataset_id, track, title, tags_json, body_json, labels_json, provenance_json, draft, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)');
        for (const c of cases) insCase.run(c.hash, c.id, dataset.id, c.track, c.title, JSON.stringify(c.tags), JSON.stringify(c.body), JSON.stringify(c.labels), JSON.stringify(c.provenance), c.createdAt);
        stmt('INSERT OR IGNORE INTO dataset_versions (dataset_id, version, note, created_at) VALUES (?, ?, ?, ?)').run(dataset.id, version.version, version.note, version.createdAt);
        const insLink = stmt('INSERT OR IGNORE INTO dataset_version_cases (dataset_id, version, seq, case_hash) VALUES (?, ?, ?, ?)');
        version.caseHashes.forEach((h, i) => insLink.run(dataset.id, version.version, i, h));
      });
    },
  };
}
