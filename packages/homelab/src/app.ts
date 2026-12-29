import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest,
  checkedSettings,
  createMcpHandler,
  HttpError,
  methodNotAllowed,
  notFound,
  safeDecode,
  sendError,
  serviceHttp,
  unprocessable,
  type App,
  type AppContext,
  type TriggerActionResult,
} from '@quack/sdk';
import { createKomodoClient, type KomodoClient } from './komodo.ts';
import { createHomelabService, homelabSettingsProblems, type HomelabService } from './service.ts';
import { homelabMcpTools } from './tools.ts';
import type { ContainerAction, HomelabSettings, HomelabStackConfigPatch, StackAction } from './types.ts';
import { createKomodoWebhook, type WebhookSetTimer } from './webhook.ts';

export type HomelabAppDeps = {
  fetch?: typeof fetch;
  client?: KomodoClient;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  setTimer?: WebhookSetTimer;
  updatePollIntervalMs?: number;
  updateTimeoutMs?: number;
  webhookDebounceMs?: number;
  webhookMaxWaitMs?: number;
  unhealthyGraceMs?: number;
};

const http = serviceHttp();
const PATCH_STACK_KEYS = new Set(['fileContents', 'autoUpdate', 'pollForUpdates', 'autoUpdateSkipServices']);
const SERVICES_BODY_KEYS = new Set(['services']);
const SERVER_BODY_KEYS = new Set(['server']);

function decodeSegment(raw: string, label: string): string {
  const decoded = safeDecode(raw);
  if (!decoded || !decoded.trim()) throw badRequest(`invalid ${label}`);
  return decoded;
}

