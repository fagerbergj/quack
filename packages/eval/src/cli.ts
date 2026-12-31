import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { mapLimit, parseModelRef } from '@quack/sdk';
import { abWinRateOf, totalTokensOf } from './rates.ts';
import type { TokenUsage } from './types.ts';

type Out = { stdout: (s: string) => void; stderr: (s: string) => void };
type Env = Record<string, string | undefined>;

const USAGE = [
  'usage: quack eval [--url URL] [--json] <command>',
  '  datasets [--track agent|judge]',
  '  dataset-create <name> --track agent|judge [--description TEXT]',
  '  capture <session-key> --dataset <id|name> [--from URL] [--export-file FILE] [--git-repo DIR] [--kind K] [--version N] [--title T]',
  '  pin <dataset> [--note TEXT]',
  '  hydrate-bundles <dataset> [--git-repo DIR] [--repo-dirs owner/repo=DIR,...] [--version N] [--note TEXT]',
  '  suites',
  '  suite-create <name> --track agent|judge --dataset <id|name> [--repeat N] [--network strict-offline|record|live] [--sleeper-mode pinned-facts]',
  '  suite-delete <suite>',
  '  suite-run <suite> --agent <name> [--model p/m] [--name N] | --kind <artifactKind> --judge <p/m> [--decision-model <p/m|none>] [--rubric R] [--reuse] [--decision-only]',
  '  runs [--track agent|judge] [--baseline-only]',
  '  show <runId>',
  '  cancel <runId>',
  '  run-delete <runId>',
  '  regrade <runId> [--judge p/m] [--decision-model <p/m|none>] [--kind K] [--rubric R] [--reuse|--no-reuse] [--decision-only|--no-decision-only]',
  '  run --dataset <id|name> [--version N] --agent <name> [--model p/m] [--name N] [--repeat N] [--network strict-offline|record|live] [--sleeper-mode pinned-facts]',
  '  judge-run --dataset <id|name> [--version N] --kind <artifactKind> --judge <p/m> [--decision-model <p/m|none>] [--rubric R] [--reuse] [--decision-only] [--repeat N]',
  '  matrix (--suite <id|name> | --dataset <id|name> --track agent|judge) --models p1/m1,p2/m2 [--agent A | --kind K] [--decision-model <p/m|none>] [--rubric R] [--reuse] [--decision-only] [--name N] [--repeat N]',
  '  baseline <runId> [--tag NAME] [--off]',
  '  compare <baselineRunId> <candidateRunId> [--markdown] [--force]',
  '  ab <leftRunId> <rightRunId> --judge <provider/model> [--decision-model <p/m|none>] [--reasoning <level>] [--concurrency N]',
  '  dashboard [--dataset ID] [--suite ID] [--track agent|judge]',
  '  leaderboard [--track agent|judge] [--mode latest|best]',
  '  sync --from <url> --dataset <name> [--version N] [--baseline <runId>]',
  '  rates',
  '  rate <provider/model> --in N --out N [--cache-read N] [--local]',
].join('\n');

function resolveBaseUrl(urlFlag: string | undefined, env: Env): string {
  const direct = urlFlag || env.QUACK_URL;
  if (direct) return direct.replace(/\/+$/, '');
  const cfgPath = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'quack', 'config.json');
  if (existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { current?: string; servers?: Record<string, { url: string }> };
      const cur = cfg.current && cfg.servers?.[cfg.current]?.url;
      if (cur) return cur.replace(/\/+$/, '');
    } catch {}
  }
  return 'http://localhost:8080';
}

function parseModel(spec: string) {
  const parsed = parseModelRef(spec);
  if (!parsed) throw new Error(`model must be provider/modelId, got "${spec}"`);
  return parsed;
}

