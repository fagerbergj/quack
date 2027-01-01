import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest,
  checkedSettings,
  methodNotAllowed,
  notFound,
  safeDecode,
  sendError,
  serviceHttp,
  type App,
  type AppContext,
} from '@quack/sdk';
import { resolveComputerDrivers, type ComputerDriver } from './driver.ts';
import { computerUseSettingsProblems, DEFAULT_ALLOWED_HOSTS, normalizeAndroidPackageTarget, parseAllowedHosts, type ComputerUrlLookup } from './policy.ts';
import { createComputerUseService, type ComputerUseService } from './service.ts';
import type {
  ComputerActionInput,
  ComputerColorScheme,
  ComputerDriverKind,
  ComputerImageFormat,
  ComputerOpenInput,
  ComputerScreenshotOptions,
  ComputerUseSettings,
  ComputerViewportPreset,
  PlaytestStartInput,
} from './types.ts';

export type ComputerUseAppDeps = {
  driver?: ComputerDriver;
  drivers?: Partial<Record<ComputerDriverKind, ComputerDriver>>;
  fetch?: typeof fetch;
  lookup?: ComputerUrlLookup;
  timeoutMs?: number;
  now?: () => number;
};

const http = serviceHttp();
const VALID_DRIVERS = new Set<ComputerDriverKind>(['browser', 'android']);
const VALID_PRESETS = new Set<ComputerViewportPreset>(['desktop', 'mobile']);
const VALID_SCHEMES = new Set<ComputerColorScheme>(['light', 'dark']);
const VALID_FORMATS = new Set<ComputerImageFormat>(['jpeg', 'png']);

function decodeSessionId(raw: string): string {
  const decoded = safeDecode(raw);
  if (!decoded || !decoded.trim()) throw badRequest('invalid session id');
  return decoded.trim();
}

const optString = (raw: unknown): string | undefined => (typeof raw === 'string' && raw.trim() ? raw.trim() : undefined);

function optBool(raw: unknown, field: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') throw badRequest(`${field} must be a boolean`);
  return raw;
}

function optQueryBool(raw: string | null): boolean | undefined {
  if (raw === null || raw === '') return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw badRequest(`invalid boolean query parameter "${raw}"`);
}

