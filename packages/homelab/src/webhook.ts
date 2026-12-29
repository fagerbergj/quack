import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { badRequest, HttpError, isPlainObject, safeEqual, serviceHttp, type DomainEvent } from '@quack/sdk';

export type WebhookSetTimer = (fn: () => void, ms: number) => () => void;

export type KomodoWebhookDeps = {
  secret?: string;
  emit?: (event: DomainEvent) => void;
  now?: () => number;
  setTimer?: WebhookSetTimer;
  updateDebounceMs?: number;
  updateMaxWaitMs?: number;
  unhealthyGraceMs?: number;
};

type AutoUpdatedEntry = { stackId?: string; stack: string; server?: string; images: string[] };
type PendingUpdateEntry = { stackId?: string; stack: string; server?: string; service: string; image: string };
type PendingUnhealthy = {
  stackId?: string;
  stack: string;
  server?: string;
  from: string;
  to: string;
  level: string;
  cancel: () => void;
};

type ParsedKomodoAlert = {
  alertType: string;
  payload: Record<string, unknown>;
  level: string;
  resolved: boolean;
};

const DEFAULT_UPDATE_DEBOUNCE_MS = 60_000;
const DEFAULT_UPDATE_MAX_WAIT_MS = 300_000;
const DEFAULT_UNHEALTHY_GRACE_MS = 60_000;
const UNHEALTHY_ALERT_STATES = new Set(['unhealthy', 'dead', 'restarting', 'removing', 'down']);
const http = serviceHttp();

const defaultSetTimer: WebhookSetTimer = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

function str(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function strList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const value = str(item);
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

function extractErrorText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (isPlainObject(raw)) {
    const primary = str(raw.error) || str(raw.message);
    if (primary) return primary;
  }
  return '';
}

function presentedSecret(req: IncomingMessage, url: URL): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  const header = req.headers['x-komodo-webhook-secret'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const queryToken = url.searchParams.get('token') ?? url.searchParams.get('secret');
  return queryToken?.trim() ?? '';
}

function parseKomodoAlert(body: Record<string, unknown>): ParsedKomodoAlert {
  const data = body.data;
  if (!isPlainObject(data) || !str(data.type)) {
    throw badRequest('invalid Komodo alert payload: missing data.type');
  }
  return {
    alertType: str(data.type),
    payload: isPlainObject(data.data) ? data.data : {},
    level: str(body.level) || 'OK',
    resolved: body.resolved === true,
  };
}

function formatUpdatesSummary(autoUpdated: readonly AutoUpdatedEntry[], pending: readonly PendingUpdateEntry[]): string {
  const parts: string[] = [];
  if (autoUpdated.length) {
    const names = autoUpdated.map((e) => e.stack).sort((a, b) => a.localeCompare(b));
    parts.push(`Auto-updated: ${names.join(', ')}`);
  }
  if (pending.length) {
    const byStack = new Map<string, string[]>();
    for (const item of pending) {
      const list = byStack.get(item.stack) ?? [];
      if (item.service && !list.includes(item.service)) list.push(item.service);
      byStack.set(item.stack, list);
    }
    const labels = [...byStack.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([stack, services]) => (services.length ? `${stack} (${services.join(', ')})` : stack));
    parts.push(`Pending: ${labels.join(', ')}`);
  }
  return parts.join('; ');
}