function fmtTable(rows: Array<Array<string | number | undefined>>, head: string[]): string {
  const grid = [head, ...rows.map((r) => r.map((c) => String(c ?? '')))];
  const widths = head.map((_, i) => grid.reduce((w, r) => Math.max(w, r[i]!.length), 0));
  return grid.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

const strOpt = { type: 'string' } as const;
const boolOpt = { type: 'boolean' } as const;
const OPTS = {
  url: strOpt, track: strOpt, mode: strOpt, description: strOpt, dataset: strOpt, suite: strOpt, kind: strOpt, version: strOpt, title: strOpt, note: strOpt,
  agent: strOpt, model: strOpt, models: strOpt, name: strOpt, repeat: strOpt, network: strOpt, 'sleeper-mode': strOpt, judge: strOpt, 'decision-model': strOpt, reasoning: strOpt, concurrency: strOpt, rubric: strOpt,
  tag: strOpt, from: strOpt, 'export-file': strOpt, 'git-repo': strOpt, 'repo-dirs': strOpt, baseline: strOpt, in: strOpt, out: strOpt, 'cache-read': strOpt,
  json: boolOpt, 'baseline-only': boolOpt, reuse: boolOpt, 'no-reuse': boolOpt, 'decision-only': boolOpt, 'no-decision-only': boolOpt, off: boolOpt, markdown: boolOpt, force: boolOpt, local: boolOpt, help: { ...boolOpt, short: 'h' },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTS }>>['values'];
type Api = <T = Record<string, unknown>>(method: string, path: string, body?: unknown, rawText?: boolean) => Promise<T>;
type Handler = (api: Api, pos: string[], v: Flags) => Promise<{ data: unknown; text: string; raw?: boolean }>;

const fmtTok = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(Math.round(n)));
const fmtSec = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : `${(ms / 1_000).toFixed(1)}s`);
const fmtPct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
const fmtAb = (rate: number | null | undefined, w: number, t: number, l: number) => (w + t + l > 0 ? `${fmtPct(rate)} (${w}/${t}/${l})` : '—');
const fmtTokParts = (t: TokenUsage) => `${fmtTok(t.input)}/${fmtTok(t.output)}/${fmtTok(t.cacheRead)}${t.reasoning > 0 ? `+${fmtTok(t.reasoning)}r` : ''}${t.cacheWrite > 0 ? `+${fmtTok(t.cacheWrite)}cw` : ''}`;
const parseDecisionModel = (raw: string | undefined) => (raw && raw !== 'none' ? parseModel(raw) : null);

type CliTrial = {
  caseId: string; repeatIndex: number; status: string; passed: boolean | null;
  metrics: { wallMs: number; activeMs: number; judgeMs: number; turns: number; estimatedCostUsd: number; tokens?: TokenUsage };
  error?: string;
};
type CliAbReport = {
  datasetId: string; leftRunId: string; rightRunId: string; judgeModel: string;
  decisionModel?: string; decisionSettled?: number; evaluated: number; skipped: number; errors: number;
  winsLeft: number; winsRight: number; ties: number; positionSplits: number; winRateRight: number | null;
  agreement?: { overlap: number; exactRate: number | null; directionalRate: number | null }; cases?: unknown[];
};

function mergeAbReports(reports: CliAbReport[], agreement?: CliAbReport['agreement']): CliAbReport {
  const first = reports[0]!;
  const sum = (f: (r: CliAbReport) => number) => reports.reduce((a, r) => a + f(r), 0);
  const [winsLeft, winsRight, ties] = [sum((r) => r.winsLeft), sum((r) => r.winsRight), sum((r) => r.ties)];
  return {
    datasetId: first.datasetId, leftRunId: first.leftRunId, rightRunId: first.rightRunId, judgeModel: first.judgeModel,
    ...(first.decisionModel && { decisionModel: first.decisionModel, decisionSettled: sum((r) => r.decisionSettled ?? 0) }),
    evaluated: sum((r) => r.evaluated), skipped: sum((r) => r.skipped), errors: sum((r) => r.errors),
    winsLeft, winsRight, ties, positionSplits: sum((r) => r.positionSplits),
    winRateRight: abWinRateOf(winsRight, ties, winsLeft), ...(agreement && { agreement }),
    cases: reports.flatMap((r) => r.cases ?? []),
  };
}

