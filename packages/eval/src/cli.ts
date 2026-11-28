import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

type Out = { stdout: (s: string) => void; stderr: (s: string) => void };
type Env = Record<string, string | undefined>;

const USAGE = [
  'usage: quack eval [--url URL] [--json] <command>',
  '  datasets [--track agent|judge]',
  '  dataset-create <name> --track agent|judge [--description TEXT]',
  '  capture <session-key> --dataset <id|name> [--from URL] [--export-file FILE] [--git-repo DIR] [--kind K] [--version N] [--title T]',
  '  pin <dataset> [--note TEXT]',
  '  suites',
  '  suite-create <name> --track agent|judge --dataset <id|name> [--repeat N] [--network strict-offline|record|live]',
  '  suite-run <suite> --agent <name> [--model p/m] [--name N] | --kind <artifactKind> --judge <p/m> [--decision-model <p/m|none>]',
  '  runs [--track agent|judge] [--baseline-only]',
  '  show <runId>',
  '  run --dataset <id|name> [--version N] --agent <name> [--model p/m] [--name N] [--repeat N] [--network strict-offline|record|live]',
  '  judge-run --dataset <id|name> [--version N] --kind <artifactKind> --judge <p/m> [--decision-model <p/m|none>] [--reuse] [--decision-only] [--repeat N]',
  '  baseline <runId> [--tag NAME] [--off]',
  '  compare <baselineRunId> <candidateRunId> [--markdown] [--force]',
  '  sync --from <url> --dataset <name> [--version N] [--baseline <runId>]',
  '  rates',
  '  rate <provider/model> --in N --out N [--cache-read N] [--local]',
].join('\n');

function resolveBaseUrl(urlFlag: string | undefined, env: Env): string {
  if (urlFlag) return urlFlag.replace(/\/+$/, '');
  if (env.QUACK_URL) return env.QUACK_URL.replace(/\/+$/, '');
  const cfgPath = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'quack', 'config.json');
  if (existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { current?: string; servers?: Record<string, { url: string }> };
      const cur = cfg.current && cfg.servers?.[cfg.current]?.url;
      if (cur) return cur.replace(/\/+$/, '');
    } catch {
      // Fall back to localhost when saved config is unreadable.
    }
  }
  return 'http://localhost:8080';
}

const parseModel = (spec: string) => {
  const i = spec.indexOf('/');
  if (i <= 0 || i === spec.length - 1) throw new Error(`model must be provider/modelId, got "${spec}"`);
  return { provider: spec.slice(0, i), modelId: spec.slice(i + 1) };
};

function fmtTable(rows: Array<Array<string | number | undefined>>, head: string[]): string {
  const grid = [head, ...rows.map((row) => row.map((cell) => String(cell ?? '')))];
  const colWidths = head.map((_, col) => grid.reduce((w, row) => Math.max(w, row[col]!.length), 0));
  return grid.map((row) => row.map((cell, col) => cell.padEnd(colWidths[col]!)).join('  ').trimEnd()).join('\n');
}

const strOpt = { type: 'string' } as const;
const boolOpt = { type: 'boolean' } as const;
const OPTS = {
  url: strOpt, track: strOpt, description: strOpt, dataset: strOpt, kind: strOpt, version: strOpt, title: strOpt, note: strOpt,
  agent: strOpt, model: strOpt, name: strOpt, repeat: strOpt, network: strOpt, judge: strOpt, 'decision-model': strOpt,
  tag: strOpt, from: strOpt, 'export-file': strOpt, 'git-repo': strOpt, baseline: strOpt, in: strOpt, out: strOpt, 'cache-read': strOpt,
  json: boolOpt, 'baseline-only': boolOpt, reuse: boolOpt, 'decision-only': boolOpt, off: boolOpt, markdown: boolOpt, force: boolOpt, local: boolOpt, help: { ...boolOpt, short: 'h' },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTS }>>['values'];