function parseIntParam(raw: string | null, opts: { name: string; fallback: number; min: number; max?: number }): number {
  if (raw === null || raw === '') return opts.fallback;
  if (!/^\d+$/.test(raw)) throw badRequest(`${opts.name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < opts.min || (opts.max !== undefined && value > opts.max)) {
    const range = opts.max !== undefined ? `between ${opts.min} and ${opts.max}` : `>= ${opts.min}`;
    throw badRequest(`${opts.name} must be an integer ${range}`);
  }
  return value;
}

function parseStringArrayField(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string' || !item.trim())) {
    throw unprocessable(`${field} must be an array of non-empty strings`, 'invalid_field');
  }
  return raw.map((item) => (item as string).trim());
}

async function parsePatchStackBody(req: IncomingMessage): Promise<HomelabStackConfigPatch> {
  const body = await http.jsonObject(req, { allowedKeys: PATCH_STACK_KEYS });
  const patch: HomelabStackConfigPatch = {};
  if (body.fileContents !== undefined) {
    if (typeof body.fileContents !== 'string') throw unprocessable('fileContents must be a string', 'invalid_field');
    patch.fileContents = body.fileContents;
  }
  if (body.autoUpdate !== undefined) {
    if (typeof body.autoUpdate !== 'boolean') throw unprocessable('autoUpdate must be a boolean', 'invalid_field');
    patch.autoUpdate = body.autoUpdate;
  }
  if (body.pollForUpdates !== undefined) {
    if (typeof body.pollForUpdates !== 'boolean') throw unprocessable('pollForUpdates must be a boolean', 'invalid_field');
    patch.pollForUpdates = body.pollForUpdates;
  }
  if (body.autoUpdateSkipServices !== undefined) {
    patch.autoUpdateSkipServices = parseStringArrayField(body.autoUpdateSkipServices, 'autoUpdateSkipServices');
  }
  if (!Object.keys(patch).length) throw unprocessable('at least one updatable stack field is required', 'empty_patch');
  return patch;
}

async function parseServicesBody(req: IncomingMessage): Promise<string[] | undefined> {
  const body = await http.jsonObject(req, { optional: true, allowedKeys: SERVICES_BODY_KEYS });
  return body.services !== undefined ? parseStringArrayField(body.services, 'services') : undefined;
}

async function parseServerBody(req: IncomingMessage): Promise<string | undefined> {
  const body = await http.jsonObject(req, { optional: true, allowedKeys: SERVER_BODY_KEYS });
  if (body.server === undefined) return undefined;
  if (typeof body.server !== 'string' || !body.server.trim()) throw unprocessable('server must be a non-empty string', 'invalid_field');
  return body.server.trim();
}

function resolveKomodoClient(settings: HomelabSettings, env: NodeJS.ProcessEnv, deps: HomelabAppDeps): KomodoClient | undefined {
  if (deps.client) return deps.client;
  const baseUrl = settings.komodoUrl?.trim() || env.KOMODO_URL?.trim() || '';
  const apiKey = env.KOMODO_API_KEY?.trim() || '';
  const apiSecret = env.KOMODO_API_SECRET?.trim() || '';
  if (!baseUrl || !apiKey || !apiSecret) return undefined;
  return createKomodoClient({
    baseUrl,
    apiKey,
    apiSecret,
    fetch: deps.fetch,
    now: deps.now,
    sleep: deps.sleep,
    pollIntervalMs: deps.updatePollIntervalMs,
    updateTimeoutMs: deps.updateTimeoutMs,
  });
}

async function handleStackRoute(service: HomelabService, pathname: string, method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const detailMatch = /^\/stacks\/([^/]+)$/.exec(pathname);
  if (detailMatch) {
    const id = decodeSegment(detailMatch[1]!, 'stack id');
    if (method === 'GET') { http.send(res, 200, await service.getStack(id)); return true; }
    if (method === 'PATCH') { http.send(res, 200, await service.updateStack(id, await parsePatchStackBody(req))); return true; }
    methodNotAllowed(res, 'GET, PATCH');
    return true;
  }
  const checkMatch = /^\/stacks\/([^/]+)\/check-updates$/.exec(pathname);
  if (checkMatch) {
    if (method !== 'POST') { methodNotAllowed(res, 'POST'); return true; }
    http.send(res, 200, await service.checkStackUpdates(decodeSegment(checkMatch[1]!, 'stack id'), { skipAutoUpdate: true }));
    return true;
  }
  const actionMatch = /^\/stacks\/([^/]+)\/(deploy|pull|restart)$/.exec(pathname);
  if (actionMatch) {
    if (method !== 'POST') { methodNotAllowed(res, 'POST'); return true; }
    const id = decodeSegment(actionMatch[1]!, 'stack id');
    const action = actionMatch[2] as StackAction;
    http.send(res, 200, await service.runStackAction(action, id, await parseServicesBody(req)));
    return true;
  }
  return false;
}

async function handleContainerRoute(service: HomelabService, url: URL, method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const logsMatch = /^\/containers\/([^/]+)\/logs$/.exec(url.pathname);
  if (logsMatch) {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return true; }
    const name = decodeSegment(logsMatch[1]!, 'container name');
    const tail = parseIntParam(url.searchParams.get('tail'), { name: 'tail', fallback: 100, min: 1, max: 500 });
    const server = url.searchParams.get('server')?.trim() || undefined;
    http.send(res, 200, await service.getContainerLogs(name, { server, tail }));
    return true;
  }
  const actionMatch = /^\/containers\/([^/]+)\/(start|stop|restart)$/.exec(url.pathname);
  if (actionMatch) {
    if (method !== 'POST') { methodNotAllowed(res, 'POST'); return true; }
    const name = decodeSegment(actionMatch[1]!, 'container name');
    const action = actionMatch[2] as ContainerAction;
    http.send(res, 200, await service.runContainerAction(action, name, await parseServerBody(req)));
    return true;
  }
  return false;
}

async function handleTopLevelRoute(service: HomelabService, url: URL, method: string, res: ServerResponse): Promise<boolean> {
  if (url.pathname === '/overview') {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return true; }
    http.send(res, 200, await service.getOverview());
    return true;
  }
  if (url.pathname === '/check-updates') {
    if (method !== 'POST') { methodNotAllowed(res, 'POST'); return true; }
    http.send(res, 200, await service.checkAllUpdates({ skipAutoUpdate: true }));
    return true;
  }
  if (url.pathname === '/updates') {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return true; }
    const page = parseIntParam(url.searchParams.get('page'), { name: 'page', fallback: 0, min: 0 });
    http.send(res, 200, await service.listUpdates(page));
    return true;
  }
  const updateDetailMatch = /^\/updates\/([^/]+)$/.exec(url.pathname);
  if (updateDetailMatch) {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return true; }
    http.send(res, 200, await service.getUpdate(decodeSegment(updateDetailMatch[1]!, 'update id')));
    return true;
  }
  if (url.pathname === '/backup') {
    if (method !== 'POST') { methodNotAllowed(res, 'POST'); return true; }
    http.send(res, 200, await service.backupDatabase());
    return true;
  }
  return false;
}

/** Creates the in-process `/apps/homelab/*` app backed by Komodo Core v2.4.0. */
export function createHomelabApp(
  ctx: Pick<AppContext, 'settings' | 'env' | 'emit'>,
  deps: HomelabAppDeps = {},
): App {
  const settings = checkedSettings<HomelabSettings | undefined>('homelab', ctx.settings, homelabSettingsProblems) ?? {};
  const client = resolveKomodoClient(settings, ctx.env, deps);
  const service = createHomelabService({
    client,
    defaultServer: settings.defaultServer?.trim() || undefined,
    emit: ctx.emit,
    now: deps.now,
    sleep: deps.sleep,
    updatePollIntervalMs: deps.updatePollIntervalMs,
    updateTimeoutMs: deps.updateTimeoutMs,
  });
  const webhook = createKomodoWebhook({
    secret: ctx.env.HOMELAB_WEBHOOK_SECRET,
    emit: ctx.emit,
    now: deps.now,
    setTimer: deps.setTimer,
    updateDebounceMs: deps.webhookDebounceMs ?? settings.webhookDebounceMs,
    updateMaxWaitMs: deps.webhookMaxWaitMs,
    unhealthyGraceMs: deps.unhealthyGraceMs ?? settings.unhealthyGraceMs,
  });
  const mcp = createMcpHandler({
    name: 'quack-homelab',
    version: '1.0.0',
    tools: homelabMcpTools(service),
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://homelab');
    if (url.pathname === '/mcp') return mcp(req, res);
    const method = (req.method ?? 'GET').toUpperCase();
    try {
      if (url.pathname === '/webhook') {
        if (method !== 'POST') { methodNotAllowed(res, 'POST'); return; }
        await webhook.handle(req, url, res);
        return;
      }
      if (await handleTopLevelRoute(service, url, method, res)) return;
      if (await handleStackRoute(service, url.pathname, method, req, res)) return;
      if (await handleContainerRoute(service, url, method, req, res)) return;
      throw notFound('not found');
    } catch (err) {
      sendError(res, err);
    }
  }

  async function invokeAction(name: string): Promise<TriggerActionResult> {
    try {
      if (name === 'check_updates') {
        const result = await service.checkAllUpdates({ skipAutoUpdate: true });
        return { ok: true, status: 200, data: result as unknown as Record<string, unknown> };
      }
      if (name === 'backup_db') {
        const result = await service.backupDatabase();
        return { ok: true, status: 200, data: result as unknown as Record<string, unknown> };
      }
      return { ok: false, status: 404, detail: `unknown homelab action: ${name}` };
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 502;
      return { ok: false, status, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  return { handle, invokeAction, stop: () => webhook.stop() };
}