// Batches one case per POST /ab so long suites do not trip Node fetch's 5-minute headersTimeout.
async function runBatchedAb(api: Api, leftRunId: string, rightRunId: string, body: Record<string, unknown>): Promise<CliAbReport> {
  if (!leftRunId || !rightRunId || leftRunId === rightRunId) return api<CliAbReport>('POST', '/ab', body);
  const [lt, rt] = await Promise.all([
    api<{ trials: Array<{ caseId: string; repeatIndex: number }> }>('GET', `/runs/${encodeURIComponent(leftRunId)}/trials`),
    api<{ trials: Array<{ caseId: string; repeatIndex: number }> }>('GET', `/runs/${encodeURIComponent(rightRunId)}/trials`),
  ]);
  const rightSet = new Set(rt.trials.filter((t) => t.repeatIndex === 0).map((t) => t.caseId));
  const shared = lt.trials.filter((t) => t.repeatIndex === 0 && rightSet.has(t.caseId)).map((t) => t.caseId).sort().slice(0, 100);
  if (shared.length <= 1) return api<CliAbReport>('POST', '/ab', body);
  const workers = Math.min(Math.max(1, Number(body.concurrency ?? 1) || 1), 8, shared.length);
  const reports = await mapLimit(shared, workers, (caseId) => api<CliAbReport>('POST', '/ab', { ...body, caseIds: [caseId] }));
  const summary = await api<{ agreement?: CliAbReport['agreement'] }>('GET', `/ab?leftRunId=${encodeURIComponent(leftRunId)}&rightRunId=${encodeURIComponent(rightRunId)}`);
  return mergeAbReports(reports, summary.agreement);
}

const agentEnvOf = (v: Flags) => ({ networkMode: v.network ?? 'strict-offline', ...(v['sleeper-mode'] && { sleeperMode: v['sleeper-mode'] }) });
const judgeSubjectOf = (v: Flags, judgeModel: { provider: string; modelId: string }) => ({
  track: 'judge', artifactKind: v.kind, ...(v.rubric && { rubricName: v.rubric }), judgeModel,
  decisionModel: parseDecisionModel(v['decision-model']), reuse: Boolean(v.reuse), decisionOnly: Boolean(v['decision-only']),
});
const boolOverride = (on: boolean | undefined, off: boolean | undefined) => (on ? true : off ? false : undefined);
const hasRegradeOverride = (v: Flags) => Boolean(v.judge || v['decision-model'] !== undefined || v.kind || v.rubric || v.reuse || v['no-reuse'] || v['decision-only'] || v['no-decision-only']);

function mergeRegradeSubject(src: Record<string, unknown>, v: Flags): Record<string, unknown> {
  const [reuse, decisionOnly] = [boolOverride(v.reuse, v['no-reuse']), boolOverride(v['decision-only'], v['no-decision-only'])];
  return {
    ...src, ...(v.kind && { artifactKind: v.kind }), ...(v.rubric && { rubricName: v.rubric }),
    ...(v.judge && { judgeModel: parseModel(v.judge) }),
    ...(v['decision-model'] !== undefined && { decisionModel: parseDecisionModel(v['decision-model']) }),
    ...(reuse !== undefined && { reuse }), ...(decisionOnly !== undefined && { decisionOnly }),
  };
}

function parseRepoDirs(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const item of raw.split(',')) {
    const i = item.indexOf('=');
    const [k, val] = i > 0 ? [item.slice(0, i).trim(), item.slice(i + 1).trim()] : ['', ''];
    if (!k || !val) throw new Error(`--repo-dirs entry must be owner/repo=DIR, got "${item}"`);
    out[k] = val;
  }
  return out;
}

function validateMatrixTrack(v: Flags): boolean {
  if (!v.agent && !v.kind) throw new Error('matrix needs --agent A or --kind K');
  if (v.agent && v.kind) throw new Error('pass --agent A or --kind K, not both');
  const isJudge = Boolean(v.kind);
  if (!isJudge && (v.rubric || v.reuse || v['decision-only'] || v['decision-model'] !== undefined)) {
    throw new Error('judge flags (--rubric, --reuse, --decision-only, --decision-model) require --kind K');
  }
  return isJudge;
}

