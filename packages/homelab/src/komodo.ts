import { badRequest, HttpError, notFound, unprocessable } from '@quack/sdk';
import type {
  ContainerAction,
  HomelabActionResult,
  HomelabContainer,
  HomelabContainerLogs,
  HomelabServer,
  HomelabStack,
  HomelabStackCheckResult,
  HomelabStackConfigPatch,
  HomelabStackDetail,
  HomelabStackService,
  HomelabUpdateDetail,
  HomelabUpdateLog,
  HomelabUpdatesResponse,
  KomodoCheckUpdateRaw,
  KomodoContainerLogRaw,
  KomodoContainerRaw,
  KomodoOid,
  KomodoServerRaw,
  KomodoStackDetailRaw,
  KomodoStackListItemRaw,
  KomodoStackServiceRaw,
  KomodoUpdateLogRaw,
  KomodoUpdateRaw,
  KomodoUpdatesPageRaw,
} from './types.ts';

export type WaitForUpdateOptions = {
  initial?: HomelabActionResult;
  pollIntervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type KomodoClientOptions = {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  updateTimeoutMs?: number;
};

export type KomodoClient = {
  readonly baseUrl: string;
  listServers: () => Promise<HomelabServer[]>;
  listStacks: () => Promise<HomelabStack[]>;
  listFullStacks: () => Promise<HomelabStackDetail[]>;
  getStack: (stack: string) => Promise<HomelabStackDetail>;
  updateStack: (id: string, patch: HomelabStackConfigPatch) => Promise<HomelabStackDetail>;
  listContainers: (server: string) => Promise<HomelabContainer[]>;
  getContainerLog: (server: string, container: string, tail: number) => Promise<HomelabContainerLogs>;
  listUpdates: (page?: number) => Promise<HomelabUpdatesResponse>;
  getUpdate: (id: string) => Promise<HomelabActionResult>;
  getUpdateDetail: (id: string) => Promise<HomelabUpdateDetail>;
  waitForUpdate: (id: string, opts?: WaitForUpdateOptions) => Promise<HomelabActionResult>;
  checkStackForUpdate: (stack: string, opts?: { skipAutoUpdate?: boolean }) => Promise<HomelabStackCheckResult>;
  deployStack: (stack: string, services?: string[]) => Promise<HomelabActionResult>;
  pullStack: (stack: string, services?: string[]) => Promise<HomelabActionResult>;
  restartStack: (stack: string, services?: string[]) => Promise<HomelabActionResult>;
  containerAction: (action: ContainerAction, server: string, container: string) => Promise<HomelabActionResult>;
  backupCoreDatabase: () => Promise<HomelabActionResult>;
};

const DEFAULT_UPDATE_POLL_MS = 2_000;
const DEFAULT_UPDATE_TIMEOUT_MS = 90_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isCompleteUpdateStatus(status: string): boolean {
  return status.trim().toLowerCase() === 'complete';
}

function isTransientUpdateError(err: unknown): boolean {
  if (!(err instanceof HttpError)) return true;
  if (err.status >= 400 && err.status < 500) return err.status === 408 || err.status === 429;
  const upstream = typeof err.extra?.upstreamStatus === 'number' ? err.extra.upstreamStatus : undefined;
  if (upstream !== undefined && upstream >= 400 && upstream < 500) return upstream === 408 || upstream === 429;
  return err.status >= 500;
}

const CONTAINER_ACTIONS: Record<ContainerAction, string> = {
  start: 'StartContainer',
  stop: 'StopContainer',
  restart: 'RestartContainer',
};

function badGateway(detail: string, code: string, cause?: unknown): HttpError {
  return Object.assign(new HttpError(502, detail, { code }), cause !== undefined ? { cause } : {});
}

function extractId(raw: { _id?: KomodoOid; id?: string }): string {
  if (typeof raw.id === 'string' && raw.id) return raw.id;
  if (typeof raw._id === 'string' && raw._id) return raw._id;
  if (raw._id && typeof raw._id === 'object' && typeof raw._id.$oid === 'string') return raw._id.$oid;
  return '';
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

/** Extracts non-comment environment variable names from dotenv text without ever returning secret values. */
export function parseEnvironmentKeys(environment: string | undefined | null): string[] {
  if (typeof environment !== 'string' || !environment) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const rawLine of environment.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.replace(/^export\s+/, '');
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key || /\s/.test(key) || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

function normalizeServices(raw: KomodoStackServiceRaw[] | undefined): HomelabStackService[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((s) => ({
    service: s.service ?? '',
    image: s.image ?? '',
    updateAvailable: Boolean(s.update_available),
  }));
}

function countUpdates(services: readonly HomelabStackService[]): number {
  return services.filter((s) => s.updateAvailable).length;
}

function normalizeServer(raw: KomodoServerRaw): HomelabServer {
  const info = raw.info ?? undefined;
  const stats = info?.stats ?? undefined;
  return {
    id: extractId(raw),
    name: raw.name ?? '',
    state: info?.state ?? 'unknown',
    ...(info?.version ? { version: info.version } : {}),
    ...(typeof info?.core_count === 'number' ? { coreCount: info.core_count } : {}),
    ...(typeof stats?.cpu_perc === 'number' ? { cpuPerc: stats.cpu_perc } : {}),
    ...(typeof stats?.load_average?.one === 'number' ? { loadAverage1m: stats.load_average.one } : {}),
    ...(typeof stats?.mem_used_gb === 'number' ? { memUsedGb: stats.mem_used_gb } : {}),
    ...(typeof stats?.mem_total_gb === 'number' ? { memTotalGb: stats.mem_total_gb } : {}),
    ...(typeof stats?.disk_used_gb === 'number' ? { diskUsedGb: stats.disk_used_gb } : {}),
    ...(typeof stats?.disk_total_gb === 'number' ? { diskTotalGb: stats.disk_total_gb } : {}),
  };
}

function normalizeStackFlags(
  info: NonNullable<KomodoStackListItemRaw['info']>,
): Pick<HomelabStack, 'projectMissing' | 'autoUpdate' | 'pollForUpdates'> {
  return {
    ...(info.project_missing !== undefined ? { projectMissing: Boolean(info.project_missing) } : {}),
    ...(info.auto_update !== undefined ? { autoUpdate: Boolean(info.auto_update) } : {}),
    ...(info.poll_for_updates !== undefined ? { pollForUpdates: Boolean(info.poll_for_updates) } : {}),
  };
}

function normalizeStack(raw: KomodoStackListItemRaw): HomelabStack {
  const info = raw.info ?? {};
  const services = normalizeServices(info.services);
  return {
    id: extractId(raw),
    name: raw.name ?? '',
    tags: stringList(raw.tags),
    serverId: info.server_id ?? '',
    serverName: info.server_name ?? '',
    state: (info.state ?? 'unknown').toLowerCase(),
    ...(info.status ? { status: info.status } : {}),
    services,
    updatesAvailable: countUpdates(services),
    ...normalizeStackFlags(info),
  };
}

function normalizeStackDetail(raw: KomodoStackDetailRaw, summary?: HomelabStack): HomelabStackDetail {
  const cfg = raw.config ?? undefined;
  const fallbackServices: HomelabStackService[] = (raw.info?.latest_services ?? []).map((s) => ({
    service: s.service_name ?? '',
    image: s.image ?? '',
    updateAvailable: false,
  }));
  const services = summary ? summary.services : fallbackServices;
  return {
    id: extractId(raw),
    name: raw.name ?? '',
    serverId: summary?.serverId || cfg?.server_id || '',
    serverName: summary?.serverName ?? '',
    state: summary?.state ?? 'unknown',
    status: summary?.status ?? '',
    services,
    updatesAvailable: countUpdates(services),
    description: raw.description ?? '',
    projectName: cfg?.project_name ?? '',
    fileContents: cfg?.file_contents ?? '',
    environmentKeys: parseEnvironmentKeys(cfg?.environment),
    autoUpdate: Boolean(cfg?.auto_update),
    pollForUpdates: Boolean(cfg?.poll_for_updates),
    autoUpdateSkipServices: stringList(cfg?.auto_update_skip_services),
    ignoreServices: stringList(cfg?.ignore_services),
  };
}

function trimmedString(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function parsePercent(raw: number | string | null | undefined): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/%$/, '').trim();
  if (!cleaned) return undefined;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : undefined;
}

function normalizeContainer(raw: KomodoContainerRaw, fallbackServer: string): HomelabContainer {
  const rawHealth = trimmedString(raw.health)?.toLowerCase();
  const health = rawHealth && rawHealth !== 'none' ? rawHealth : undefined;
  const composeProject = trimmedString(raw.compose_project);
  const memUsage = trimmedString(raw.stats?.mem_usage);
  const cpuPerc = parsePercent(raw.stats?.cpu_perc);
  return {
    serverId: raw.server_id ?? '',
    serverName: raw.server_name ?? fallbackServer,
    name: raw.name ?? '',
    id: raw.id ?? '',
    image: raw.image ?? '',
    state: (raw.state ?? 'unknown').toLowerCase(),
    status: raw.status ?? '',
    ...(health ? { health } : {}),
    ...(composeProject ? { composeProject } : {}),
    ...(cpuPerc !== undefined ? { cpuPerc } : {}),
    ...(memUsage ? { memUsage } : {}),
  };
}

const MAX_UPDATE_LOG_CHARS = 4_000;
const REDACTED_FILE_CONTENTS = '[redacted: Komodo file/config stage output may contain resolved environment secrets]';
const FILE_CONTENTS_STAGES = new Set([
  'compose config',
  'stack config',
  'file contents to write',
  'file contents',
  'dockerfile to write',
]);

function isFileContentsStage(stage: string, command: string): boolean {
  return FILE_CONTENTS_STAGES.has(stage.trim().toLowerCase()) || /\b(?:compose|stack)\b.*\bconfig\b/i.test(command);
}

function truncateTail(text: string): string {
  if (text.length <= MAX_UPDATE_LOG_CHARS) return text;
  return `...[truncated]\n${text.slice(-MAX_UPDATE_LOG_CHARS)}`;
}

function normalizeUpdateLog(raw: KomodoUpdateLogRaw): HomelabUpdateLog {
  const stage = raw.stage ?? '';
  const command = raw.command ?? '';
  const rawStdout = raw.stdout ?? '';
  const stdout = rawStdout && isFileContentsStage(stage, command) ? REDACTED_FILE_CONTENTS : truncateTail(rawStdout);
  return {
    stage,
    command,
    stdout,
    stderr: truncateTail(raw.stderr ?? ''),
    success: Boolean(raw.success),
    ...(typeof raw.start_ts === 'number' ? { startTs: raw.start_ts } : {}),
    ...(typeof raw.end_ts === 'number' ? { endTs: raw.end_ts } : {}),
  };
}

function normalizeUpdateDetail(raw: KomodoUpdateRaw): HomelabUpdateDetail {
  return {
    id: extractId(raw),
    operation: raw.operation ?? '',
    targetType: raw.target?.type ?? '',
    targetId: raw.target?.id ?? '',
    status: raw.status ?? '',
    success: Boolean(raw.success),
    username: raw.username ?? raw.operator ?? '',
    startTs: raw.start_ts ?? 0,
    ...(typeof raw.end_ts === 'number' ? { endTs: raw.end_ts } : {}),
    ...(typeof raw.no_op === 'boolean' ? { noOp: raw.no_op } : {}),
    logs: Array.isArray(raw.logs) ? raw.logs.map(normalizeUpdateLog) : [],
  };
}

function normalizeActionResult(raw: KomodoUpdateRaw, fallbackOp: string): HomelabActionResult {
  return {
    ok: true,
    updateId: extractId(raw),
    operation: raw.operation ?? fallbackOp,
    status: raw.status ?? 'Complete',
    success: Boolean(raw.success),
  };
}

function mapKomodoError(status: number, bodyText: string, kind: string, action: string): HttpError {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown; trace?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) detail = parsed.error.trim();
    else if (Array.isArray(parsed.trace) && typeof parsed.trace[0] === 'string') detail = parsed.trace[0];
  } catch {
    detail = bodyText.trim().slice(0, 300);
  }
  const msg = detail || `Komodo ${kind}/${action} failed with HTTP ${status}`;
  if (status === 404) return notFound(msg, 'komodo_not_found');
  if (status === 400) return badRequest(msg, 'komodo_bad_request');
  if (status === 422) return unprocessable(msg, 'komodo_unprocessable');
  return new HttpError(502, msg, { code: 'komodo_error', upstreamStatus: status });
}