/** Handles Komodo Core Custom Alerter webhook deliveries, coalescing update bursts into domain events. */
export function createKomodoWebhook(deps: KomodoWebhookDeps) {
  const secret = deps.secret?.trim() || undefined;
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? defaultSetTimer;
  const updateDebounceMs = Math.max(0, deps.updateDebounceMs ?? DEFAULT_UPDATE_DEBOUNCE_MS);
  const updateMaxWaitMs = Math.max(updateDebounceMs, deps.updateMaxWaitMs ?? DEFAULT_UPDATE_MAX_WAIT_MS);
  const unhealthyGraceMs = Math.max(0, deps.unhealthyGraceMs ?? DEFAULT_UNHEALTHY_GRACE_MS);

  const autoUpdated = new Map<string, AutoUpdatedEntry>();
  const pendingUpdates = new Map<string, PendingUpdateEntry>();
  const pendingUnhealthy = new Map<string, PendingUnhealthy>();
  let updateAlertCount = 0;
  let updateBatchStartedAt: number | undefined;
  let cancelUpdateTimer: (() => void) | undefined;

  function flushUpdates(): void {
    cancelUpdateTimer?.();
    cancelUpdateTimer = undefined;
    updateBatchStartedAt = undefined;
    if (!autoUpdated.size && !pendingUpdates.size) return;

    const autoList = [...autoUpdated.values()].sort((a, b) => a.stack.localeCompare(b.stack));
    const pendingList = [...pendingUpdates.values()].sort(
      (a, b) => a.stack.localeCompare(b.stack) || a.service.localeCompare(b.service),
    );
    const alertCount = updateAlertCount;
    autoUpdated.clear();
    pendingUpdates.clear();
    updateAlertCount = 0;

    const autoUpdatedStacks = [...new Set(autoList.map((e) => e.stack))];
    const pendingStacks = [...new Set(pendingList.map((e) => e.stack))];
    deps.emit?.({
      id: `homelab.updates.detected:${randomUUID()}`,
      type: 'homelab.updates.detected',
      at: now(),
      data: {
        autoUpdatedCount: autoList.length,
        pendingUpdateCount: pendingList.length,
        alertCount,
        autoUpdatedStacks,
        pendingStacks,
        summary: formatUpdatesSummary(autoList, pendingList),
        autoUpdated: autoList,
        pending: pendingList,
      },
    });
  }

  function scheduleUpdateFlush(): 'emitted' | 'queued' {
    if (updateDebounceMs === 0) {
      flushUpdates();
      return 'emitted';
    }
    const ts = now();
    updateBatchStartedAt ??= ts;
    const remaining = Math.max(0, updateMaxWaitMs - (ts - updateBatchStartedAt));
    const delay = Math.min(updateDebounceMs, remaining);
    cancelUpdateTimer?.();
    if (delay === 0) {
      flushUpdates();
      return 'emitted';
    }
    cancelUpdateTimer = setTimer(flushUpdates, delay);
    return 'queued';
  }

  function recordAutoUpdated(payload: Record<string, unknown>): 'emitted' | 'queued' | 'ignored' {
    const stack = str(payload.name) || str(payload.id);
    if (!stack) return 'ignored';
    const stackId = str(payload.id) || undefined;
    const server = str(payload.server_name) || undefined;
    const images = strList(payload.images);
    const key = stackId || stack;
    const existing = autoUpdated.get(key);
    if (existing) {
      for (const img of images) {
        if (!existing.images.includes(img)) existing.images.push(img);
      }
    } else {
      autoUpdated.set(key, { ...(stackId && { stackId }), stack, ...(server && { server }), images });
    }
    updateAlertCount += 1;
    return scheduleUpdateFlush();
  }

  function recordPendingUpdate(payload: Record<string, unknown>): 'emitted' | 'queued' | 'ignored' {
    const stack = str(payload.name) || str(payload.id);
    const service = str(payload.service);
    const image = str(payload.image);
    if (!stack) return 'ignored';
    const stackId = str(payload.id) || undefined;
    const server = str(payload.server_name) || undefined;
    const key = `${stackId || stack}::${service}::${image}`;
    pendingUpdates.set(key, { ...(stackId && { stackId }), stack, ...(server && { server }), service, image });
    updateAlertCount += 1;
    return scheduleUpdateFlush();
  }

  function emitUnhealthy(entry: Omit<PendingUnhealthy, 'cancel'>, services?: readonly string[]): void {
    deps.emit?.({
      id: `homelab.stack.unhealthy:${randomUUID()}`,
      type: 'homelab.stack.unhealthy',
      at: now(),
      data: {
        ...(entry.stackId && { stackId: entry.stackId }),
        stack: entry.stack,
        ...(entry.server && { server: entry.server }),
        from: entry.from,
        to: entry.to,
        ...(services?.length && { services: [...services] }),
        level: entry.level,
      },
    });
  }

  function clearPendingUnhealthy(key: string): void {
    const existing = pendingUnhealthy.get(key);
    if (!existing) return;
    existing.cancel();
    pendingUnhealthy.delete(key);
  }

  function handleStackStateChange(alert: ParsedKomodoAlert): 'emitted' | 'queued' | 'ignored' {
    const stack = str(alert.payload.name) || str(alert.payload.id);
    const to = str(alert.payload.to).toLowerCase();
    if (!stack || !to) return 'ignored';
    const stackId = str(alert.payload.id) || undefined;
    const key = stackId || stack;
    if (!UNHEALTHY_ALERT_STATES.has(to)) {
      clearPendingUnhealthy(key);
      return 'ignored';
    }

    const server = str(alert.payload.server_name) || undefined;
    const from = str(alert.payload.from).toLowerCase() || 'unknown';
    const entry = { ...(stackId && { stackId }), stack, ...(server && { server }), from, to, level: alert.level };
    if (unhealthyGraceMs === 0) {
      emitUnhealthy(entry);
      return 'emitted';
    }
    const existing = pendingUnhealthy.get(key);
    if (existing) {
      existing.to = to;
      existing.level = alert.level;
      return 'queued';
    }
    const cancel = setTimer(() => {
      const current = pendingUnhealthy.get(key);
      if (!current) return;
      pendingUnhealthy.delete(key);
      emitUnhealthy(current);
    }, unhealthyGraceMs);
    pendingUnhealthy.set(key, { ...entry, cancel });
    return 'queued';
  }

  function handleStackUnhealthy(alert: ParsedKomodoAlert): 'emitted' | 'ignored' {
    const stack = str(alert.payload.name) || str(alert.payload.id);
    if (!stack) return 'ignored';
    const stackId = str(alert.payload.id) || undefined;
    clearPendingUnhealthy(stackId || stack);
    if (alert.resolved) return 'ignored';
    const server = str(alert.payload.server_name) || undefined;
    const services = strList(alert.payload.services);
    emitUnhealthy(
      { ...(stackId && { stackId }), stack, ...(server && { server }), from: 'unknown', to: 'unhealthy', level: alert.level },
      services,
    );
    return 'emitted';
  }

  function handleServerUnreachable(alert: ParsedKomodoAlert): 'emitted' | 'ignored' {
    if (alert.resolved) return 'ignored';
    const server = str(alert.payload.name) || str(alert.payload.id);
    if (!server) return 'ignored';
    const serverId = str(alert.payload.id) || undefined;
    const region = str(alert.payload.region) || undefined;
    const error = extractErrorText(alert.payload.err) || undefined;
    deps.emit?.({
      id: `homelab.server.unreachable:${randomUUID()}`,
      type: 'homelab.server.unreachable',
      at: now(),
      data: {
        ...(serverId && { serverId }),
        server,
        ...(region && { region }),
        ...(error && { error }),
        level: alert.level,
      },
    });
    return 'emitted';
  }

  function dispatchAlert(alert: ParsedKomodoAlert): 'emitted' | 'queued' | 'ignored' {
    switch (alert.alertType) {
      case 'StackAutoUpdated':
        return recordAutoUpdated(alert.payload);
      case 'StackImageUpdateAvailable':
        return recordPendingUpdate(alert.payload);
      case 'StackStateChange':
        return handleStackStateChange(alert);
      case 'StackUnhealthy':
        return handleStackUnhealthy(alert);
      case 'ServerUnreachable':
        return handleServerUnreachable(alert);
      default:
        return 'ignored';
    }
  }

  async function handle(req: IncomingMessage, url: URL, res: ServerResponse): Promise<void> {
    if (!secret) {
      throw new HttpError(503, 'Set HOMELAB_WEBHOOK_SECRET to receive Komodo webhook alerts.', { code: 'homelab_webhook_unconfigured' });
    }
    const token = presentedSecret(req, url);
    if (!token || !safeEqual(token, secret)) {
      throw new HttpError(401, 'invalid webhook secret', { code: 'unauthorized' });
    }
    const body = await http.jsonObject(req);
    const alert = parseKomodoAlert(body);
    const action = dispatchAlert(alert);
    http.send(res, action === 'queued' ? 202 : 200, { ok: true, action, alertType: alert.alertType });
  }

  function stop(): void {
    cancelUpdateTimer?.();
    cancelUpdateTimer = undefined;
    updateBatchStartedAt = undefined;
    autoUpdated.clear();
    pendingUpdates.clear();
    updateAlertCount = 0;
    for (const entry of pendingUnhealthy.values()) entry.cancel();
    pendingUnhealthy.clear();
  }

  return { handle, stop };
}