function buildMatrixBody(v: Flags, specs: string[]) {
  const isJudge = validateMatrixTrack(v);
  const arms = specs.map((spec) => { const m = parseModel(spec); return { label: m.modelId, subject: isJudge ? judgeSubjectOf(v, m) : { track: 'agent', agent: v.agent, model: m } }; });
  return {
    ...(v.suite && { suiteId: v.suite }), ...(v.dataset && { datasetId: v.dataset }), ...(v.track && { track: v.track }),
    ...(v.version && { datasetVersion: Number(v.version) }), ...(v.name && { namePrefix: v.name }), ...(v.repeat && { repeat: Number(v.repeat) }),
    ...(!isJudge && (v.network || v['sleeper-mode']) && { environment: agentEnvOf(v) }), arms,
  };
}

const HANDLERS: Record<string, Handler> = {
  datasets: async (api, _pos, v) => {
    const data = await api<{ datasets: Array<{ id: string; name: string; track: string; latestVersion: number; draftCount: number }> }>('GET', `/datasets${v.track ? `?track=${encodeURIComponent(v.track)}` : ''}`);
    return { data, text: fmtTable(data.datasets.map((d) => [d.id, d.name, d.track, `v${d.latestVersion}`, d.draftCount]), ['ID', 'NAME', 'TRACK', 'LATEST', 'DRAFTS']) };
  },
  'dataset-create': async (api, pos, v) => {
    const data = await api<{ id: string; name: string; track: string }>('POST', '/datasets', { name: pos[0], track: v.track, description: v.description ?? '' });
    return { data, text: `created ${data.id} (${data.name}, ${data.track})` };
  },
  capture: async (api, pos, v) => {
    const data = await api<{ id: string; hash: string }>('POST', '/cases/capture', {
      sessionKey: pos[0], sourceUrl: v.from, exportFile: v['export-file'], gitRepoDir: v['git-repo'],
      datasetId: v.dataset, artifactKind: v.kind, version: v.version ? Number(v.version) : undefined, title: v.title,
    });
    return { data, text: `captured ${data.id} (${data.hash.slice(0, 10)})` };
  },
  show: async (api, pos) => {
    const id = encodeURIComponent(pos[0] ?? '');
    const [run, { trials }] = await Promise.all([
      api<{ id: string; name: string; track: string; status: string } & Record<string, unknown>>('GET', `/runs/${id}`),
      api<{ trials: CliTrial[] }>('GET', `/runs/${id}/trials`),
    ]);
    const tot = trials.reduce((s, t) => ({
      wall: s.wall + t.metrics.wallMs, in: s.in + (t.metrics.tokens?.input ?? 0), out: s.out + (t.metrics.tokens?.output ?? 0),
      cache: s.cache + (t.metrics.tokens?.cacheRead ?? 0), all: s.all + (t.metrics.tokens ? totalTokensOf(t.metrics.tokens) : 0), cost: s.cost + t.metrics.estimatedCostUsd,
    }), { wall: 0, in: 0, out: 0, cache: 0, all: 0, cost: 0 });
    return {
      data: { run, trials },
      text: [
        `${run.id}  ${run.name}  track=${run.track}  status=${run.status}`,
        `totals: wall=${fmtSec(tot.wall)}  tokens=${fmtTok(tot.all)} (in=${fmtTok(tot.in)} out=${fmtTok(tot.out)} cache=${fmtTok(tot.cache)})  cost=$${tot.cost.toFixed(4)}`,
        fmtTable(trials.map((t) => [t.caseId, t.repeatIndex, t.status, t.passed === null ? '—' : t.passed ? 'pass' : 'fail', fmtSec(t.metrics.wallMs), fmtTok(t.metrics.tokens ? totalTokensOf(t.metrics.tokens) : 0), `$${t.metrics.estimatedCostUsd.toFixed(4)}`, t.error ?? '']), ['CASE', 'REP', 'STATUS', 'RESULT', 'WALL', 'TOKENS', 'COST', 'ERROR']),
      ].join('\n'),
    };
  },
  pin: async (api, pos, v) => {
    const data = await api<{ version: number; caseHashes: string[] }>('POST', `/datasets/${encodeURIComponent(pos[0] ?? '')}/versions`, { note: v.note ?? '' });
    return { data, text: `pinned v${data.version} (${data.caseHashes.length} cases)` };
  },
  'hydrate-bundles': async (api, pos, v) => {
    const repoDirs = parseRepoDirs(v['repo-dirs']);
    const data = await api<{ hydrated: number; skipped: number; failed: Array<{ caseId: string; reason: string }>; pinnedVersion?: number }>('POST', `/datasets/${encodeURIComponent(pos[0] ?? '')}/hydrate-bundles`, {
      ...(v.version && { version: Number(v.version) }), ...(v['git-repo'] && { gitRepoDir: v['git-repo'] }), ...(repoDirs && { repoDirs }), ...(v.note !== undefined && { pinNote: v.note }),
    });
    return { data, text: `hydrated=${data.hydrated}  skipped=${data.skipped}  failed=${data.failed.length}${data.pinnedVersion !== undefined ? `  pinned=v${data.pinnedVersion}` : ''}` };
  },
  suites: async (api) => {
    const data = await api<{ suites: Array<{ id: string; name: string; track: string; datasetId: string; datasetVersion: number | 'latest'; defaultRepeat: number; baselineRunId?: string | null }> }>('GET', '/suites');
    return { data, text: fmtTable(data.suites.map((s) => [s.id, s.name, s.track, s.datasetId, `v${s.datasetVersion}`, s.defaultRepeat, s.baselineRunId ?? '—']), ['ID', 'NAME', 'TRACK', 'DATASET', 'VER', 'REP', 'BASELINE']) };
  },
  'suite-create': async (api, pos, v) => {
    const data = await api<{ id: string; name: string; track: string }>('POST', '/suites', {
      name: pos[0], track: v.track, datasetId: v.dataset, datasetVersion: v.version ? Number(v.version) : 'latest',
      ...(v.track === 'agent' && { environment: agentEnvOf(v) }), defaultRepeat: v.repeat ? Number(v.repeat) : 1,
    });
    return { data, text: `saved suite ${data.id} (${data.name}, ${data.track})` };
  },
  'suite-delete': async (api, pos) => {
    const id = pos[0] ?? '';
    if (!id) throw new Error('suite id or name is required');
    await api('DELETE', `/suites/${encodeURIComponent(id)}`);
    return { data: { deleted: id }, text: `deleted suite ${id}` };
  },
  'suite-run': async (api, pos, v) => {
    const subject = v.judge ? judgeSubjectOf(v, parseModel(v.judge)) : { track: 'agent', agent: v.agent, ...(v.model && { model: parseModel(v.model) }) };
    const data = await api<{ id: string; name: string }>('POST', `/suites/${encodeURIComponent(pos[0] ?? '')}/run`, { name: v.name, subject, ...(v.repeat && { repeat: Number(v.repeat) }) });
    return { data, text: `queued ${data.id} (${data.name})` };
  },
  cancel: async (api, pos) => {
    const id = pos[0] ?? '';
    if (!id) throw new Error('runId is required');
    const data = await api<{ id: string; status: string }>('POST', `/runs/${encodeURIComponent(id)}/cancel`, {});
    return { data, text: `${data.id}: status=${data.status}` };
  },
  'run-delete': async (api, pos) => {
    const id = pos[0] ?? '';
    if (!id) throw new Error('runId is required');
    await api('DELETE', `/runs/${encodeURIComponent(id)}`);
    return { data: { deleted: id }, text: `deleted run ${id}` };
  },
  regrade: async (api, pos, v) => {
    const id = pos[0] ?? '';
    if (!id) throw new Error('runId is required');
    const subject = hasRegradeOverride(v) ? mergeRegradeSubject((await api<{ subject: Record<string, unknown> }>('GET', `/runs/${encodeURIComponent(id)}`)).subject, v) : undefined;
    const data = await api<{ id: string; name: string }>('POST', `/runs/${encodeURIComponent(id)}/regrade`, subject ? { subject } : {});
    return { data, text: `queued ${data.id} (${data.name})` };
  },
  runs: async (api, _pos, v) => {
    const qs = new URLSearchParams({ ...(v.track && { track: v.track }), ...(v['baseline-only'] && { baselineOnly: 'true' }) }).toString();
    const data = await api<{ runs: Array<{ id: string; track: string; status: string; isBaseline: boolean; baselineTag?: string; name: string; summary?: { passRate: number } }> }>('GET', `/runs${qs ? `?${qs}` : ''}`);
    return { data, text: fmtTable(data.runs.map((r) => [r.id, r.track, r.status, r.isBaseline ? (r.baselineTag ?? 'baseline') : '', r.name, r.summary ? `${(r.summary.passRate * 100).toFixed(0)}%` : '—']), ['ID', 'TRACK', 'STATUS', 'BASELINE', 'NAME', 'PASS']) };
  },
  run: async (api, _pos, v) => {
    const subject = { track: 'agent', agent: v.agent, ...(v.model && { model: parseModel(v.model) }) };
    const data = await api<{ id: string; name: string }>('POST', '/runs', { track: 'agent', datasetId: v.dataset, datasetVersion: v.version ? Number(v.version) : 'latest', name: v.name ?? `${v.agent}-${v.dataset}`, subject, environment: agentEnvOf(v), repeat: v.repeat ? Number(v.repeat) : 1 });
    return { data, text: `queued ${data.id} (${data.name})` };
  },
  'judge-run': async (api, _pos, v) => {
    if (!v.judge) throw new Error('--judge provider/model is required');
    const data = await api<{ id: string; name: string }>('POST', '/runs', { track: 'judge', datasetId: v.dataset, datasetVersion: v.version ? Number(v.version) : 'latest', name: v.name ?? `judge-${v.dataset}`, subject: judgeSubjectOf(v, parseModel(v.judge)), repeat: v.repeat ? Number(v.repeat) : 1 });
    return { data, text: `queued ${data.id} (${data.name})` };
  },
  matrix: async (api, _pos, v) => {
    const specs = (v.models ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!specs.length) throw new Error('--models provider/model,... is required');
    const data = await api<{ runs: Array<{ id: string; name: string; status: string }> }>('POST', '/matrix', buildMatrixBody(v, specs));
    return { data, text: fmtTable(data.runs.map((r) => [r.id, r.name, r.status]), ['ID', 'NAME', 'STATUS']) };
  },
  baseline: async (api, pos, v) => {
    const data = await api<{ id: string; isBaseline: boolean; baselineTag?: string }>('POST', `/runs/${encodeURIComponent(pos[0] ?? '')}/baseline`, { isBaseline: !v.off, tag: v.tag });
    return { data, text: `${data.id}: baseline=${data.isBaseline}${data.baselineTag ? ` (${data.baselineTag})` : ''}` };
  },
  compare: async (api, pos, v) => {
    const cmp = await api<{ id: string; verdict: string; ab?: { wins: number; ties: number; losses: number; total: number; winRate: number | null }; deltas: { passRate: number; costUsd: number; totalWallMs?: number; totalTokens?: number } }>('POST', '/comparisons', { baselineRunId: pos[0], candidateRunId: pos[1], force: Boolean(v.force) });
    if (v.markdown) return { data: cmp, text: await api<string>('GET', `/comparisons/${encodeURIComponent(cmp.id)}/markdown`, undefined, true), raw: true };
    const abPart = cmp.ab?.total ? `  ab=${fmtPct(cmp.ab.winRate)}(${cmp.ab.wins}/${cmp.ab.ties}/${cmp.ab.losses})` : '';
    const wallPart = cmp.deltas.totalWallMs != null ? `  wallΔ=${cmp.deltas.totalWallMs >= 0 ? '+' : '-'}${fmtSec(Math.abs(cmp.deltas.totalWallMs))}` : '';
    const tokPart = cmp.deltas.totalTokens != null ? `  tokΔ=${cmp.deltas.totalTokens >= 0 ? '+' : '-'}${fmtTok(Math.abs(cmp.deltas.totalTokens))}` : '';
    return { data: cmp, text: `${cmp.id}  verdict=${cmp.verdict}  passΔ=${(cmp.deltas.passRate * 100).toFixed(1)}%${abPart}${wallPart}${tokPart}  costΔ=$${cmp.deltas.costUsd.toFixed(4)}` };
  },
  ab: async (api, pos, v) => {
    if (!v.judge) throw new Error('--judge provider/model is required');
    const [leftRunId, rightRunId] = [pos[0] ?? '', pos[1] ?? ''];
    const data = await runBatchedAb(api, leftRunId, rightRunId, {
      leftRunId, rightRunId, judgeModel: parseModel(v.judge),
      ...(v['decision-model'] !== undefined && { decisionModel: parseDecisionModel(v['decision-model']) }),
      ...(v.reasoning && { reasoning: v.reasoning }), ...(v.concurrency && { concurrency: Number(v.concurrency) }),
    });
    const ag = data.agreement ? `  human-agree=${fmtPct(data.agreement.exactRate)} (n=${data.agreement.overlap})` : '';
    const dm = data.decisionSettled != null ? `  decision=${data.decisionSettled}` : '';
    const extra = [data.skipped ? `skipped=${data.skipped}` : '', data.errors ? `errors=${data.errors}` : ''].filter(Boolean).join('  ');
    return { data, text: `judge=${data.judgeModel}  evaluated=${data.evaluated}${dm}${extra ? `  ${extra}` : ''}  left=${data.winsLeft}  tie=${data.ties} (splits=${data.positionSplits})  right=${data.winsRight}  rightWinRate=${fmtPct(data.winRateRight)}${ag}` };
  },
  dashboard: async (api, _pos, v) => {
    const qs = new URLSearchParams({ ...(v.dataset && { datasetId: v.dataset }), ...(v.suite && { suiteId: v.suite }), ...(v.track && { track: v.track }) }).toString();
    const data = await api<{ arms: Array<{ runId: string; name: string; passRate: number; passedTrials: number; totalTrials: number; abWinRate?: number | null; humanWins: number; humanTies: number; humanLosses: number; totalTokens?: number; tokens: TokenUsage; cacheHitRate: number | null; tokensPerActiveSec: number | null; totalWallMs?: number; medianWallMs?: number; medianActiveMs: number; meanTurns: number; totalCostUsd: number }> }>('GET', `/dashboard${qs ? `?${qs}` : ''}`);
    const rows = data.arms.map((a) => [
      a.name, `${fmtPct(a.passRate)} (${a.passedTrials}/${a.totalTrials})`, fmtAb(a.abWinRate, a.humanWins, a.humanTies, a.humanLosses),
      `${fmtTok(a.totalTokens ?? totalTokensOf(a.tokens))} (${fmtTokParts(a.tokens)})`, fmtPct(a.cacheHitRate),
      `${fmtSec(a.totalWallMs ?? a.medianActiveMs)} / ${fmtSec(a.medianWallMs ?? a.medianActiveMs)}`, a.tokensPerActiveSec ?? '—', a.meanTurns, `$${a.totalCostUsd.toFixed(3)}`,
    ]);
    return { data, text: fmtTable(rows, ['RUN', 'PASS', 'A/B (W/T/L)', 'TOKENS (IN/OUT/CACHE)', 'CACHE%', 'WALL (TOT/P50)', 'TOK/S', 'TURNS', 'COST']) };
  },
  leaderboard: async (api, _pos, v) => {
    const qs = new URLSearchParams({ ...(v.track && { track: v.track }), ...(v.mode && { mode: v.mode }) }).toString();
    const data = await api<{ models: Array<{ rank: number; modelLabel: string; suitesCovered: number; totalSuites: number; passRate: number; passedTrials: number; totalTrials: number; meanScore: number | null; medianActiveMs: number; tokensPerActiveSec: number | null; cacheHitRate: number | null; totalCostUsd: number; abWinRate: number | null; humanWins: number; humanTies: number; humanLosses: number }> }>('GET', `/leaderboard${qs ? `?${qs}` : ''}`);
    const rows = data.models.map((m) => [
      `#${m.rank}`, m.modelLabel, `${m.suitesCovered}/${m.totalSuites}`, `${fmtPct(m.passRate)} (${m.passedTrials}/${m.totalTrials})`,
      m.meanScore != null ? m.meanScore.toFixed(3) : '—', fmtSec(m.medianActiveMs), m.tokensPerActiveSec ?? '—', fmtPct(m.cacheHitRate),
      `$${m.totalCostUsd.toFixed(3)}`, fmtAb(m.abWinRate, m.humanWins, m.humanTies, m.humanLosses),
    ]);
    return { data, text: fmtTable(rows, ['RANK', 'MODEL', 'SUITES', 'PASS', 'SCORE', 'P50', 'TOK/S', 'CACHE%', 'COST', 'A/B']) };
  },
  sync: async (api, _pos, v) => {
    const data = await api<{ datasetId: string; version: number; casesImported: number; blobsFetched: number }>('POST', '/sync', { upstreamUrl: v.from, dataset: v.dataset, version: v.version ? Number(v.version) : undefined, baselineRunId: v.baseline });
    return { data, text: `synced ${data.datasetId}@v${data.version}: ${data.casesImported} cases, ${data.blobsFetched} blobs` };
  },
  rates: async (api) => {
    const data = await api<{ models: Array<{ provider: string; modelId: string; rate?: { inputPerMillion: number; outputPerMillion: number } }> }>('GET', '/models');
    return { data, text: fmtTable(data.models.map((m) => [m.provider, m.modelId, m.rate?.inputPerMillion ?? '—', m.rate?.outputPerMillion ?? '—']), ['PROVIDER', 'MODEL', 'IN $/1M', 'OUT $/1M']) };
  },
  rate: async (api, pos, v) => {
    const m = parseModel(pos[0] ?? '');
    const data = await api('PUT', `/rates/${encodeURIComponent(m.provider)}/${encodeURIComponent(m.modelId)}`, { inputPerMillion: Number(v.in ?? 0), outputPerMillion: Number(v.out ?? 0), cacheReadPerMillion: Number(v['cache-read'] ?? 0), localEquivalent: Boolean(v.local) });
    return { data, text: `saved rate ${m.provider}/${m.modelId}` };
  },
};