function mapPatchToKomodoConfig(patch: HomelabStackConfigPatch): Record<string, unknown> {
  return {
    ...(patch.fileContents !== undefined ? { file_contents: patch.fileContents } : {}),
    ...(patch.autoUpdate !== undefined ? { auto_update: patch.autoUpdate } : {}),
    ...(patch.pollForUpdates !== undefined ? { poll_for_updates: patch.pollForUpdates } : {}),
    ...(patch.autoUpdateSkipServices !== undefined ? { auto_update_skip_services: patch.autoUpdateSkipServices } : {}),
  };
}

/** Creates a Komodo Core v2.4.0 API client speaking `POST /{read,write,execute}/{Action}`. */
export function createKomodoClient(opts: KomodoClientOptions): KomodoClient {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const baseNow = opts.now ?? Date.now;
  const baseSleep = opts.sleep ?? defaultSleep;
  const basePollMs = opts.pollIntervalMs ?? DEFAULT_UPDATE_POLL_MS;
  const baseTimeoutMs = opts.updateTimeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS;

  async function call<T>(kind: 'read' | 'write' | 'execute', action: string, params: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}/${kind}/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': opts.apiKey,
          'x-api-secret': opts.apiSecret,
        },
        body: JSON.stringify(params),
      });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      throw badGateway(`Komodo request failed: ${msg}`, 'komodo_unreachable', cause);
    }
    const text = await res.text();
    if (!res.ok) throw mapKomodoError(res.status, text, kind, action);
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch (cause) {
      throw badGateway(`Komodo ${kind}/${action} returned invalid JSON`, 'komodo_invalid_json', cause);
    }
  }

  const stackExec = async (action: string, stack: string, services?: string[]) =>
    normalizeActionResult(await call<KomodoUpdateRaw>('execute', action, { stack, ...(services?.length ? { services } : {}) }), action);

  const listStacks = async (): Promise<HomelabStack[]> =>
    (await call<KomodoStackListItemRaw[]>('read', 'ListStacks', { page: 0, limit: 0 }))
      .map(normalizeStack)
      .sort((a, b) => a.name.localeCompare(b.name));

  const listFullStacks = async (): Promise<HomelabStackDetail[]> =>
    (await call<KomodoStackDetailRaw[]>('read', 'ListFullStacks', { page: 0, limit: 0 }))
      .map((raw) => normalizeStackDetail(raw))
      .sort((a, b) => a.name.localeCompare(b.name));

  const getUpdate = async (id: string): Promise<HomelabActionResult> =>
    normalizeActionResult(await call<KomodoUpdateRaw>('read', 'GetUpdate', { id }), 'Update');

  const getUpdateDetail = async (id: string): Promise<HomelabUpdateDetail> =>
    normalizeUpdateDetail(await call<KomodoUpdateRaw>('read', 'GetUpdate', { id }));

  async function waitForUpdate(id: string, waitOpts: WaitForUpdateOptions = {}): Promise<HomelabActionResult> {
    const pollMs = Math.max(1, waitOpts.pollIntervalMs ?? basePollMs);
    const timeoutMs = Math.max(0, waitOpts.timeoutMs ?? baseTimeoutMs);
    const clock = waitOpts.now ?? baseNow;
    const sleep = waitOpts.sleep ?? baseSleep;
    const start = clock();
    let sleptMs = 0;
    const pause = async (): Promise<boolean> => {
      const remaining = timeoutMs - Math.max(clock() - start, sleptMs);
      if (remaining <= 0) return false;
      const delay = Math.min(pollMs, remaining);
      await sleep(delay);
      sleptMs += delay;
      return true;
    };
    let latest: HomelabActionResult | undefined = waitOpts.initial;
    while (!latest || !isCompleteUpdateStatus(latest.status)) {
      if (latest && !(await pause())) return { ...latest, timedOut: true };
      try {
        latest = await getUpdate(id);
      } catch (err) {
        if (!isTransientUpdateError(err)) throw err;
        if (!latest && !(await pause())) throw err;
      }
    }
    return latest;
  }

  const matchSummary = (stacks: readonly HomelabStack[], raw: KomodoStackDetailRaw): HomelabStack | undefined => {
    const id = extractId(raw);
    const name = raw.name ?? '';
    return stacks.find((s) => (id && s.id === id) || (name && s.name === name));
  };

  return {
    baseUrl,
    listServers: async () => (await call<KomodoServerRaw[]>('read', 'ListServers', { page: 0, limit: 0 })).map(normalizeServer),
    listStacks,
    listFullStacks,
    getStack: async (stack) => {
      const [raw, stacks] = await Promise.all([call<KomodoStackDetailRaw>('read', 'GetStack', { stack }), listStacks()]);
      return normalizeStackDetail(raw, matchSummary(stacks, raw));
    },
    updateStack: async (id, patch) => {
      const raw = await call<KomodoStackDetailRaw>('write', 'UpdateStack', { id, config: mapPatchToKomodoConfig(patch) });
      const stacks = await listStacks();
      return normalizeStackDetail(raw, matchSummary(stacks, raw));
    },
    listContainers: async (server) =>
      (await call<KomodoContainerRaw[]>('read', 'ListContainers', { server }))
        .map((c) => normalizeContainer(c, server))
        .sort((a, b) => a.name.localeCompare(b.name)),
    getContainerLog: async (server, container, tail) => {
      const raw = await call<KomodoContainerLogRaw>('read', 'GetContainerLog', { server, container, tail });
      return { server, container, stdout: raw.stdout ?? '', stderr: raw.stderr ?? '' };
    },
    listUpdates: async (page = 0) => {
      const raw = await call<KomodoUpdatesPageRaw>('read', 'ListUpdates', { page });
      const updates = (raw.updates ?? []).map((u) => ({
        id: extractId(u),
        operation: u.operation ?? '',
        targetType: u.target?.type ?? '',
        targetId: u.target?.id ?? '',
        status: u.status ?? '',
        success: Boolean(u.success),
        username: u.username ?? '',
        startTs: u.start_ts ?? 0,
        ...(typeof u.end_ts === 'number' ? { endTs: u.end_ts } : {}),
      }));
      return { updates, nextPage: typeof raw.next_page === 'number' ? raw.next_page : null };
    },
    getUpdate,
    getUpdateDetail,
    waitForUpdate,
    checkStackForUpdate: async (stack, opts) => {
      const raw = await call<KomodoCheckUpdateRaw>('write', 'CheckStackForUpdate', {
        stack,
        ...(opts?.skipAutoUpdate ? { skip_auto_update: true } : {}),
      });
      const services = normalizeServices(raw.services);
      return { stack: raw.stack ?? stack, services, updatesAvailable: countUpdates(services) };
    },
    deployStack: (stack, services) => stackExec('DeployStack', stack, services),
    pullStack: (stack, services) => stackExec('PullStack', stack, services),
    restartStack: (stack, services) => stackExec('RestartStack', stack, services),
    containerAction: async (action, server, container) =>
      normalizeActionResult(await call<KomodoUpdateRaw>('execute', CONTAINER_ACTIONS[action], { server, container }), CONTAINER_ACTIONS[action]),
    backupCoreDatabase: async () =>
      normalizeActionResult(await call<KomodoUpdateRaw>('execute', 'BackupCoreDatabase', {}), 'BackupCoreDatabase'),
  };
}
