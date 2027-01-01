import { HttpError } from '@quack/sdk';
import type {
  ComputerActionInput,
  ComputerActionResult,
  ComputerBinaryScreenshot,
  ComputerCloseResult,
  ComputerDomHintsResponse,
  ComputerDriverKind,
  ComputerHealth,
  ComputerLogs,
  ComputerOpenInput,
  ComputerOpenResult,
  ComputerScreenshotOptions,
  ComputerScreenshotResponse,
  ComputerSessionsResponse,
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
    listSessions: () => requestJson<ComputerSessionsResponse>('/sessions', 'list sessions'),
    openSession: (input) => requestJson<ComputerOpenResult>('/sessions', 'open session', { method: 'POST', body: input }),
    runActions: (id, input) => requestJson<ComputerActionResult>(`/sessions/${seg(id)}/action`, 'run actions', { method: 'POST', body: input }),
    screenshot: (id, sOpts) => requestJson<ComputerScreenshotResponse>(`/sessions/${seg(id)}/screenshot${buildScreenshotQuery(sOpts, 'base64')}`, 'screenshot'),
    screenshotBinary: (id, sOpts) => requestBinary(`/sessions/${seg(id)}/screenshot${buildScreenshotQuery(sOpts)}`, 'frame'),
    getLogs: (id) => requestJson<ComputerLogs>(`/sessions/${seg(id)}/logs`, 'logs'),
    getDomHints: (id) => requestJson<ComputerDomHintsResponse>(`/sessions/${seg(id)}/dom-hint`, 'dom hints'),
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