type Api = <T = Record<string, unknown>>(method: string, path: string, body?: unknown, rawText?: boolean) => Promise<T>;
type CmdResult = { data: unknown; text: string; raw?: boolean };
type Handler = (api: Api, pos: string[], v: Flags) => Promise<CmdResult>;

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
    const run = await api<Record<string, unknown>>('GET', `/runs/${encodeURIComponent(pos[0] ?? '')}`);
    const { trials } = await api<{ trials: Array<{ caseId: string; repeatIndex: number; status: string; passed: boolean | null; metrics: { activeMs: number; judgeMs: number; estimatedCostUsd: number; escalated?: number; clefSettled?: number }; error?: string }> }>('GET', `/runs/${encodeURIComponent(pos[0] ?? '')}/trials`);
    const lines = [
      `${run.id}  ${run.name}  track=${run.track}  status=${run.status}`,
      fmtTable(trials.map((t) => [t.caseId, t.repeatIndex, t.status, t.passed === null ? '—' : t.passed ? 'pass' : 'fail', `${t.metrics.activeMs}ms`, `$${t.metrics.estimatedCostUsd.toFixed(4)}`, t.error ?? '']), ['CASE', 'REP', 'STATUS', 'RESULT', 'ACTIVE', 'COST', 'ERROR']),
    ];
    return { data: { run, trials }, text: lines.join('\n') };
  },
  pin: async (api, pos, v) => {
    const data = await api<{ version: number; caseHashes: string[] }>('POST', `/datasets/${encodeURIComponent(pos[0] ?? '')}/versions`, { note: v.note ?? '' });
    return { data, text: `pinned v${data.version} (${data.caseHashes.length} cases)` };
  },
  suites: async (api) => {
    const data = await api<{ suites: Array<{ id: string; name: string; track: string; datasetId: string; datasetVersion: number | 'latest'; defaultRepeat: number; baselineRunId?: string | null }> }>('GET', '/suites');
    return { data, text: fmtTable(data.suites.map((s) => [s.id, s.name, s.track, s.datasetId, `v${s.datasetVersion}`, s.defaultRepeat, s.baselineRunId ?? '—']), ['ID', 'NAME', 'TRACK', 'DATASET', 'VER', 'REP', 'BASELINE']) };
  },
  'suite-create': async (api, pos, v) => {
    const data = await api<{ id: string; name: string; track: string }>('POST', '/suites', {
      name: pos[0], track: v.track, datasetId: v.dataset, datasetVersion: v.version ? Number(v.version) : 'latest',
      ...(v.track === 'agent' && { environment: { networkMode: v.network ?? 'strict-offline' } }),
      defaultRepeat: v.repeat ? Number(v.repeat) : 1,
    });
    return { data, text: `saved suite ${data.id} (${data.name}, ${data.track})` };
  },
  'suite-run': async (api, pos, v) => {
    const subject = v.judge
      ? { track: 'judge', artifactKind: v.kind, judgeModel: parseModel(v.judge), decisionModel: v['decision-model'] && v['decision-model'] !== 'none' ? parseModel(v['decision-model']) : null, reuse: Boolean(v.reuse), decisionOnly: Boolean(v['decision-only']) }
      : { track: 'agent', agent: v.agent, ...(v.model && { model: parseModel(v.model) }) };
    const data = await api<{ id: string; name: string }>('POST', `/suites/${encodeURIComponent(pos[0] ?? '')}/run`, { name: v.name, subject, ...(v.repeat && { repeat: Number(v.repeat) }) });
    return { data, text: `queued ${data.id} (${data.name})` };
  },
  runs: async (api, _pos, v) => {
    const qs = new URLSearchParams({ ...(v.track && { track: v.track }), ...(v['baseline-only'] && { baselineOnly: 'true' }) }).toString();
    const data = await api<{ runs: Array<{ id: string; track: string; status: string; isBaseline: boolean; baselineTag?: string; name: string; summary?: { passRate: number } }> }>('GET', `/runs${qs ? `?${qs}` : ''}`);
    return { data, text: fmtTable(data.runs.map((r) => [r.id, r.track, r.status, r.isBaseline ? (r.baselineTag ?? 'baseline') : '', r.name, r.summary ? `${(r.summary.passRate * 100).toFixed(0)}%` : '—']), ['ID', 'TRACK', 'STATUS', 'BASELINE', 'NAME', 'PASS']) };
  },
  run: async (api, _pos, v) => {
    const subject = { track: 'agent', agent: v.agent, ...(v.model && { model: parseModel(v.model) }) };
    const data = await api<{ id: string; name: string }>('POST', '/runs', { track: 'agent', datasetId: v.dataset, datasetVersion: v.version ? Number(v.version) : 'latest', name: v.name ?? `${v.agent}-${v.dataset}`, subject, environment: { networkMode: v.network ?? 'strict-offline' }, repeat: v.repeat ? Number(v.repeat) : 1 });
    return { data, text: `queued ${data.id} (${data.name})` };
  },
  'judge-run': async (api, _pos, v) => {
    if (!v.judge) throw new Error('--judge provider/model is required');
    const dm = v['decision-model'] && v['decision-model'] !== 'none' ? parseModel(v['decision-model']) : null;
    const subject = { track: 'judge', artifactKind: v.kind, judgeModel: parseModel(v.judge), decisionModel: dm, reuse: Boolean(v.reuse), decisionOnly: Boolean(v['decision-only']) };
    const data = await api<{ id: string; name: string }>('POST', '/runs', { track: 'judge', datasetId: v.dataset, datasetVersion: v.version ? Number(v.version) : 'latest', name: v.name ?? `judge-${v.dataset}`, subject, repeat: v.repeat ? Number(v.repeat) : 1 });
    return { data, text: `queued ${data.id} (${data.name})` };
  },
  baseline: async (api, pos, v) => {
    const data = await api<{ id: string; isBaseline: boolean; baselineTag?: string }>('POST', `/runs/${encodeURIComponent(pos[0] ?? '')}/baseline`, { isBaseline: !v.off, tag: v.tag });
    return { data, text: `${data.id}: baseline=${data.isBaseline}${data.baselineTag ? ` (${data.baselineTag})` : ''}` };
  },
  compare: async (api, pos, v) => {
    const cmp = await api<{ id: string; verdict: string; deltas: { passRate: number; costUsd: number } }>('POST', '/comparisons', { baselineRunId: pos[0], candidateRunId: pos[1], force: Boolean(v.force) });
    if (v.markdown) return { data: cmp, text: await api<string>('GET', `/comparisons/${encodeURIComponent(cmp.id)}/markdown`, undefined, true), raw: true };
    return { data: cmp, text: `${cmp.id}  verdict=${cmp.verdict}  passΔ=${(cmp.deltas.passRate * 100).toFixed(1)}%  costΔ=$${cmp.deltas.costUsd.toFixed(4)}` };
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