function optInt(raw: unknown, field: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
    throw badRequest(`${field} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function optEnum<T extends string>(raw: unknown, allowed: ReadonlySet<T>, field: string): T | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !allowed.has(raw as T)) {
    throw badRequest(`${field} must be one of: ${[...allowed].join(', ')}`);
  }
  return raw as T;
}

function parseAndroidOpenFields(body: Record<string, unknown>): Pick<ComputerOpenInput, 'driver' | 'device' | 'package' | 'activity' | 'apkUrl' | 'apkPath' | 'clearData'> {
  const driver = optEnum(body.driver, VALID_DRIVERS, 'driver');
  const device = optString(body.device);
  const pkg = optString(body.package);
  const activity = optString(body.activity);
  const apkUrl = optString(body.apkUrl);
  const apkPath = optString(body.apkPath);
  const clearData = optBool(body.clearData, 'clearData');
  return {
    ...(driver && { driver }),
    ...(device && { device }),
    ...(pkg && { package: pkg }),
    ...(activity && { activity }),
    ...(apkUrl && { apkUrl }),
    ...(apkPath && { apkPath }),
    ...(clearData !== undefined && { clearData }),
  };
}

function parseViewportOpenFields(body: Record<string, unknown>): Pick<ComputerOpenInput, 'preset' | 'width' | 'height' | 'colorScheme' | 'hasTouch' | 'grid' | 'gridStep' | 'waitMs' | 'format'> {
  const preset = optEnum(body.preset, VALID_PRESETS, 'preset');
  const width = optInt(body.width, 'width', 200, 3840);
  const height = optInt(body.height, 'height', 200, 2160);
  const colorScheme = optEnum(body.colorScheme, VALID_SCHEMES, 'colorScheme');
  const hasTouch = optBool(body.hasTouch, 'hasTouch');
  const grid = optBool(body.grid, 'grid');
  const gridStep = optInt(body.gridStep, 'gridStep', 20, 500);
  const waitMs = optInt(body.waitMs, 'waitMs', 0, 30_000);
  const format = optEnum(body.format, VALID_FORMATS, 'format');
  return {
    ...(preset && { preset }),
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    ...(colorScheme && { colorScheme }),
    ...(hasTouch !== undefined && { hasTouch }),
    ...(grid !== undefined && { grid }),
    ...(gridStep !== undefined && { gridStep }),
    ...(waitMs !== undefined && { waitMs }),
    ...(format && { format }),
  };
}

function parseOpenBody(body: Record<string, unknown>): ComputerOpenInput {
  const androidFields = parseAndroidOpenFields(body);
  const url = optString(body.url) ?? (androidFields.package ? normalizeAndroidPackageTarget(androidFields.package, androidFields.activity) : undefined);
  if (!url) throw badRequest('url or package is required');
  const id = optString(body.id);
  return {
    url,
    ...(id && { id }),
    ...androidFields,
    ...parseViewportOpenFields(body),
  };
}

function parseActionBody(body: Record<string, unknown>): ComputerActionInput {
  const actions = body.actions ?? (typeof body.type === 'string' ? body : undefined);
  if (actions === undefined) throw badRequest('actions is required');
  const waitAfterMs = optInt(body.waitAfterMs, 'waitAfterMs', 0, 30_000);
  const grid = optBool(body.grid, 'grid');
  const gridStep = optInt(body.gridStep, 'gridStep', 20, 500);
  const format = optEnum(body.format, VALID_FORMATS, 'format');
  return {
    actions: actions as ComputerActionInput['actions'],
    ...(waitAfterMs !== undefined && { waitAfterMs }),
    ...(grid !== undefined && { grid }),
    ...(gridStep !== undefined && { gridStep }),
    ...(format && { format }),
  };
}

function parsePlaytestBody(body: Record<string, unknown>): PlaytestStartInput {
  const url = optString(body.url);
  if (!url) throw badRequest('url is required');
  const driver = optEnum(body.driver, VALID_DRIVERS, 'driver');
  const game = optString(body.game);
  const notes = optString(body.notes);
  const preset = optEnum(body.preset, VALID_PRESETS, 'preset');
  return {
    url,
    ...(driver && { driver }),
    ...(game && { game }),
    ...(notes && { notes }),
    ...(preset && { preset }),
  };
}

function parseScreenshotQuery(params: URLSearchParams): ComputerScreenshotOptions {
  const fresh = optQueryBool(params.get('fresh'));
  const grid = optQueryBool(params.get('grid'));
  const gridStepRaw = params.get('gridStep');
  const gridStep = gridStepRaw !== null && gridStepRaw !== '' ? optInt(gridStepRaw, 'gridStep', 20, 500) : undefined;
  const format = optEnum(params.get('format'), VALID_FORMATS, 'format');
  return {
    ...(fresh !== undefined && { fresh }),
    ...(grid !== undefined && { grid }),
    ...(gridStep !== undefined && { gridStep }),
    ...(format && { format }),
  };
}

async function handleSessionSubroute(
  service: ComputerUseService,
  id: string,
  sub: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (sub === 'frame') {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return true; }
    const frame = await service.screenshotBinary(id, parseScreenshotQuery(url.searchParams));
    res.writeHead(200, { 'content-type': frame.mimeType, 'cache-control': 'no-store' }).end(frame.buffer);
    return true;
  }
  if (sub === 'screenshot') {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return true; }
    http.send(res, 200, await service.screenshot(id, parseScreenshotQuery(url.searchParams)));
    return true;
  }
  if (sub === 'logs') {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return true; }
    http.send(res, 200, await service.getLogs(id));
    return true;
  }
  if (sub === 'dom-hint') {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return true; }
    http.send(res, 200, await service.getDomHints(id));
    return true;
  }
  if (sub === 'action') {
    if (method !== 'POST') { methodNotAllowed(res, 'POST'); return true; }
    http.send(res, 200, await service.runActions(id, parseActionBody(await http.jsonObject(req))));
    return true;
  }
  return false;
}

async function handleSessionRoute(
  service: ComputerUseService,
  url: URL,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const subMatch = /^\/sessions\/([^/]+)\/(frame|screenshot|logs|dom-hint|action)$/.exec(url.pathname);
  if (subMatch) {
    return handleSessionSubroute(service, decodeSessionId(subMatch[1]!), subMatch[2]!, method, url, req, res);
  }
  const singleMatch = /^\/sessions\/([^/]+)$/.exec(url.pathname);
  if (singleMatch) {
    if (method !== 'DELETE') { methodNotAllowed(res, 'DELETE'); return true; }
    http.send(res, 200, await service.closeSession(decodeSessionId(singleMatch[1]!)));
    return true;
  }
  return false;
}

/** Creates the in-process `/apps/computer-use/*` app backed by Browser and/or Android sidecars. */
export function createComputerUseApp(
  ctx: Pick<AppContext, 'settings' | 'env' | 'distributorUrl' | 'fetch'>,
  deps: ComputerUseAppDeps = {},
): App {
  const settings = checkedSettings<ComputerUseSettings | undefined>('computer-use', ctx.settings, computerUseSettingsProblems) ?? {};
  const resolved = resolveComputerDrivers(settings, ctx.env, deps);
  const allowedHostsRaw = settings.allowedHosts ?? ctx.env.COMPUTER_USE_ALLOWED_HOSTS ?? DEFAULT_ALLOWED_HOSTS;
  const service = createComputerUseService({
    drivers: resolved.drivers,
    driverReasons: resolved.reasons,
    driverKind: resolved.defaultKind,
    unconfiguredReason: resolved.reasons[resolved.defaultKind],
    allowedHosts: parseAllowedHosts(allowedHostsRaw),
    allowPublicUrls: Boolean(settings.allowPublicUrls),
    defaultGrid: settings.defaultGrid ?? false,
    ...(deps.lookup && { lookup: deps.lookup }),
    distributorUrl: ctx.distributorUrl,
    distributorFetch: ctx.fetch,
    now: deps.now,
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://computer-use');
    const method = (req.method ?? 'GET').toUpperCase();
    try {
      if (url.pathname === '/overview') {
        if (method !== 'GET') { methodNotAllowed(res, 'GET'); return; }
        http.send(res, 200, await service.getOverview());
        return;
      }
      if (url.pathname === '/sessions') {
        if (method === 'GET') { http.send(res, 200, await service.listSessions()); return; }
        if (method === 'POST') { http.send(res, 200, await service.openSession(parseOpenBody(await http.jsonObject(req)))); return; }
        if (method === 'DELETE') { http.send(res, 200, await service.closeAllSessions()); return; }
        methodNotAllowed(res, 'GET, POST, DELETE');
        return;
      }
      if (url.pathname === '/playtest') {
        if (method !== 'POST') { methodNotAllowed(res, 'POST'); return; }
        http.send(res, 200, await service.startPlaytest(parsePlaytestBody(await http.jsonObject(req))));
        return;
      }
      if (await handleSessionRoute(service, url, method, req, res)) return;
      throw notFound('not found');
    } catch (err) {
      sendError(res, err);
    }
  }

  return { handle };
}
