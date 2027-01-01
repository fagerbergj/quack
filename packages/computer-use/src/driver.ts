import { HttpError } from '@quack/sdk';
import type {
  ComputerActionInput,
  ComputerActionLogEntry,
  ComputerActionResult,
  ComputerBinaryScreenshot,
  ComputerCloseResult,
  ComputerConsoleEntry,
  ComputerDomHintsResponse,
  ComputerDriverKind,
  ComputerHealth,
  ComputerLogs,
  ComputerNetworkError,
  ComputerOpenInput,
  ComputerOpenResult,
  ComputerPageError,
  ComputerRecentErrors,
  ComputerScreenshotOptions,
  ComputerScreenshotResponse,
  ComputerSessionErrorCounts,
  ComputerSessionsResponse,
  ComputerSessionSummary,
  ComputerUseSettings,
} from './types.ts';

export type ComputerDriver = {
  readonly kind: ComputerDriverKind;
  health(): Promise<ComputerHealth>;
  listSessions(): Promise<ComputerSessionsResponse>;
  openSession(input: ComputerOpenInput): Promise<ComputerOpenResult>;
  runActions(id: string, input: ComputerActionInput): Promise<ComputerActionResult>;
  screenshot(id: string, opts?: ComputerScreenshotOptions): Promise<ComputerScreenshotResponse>;
  screenshotBinary(id: string, opts?: ComputerScreenshotOptions): Promise<ComputerBinaryScreenshot>;
  getLogs(id: string): Promise<ComputerLogs>;
  getDomHints(id: string): Promise<ComputerDomHintsResponse>;
  closeSession(id: string): Promise<ComputerCloseResult>;
};

