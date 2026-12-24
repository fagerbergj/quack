import type { ConfigSnapshot, DeploymentFile, ExtensionGraphView } from '@quack/sdk';
import type { StorageFs } from './storage.ts';
import type { Action, CheckCleanupSummary, CheckGroup, CheckItem, CheckStatus, EvidenceItem } from './types.ts';

export type ProviderProbeOutcome = {
  id: string;
  baseUrl: string;
  ok: boolean;
  status?: number;
  latencyMs: number;
  detail: string;
};

export type CheckContext = {
  distributorUrl: string;
  fetch: typeof fetch;
  peerFetch: (name: string) => typeof fetch;
  probeFetch: typeof fetch;
  dockerPing?: (host: string) => Promise<{ ok: boolean; latencyMs: number; detail: string }>;
  egressProbe?: (proxyUrl: string) => Promise<{ ok: boolean; latencyMs: number; detail: string }>;
  deployment: DeploymentFile;
  env: NodeJS.ProcessEnv;
  dataDir?: string;
  storageFs?: StorageFs;
  diskWarnBytes: number;
  diskFailBytes: number;
  staleWorkdirDays: number;
  now: () => number;
  // Per-run caches populated lazily so multiple checks share one read.
  configPromise?: Promise<ConfigSnapshot | undefined>;
  extensionsPromise?: Promise<ExtensionGraphView | undefined>;
  providerProbesPromise?: Promise<Map<string, ProviderProbeOutcome>>;
  activeSessionsPromise?: Promise<string[]>;
};

export const retestAction = (checkId: string): Action => ({ type: 'retest', label: 'Retest', checkId });

export const settingsAction = (label: string, settingsPath: string): Action => ({ type: 'open_settings', label, settingsPath });

export type CheckOutcome = {
  status: CheckStatus;
  title: string;
  whyItMatters?: string;
  passingDetail?: string;
  durationMs?: number;
  evidence?: EvidenceItem[];
  actions?: Action[];
  cleanup?: CheckCleanupSummary;
};

export async function runTimedCheck(
  ctx: CheckContext,
  id: string,
  name: string,
  group: CheckGroup,
  fn: () => Promise<CheckOutcome>,
): Promise<CheckItem> {
  const t0 = ctx.now();
  const res = await fn();
  return makeCheck({
    id,
    name,
    group,
    checkedAt: new Date(ctx.now()).toISOString(),
    durationMs: res.durationMs ?? (ctx.now() - t0),
    ...res,
  });
}

export function makeCheck(opts: {
  id: string;
  name: string;
  group: CheckGroup;
  status: CheckStatus;
  title: string;
  whyItMatters?: string;
  passingDetail?: string;
  checkedAt: string;
  durationMs: number;
  evidence?: EvidenceItem[];
  actions?: Action[];
  cleanup?: CheckCleanupSummary;
}): CheckItem {
  const actions = opts.actions ?? [retestAction(opts.id)];
  return {
    id: opts.id,
    name: opts.name,
    group: opts.group,
    status: opts.status,
    title: opts.title,
    ...(opts.whyItMatters && { whyItMatters: opts.whyItMatters }),
    ...(opts.passingDetail && { passingDetail: opts.passingDetail }),
    checkedAt: opts.checkedAt,
    durationMs: Math.max(0, Math.round(opts.durationMs)),
    ...(opts.evidence?.length && { evidence: opts.evidence }),
    actions,
    ...(opts.cleanup && { cleanup: opts.cleanup }),
  };
}

export async function fetchJsonSafe<T>(doFetch: typeof fetch, url: string, timeoutMs = 4_000): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
  try {
    const res = await doFetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const data = (await res.json().catch(() => undefined)) as T | undefined;
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140) };
  }
}

export function getConfigSnapshot(ctx: CheckContext): Promise<ConfigSnapshot | undefined> {
  if (!ctx.configPromise) {
    const base = ctx.distributorUrl.replace(/\/+$/, '');
    ctx.configPromise = fetchJsonSafe<ConfigSnapshot>(ctx.fetch, `${base}/config`).then((r) => (r.ok ? r.data : undefined));
  }
  return ctx.configPromise;
}

export function getExtensionGraph(ctx: CheckContext): Promise<ExtensionGraphView | undefined> {
  if (!ctx.extensionsPromise) {
    const base = ctx.distributorUrl.replace(/\/+$/, '');
    ctx.extensionsPromise = fetchJsonSafe<ExtensionGraphView>(ctx.fetch, `${base}/extensions`).then((r) => (r.ok ? r.data : undefined));
  }
  return ctx.extensionsPromise;
}

export function getActiveSessionKeys(ctx: CheckContext): Promise<string[]> {
  if (!ctx.activeSessionsPromise) {
    const base = ctx.distributorUrl.replace(/\/+$/, '');
    ctx.activeSessionsPromise = fetchJsonSafe<{ sessions?: Array<{ key?: string; state?: string }> }>(
      ctx.fetch,
      `${base}/sessions?q=state:running&pageSize=1000`,
    ).then((r) => {
      if (!r.ok || !Array.isArray(r.data?.sessions)) return [];
      return r.data.sessions
        .filter((s) => typeof s.key === 'string' && (!s.state || s.state === 'running'))
        .map((s) => s.key!);
    });
  }
  return ctx.activeSessionsPromise;
}

export function isExtensionLoaded(name: string, graph?: ExtensionGraphView, config?: ConfigSnapshot, deployment?: DeploymentFile): boolean {
  if (graph) {
    const node = graph.nodes.find((n) => n.name === name);
    if (node) return node.state === 'loaded';
  }
  if (config) {
    const ext = config.extensions.find((e) => e.name === name);
    if (ext) return ext.loaded;
  }
  return Boolean(deployment?.extensions && Object.hasOwn(deployment.extensions, name));
}