/** Thin CLI client for `/apps/eval/*`, usable via `quack eval ...` against prod or a local dev server. */
export async function runEvalCli(argv: string[], env: Env = process.env, out: Out = { stdout: (s) => console.log(s), stderr: (s) => console.error(s) }, fetchImpl: typeof fetch = fetch): Promise<number> {
  try {
    const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: OPTS });
    const [cmd, ...pos] = positionals;
    if (v.help || !cmd) return out.stdout(USAGE), 0;
    const handler = Object.hasOwn(HANDLERS, cmd) ? HANDLERS[cmd] : undefined;
    if (!handler) throw new Error(`unknown eval command "${cmd}"\n${USAGE}`);
    const base = `${resolveBaseUrl(v.url, env)}/apps/eval`;
    const api: Api = async <T>(method: string, path: string, body?: unknown, rawText = false): Promise<T> => {
      const res = await fetchImpl(`${base}${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { detail?: string; error?: string } | null;
        throw new Error(err?.detail ?? err?.error ?? `HTTP ${res.status}`);
      }
      return (rawText ? await res.text() : res.status === 204 ? {} : await res.json()) as T;
    };
    const res = await handler(api, pos, v);
    out.stdout(v.json && !res.raw ? JSON.stringify(res.data, null, 2) : res.text);
    return 0;
  } catch (err) {
    out.stderr(`quack eval: ${(err as Error).message}`);
    return 1;
  }
}