export type PlaywrightDriverOptions = {
  baseUrl: string;
  apiToken?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 45_000;
const HEALTH_TIMEOUT_MS = 10_000;
const PASSTHROUGH_STATUSES = new Set([400, 404, 409, 422, 429]);

function buildScreenshotQuery(opts: ComputerScreenshotOptions | undefined, encoding?: 'base64'): string {
  const params = new URLSearchParams();
  if (opts?.fresh !== undefined) params.set('fresh', String(opts.fresh));
  if (opts?.grid !== undefined) params.set('grid', String(opts.grid));
  if (opts?.gridStep !== undefined) params.set('gridStep', String(opts.gridStep));
  if (opts?.format) params.set('format', opts.format);
  if (encoding) params.set('encoding', encoding);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

async function readErrorMessage(res: Response): Promise<string> {
  const raw = await res.text().catch(() => '');
  if (!raw) return `HTTP ${res.status}`;
  try {
    const parsed = JSON.parse(raw) as { error?: unknown; detail?: unknown; message?: unknown };
    const msg = parsed.error ?? parsed.detail ?? parsed.message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  } catch {
    // Plain-text body fallback below.
  }
  return raw.slice(0, 300);
}

async function upstreamError(res: Response, action: string): Promise<HttpError> {
  const detail = await readErrorMessage(res);
  const status = PASSTHROUGH_STATUSES.has(res.status) ? res.status : 502;
  return new HttpError(status, `computer-use ${action} failed (HTTP ${res.status}): ${detail}`, {
    code: 'computer_use_upstream_error',
  });
}

function networkError(err: unknown, action: string): HttpError {
  if (err instanceof HttpError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  return new HttpError(502, `computer-use ${action} unreachable: ${msg}`, { code: 'computer_use_unreachable' });
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const finiteNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function normalizeErrorCounts(raw: Record<string, unknown>): {
  errorCount?: number;
  errorCounts?: ComputerSessionErrorCounts;
} {
  const counts = isRecord(raw.errorCounts) ? (raw.errorCounts as ComputerSessionErrorCounts) : undefined;
  const rawCount = finiteNum(raw.errorCount);
  if (counts) {
    const total = (counts.console ?? 0) + (counts.page ?? 0) + (counts.network ?? 0);
    return { errorCounts: counts, errorCount: rawCount ?? total };
  }
  if (rawCount !== undefined) {
    const count = Math.max(0, rawCount);
    return { errorCount: count, errorCounts: { console: count, page: 0, network: 0 } };
  }
  return {};
}

function normalizeSession(raw: unknown): ComputerSessionSummary {
  if (!isRecord(raw)) return { id: '', url: '', width: 0, height: 0 };
  const vp = isRecord(raw.viewport) ? raw.viewport : undefined;
  const width = finiteNum(raw.width) ?? finiteNum(vp?.width) ?? 0;
  const height = finiteNum(raw.height) ?? finiteNum(vp?.height) ?? 0;
  const lastActivityAt = optStr(raw.lastActivityAt) ?? optStr(raw.lastActiveAt);
  return {
    ...(raw as ComputerSessionSummary),
    id: optStr(raw.id) ?? '',
    url: optStr(raw.url) ?? '',
    width,
    height,
    ...(lastActivityAt !== undefined && { lastActivityAt }),
    ...normalizeErrorCounts(raw),
  };
}

function normalizeTimestamp<T extends { timestamp?: string }>(raw: unknown, fallback: T): T {
  if (!isRecord(raw)) return fallback;
  const timestamp = optStr(raw.timestamp) ?? optStr(raw.at);
  return { ...(raw as T), ...(timestamp !== undefined && { timestamp }) };
}

function normalizeNetworkError(raw: unknown): ComputerNetworkError {
  if (!isRecord(raw)) return { url: '' };
  const failureText = optStr(raw.failureText) ?? optStr(raw.failure);
  const timestamp = optStr(raw.timestamp) ?? optStr(raw.at);
  return {
    ...(raw as ComputerNetworkError),
    ...(failureText !== undefined && { failureText }),
    ...(timestamp !== undefined && { timestamp }),
  };
}

function normalizeActionEntry(raw: unknown): ComputerActionLogEntry {
  if (!isRecord(raw)) return { action: {} };
  if (isRecord(raw.action)) return raw as ComputerActionLogEntry;
  const { at, durationMs, error, ...rest } = raw;
  return {
    ...(typeof at === 'string' && { at }),
    action: rest,
    ...(typeof durationMs === 'number' && { durationMs }),
    ...(typeof error === 'string' && { error }),
  };
}

function normalizeRecentErrors(raw: unknown): ComputerRecentErrors {
  const rec = isRecord(raw) ? raw : {};
  return {
    consoleErrors: asArray(rec.consoleErrors).map((e) => normalizeTimestamp<ComputerConsoleEntry>(e, { type: 'error', text: '' })),
    pageErrors: asArray(rec.pageErrors).map((e) => normalizeTimestamp<ComputerPageError>(e, { message: '' })),
    networkErrors: asArray(rec.networkErrors).map(normalizeNetworkError),
  };
}

function normalizeLogs(raw: unknown): ComputerLogs {
  const rec = isRecord(raw) ? raw : {};
  return {
    session: normalizeSession(rec.session),
    console: asArray(rec.console).map((e) => normalizeTimestamp<ComputerConsoleEntry>(e, { type: 'log', text: '' })),
    pageErrors: asArray(rec.pageErrors).map((e) => normalizeTimestamp<ComputerPageError>(e, { message: '' })),
    networkErrors: asArray(rec.networkErrors).map(normalizeNetworkError),
    actions: asArray(rec.actions).map(normalizeActionEntry),
  };
}

/** Creates a Playwright sidecar `ComputerDriver` speaking the stateful HTTP wire protocol. */
export function createPlaywrightDriver(opts: PlaywrightDriverOptions): ComputerDriver {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = opts.apiToken?.trim() || '';

  function authHeaders(withJson: boolean): Record<string, string> {
    return {
      ...(withJson && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }),
    };
  }

  async function requestJson<T>(
    path: string,
    action: string,
    init: { method?: string; body?: unknown; auth?: boolean; timeout?: number } = {},
  ): Promise<T> {
    const withAuth = init.auth ?? true;
    const hasBody = init.body !== undefined;
    const headers = withAuth ? authHeaders(hasBody) : hasBody ? { 'content-type': 'application/json' } : undefined;
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, {
        method: init.method ?? 'GET',
        ...(headers && Object.keys(headers).length && { headers }),
        ...(hasBody && { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(init.timeout ?? timeoutMs),
      });
    } catch (err) {
      throw networkError(err, action);
    }
    if (!res.ok) throw await upstreamError(res, action);
    return (await res.json()) as T;
  }

  async function requestBinary(path: string, action: string): Promise<ComputerBinaryScreenshot> {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, {
        method: 'GET',
        headers: authHeaders(false),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw networkError(err, action);
    }
    if (!res.ok) throw await upstreamError(res, action);
    const buf = Buffer.from(await res.arrayBuffer());
    const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg';
    return { buffer: buf, mimeType };
  }

  const seg = (id: string) => encodeURIComponent(id);

  return {
    kind: 'browser',
    health: () => requestJson<ComputerHealth>('/health', 'health', { auth: false, timeout: HEALTH_TIMEOUT_MS }),
    listSessions: async () => {
      const res = await requestJson<ComputerSessionsResponse>('/sessions', 'list sessions');
      return { ...res, sessions: asArray(res.sessions).map(normalizeSession) };
    },
    openSession: async (input) => {
      const res = await requestJson<ComputerOpenResult>('/sessions', 'open session', { method: 'POST', body: input });
      return { ...res, session: normalizeSession(res.session), recentErrors: normalizeRecentErrors(res.recentErrors) };
    },
    runActions: async (id, input) => {
      const res = await requestJson<ComputerActionResult>(`/sessions/${seg(id)}/action`, 'run actions', { method: 'POST', body: input });
      return { ...res, session: normalizeSession(res.session), newErrors: normalizeRecentErrors(res.newErrors) };
    },
    screenshot: async (id, sOpts) => {
      const res = await requestJson<ComputerScreenshotResponse>(`/sessions/${seg(id)}/screenshot${buildScreenshotQuery(sOpts, 'base64')}`, 'screenshot');
      return { ...res, session: normalizeSession(res.session) };
    },
    screenshotBinary: (id, sOpts) => requestBinary(`/sessions/${seg(id)}/screenshot${buildScreenshotQuery(sOpts)}`, 'frame'),
    getLogs: async (id) => normalizeLogs(await requestJson<ComputerLogs>(`/sessions/${seg(id)}/logs`, 'logs')),
    getDomHints: async (id) => {
      const res = await requestJson<ComputerDomHintsResponse>(`/sessions/${seg(id)}/dom-hint`, 'dom hints');
      return { ...res, session: normalizeSession(res.session) };
    },
    closeSession: (id) => requestJson<ComputerCloseResult>(`/sessions/${seg(id)}`, 'close session', { method: 'DELETE' }),
  };
}

/** Resolves the configured `ComputerDriver` (ready for a future `driver: 'android'` ADB driver). */
export function resolveComputerDriver(
  settings: ComputerUseSettings,
  env: NodeJS.ProcessEnv,
  deps: { driver?: ComputerDriver; fetch?: typeof fetch; timeoutMs?: number } = {},
): { kind: ComputerDriverKind; driver?: ComputerDriver; reason?: string } {
  const kind: ComputerDriverKind = settings.driver ?? 'browser';
  if (deps.driver) return { kind: deps.driver.kind, driver: deps.driver };
  if (kind === 'android') {
    return {
      kind,
      reason: 'The Android (ADB) Computer Use driver is planned for a future release. Switch driver to "browser" (Playwright Browser) in Settings -> Extensions -> Computer Use.',
    };
  }
  const baseUrl = settings.url?.trim() || env.COMPUTER_USE_URL?.trim() || '';
  if (!baseUrl) {
    return {
      kind,
      reason: 'Set COMPUTER_USE_URL (or configure Computer Use in Settings -> Extensions -> Computer Use) to connect the Playwright sidecar.',
    };
  }
  const apiToken = env.COMPUTER_USE_API_TOKEN?.trim() || '';
  return {
    kind,
    driver: createPlaywrightDriver({ baseUrl, apiToken, fetch: deps.fetch, timeoutMs: deps.timeoutMs }),
  };
}
