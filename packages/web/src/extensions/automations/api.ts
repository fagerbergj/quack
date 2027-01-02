import { ApiError, createClient, json } from '../../api.ts';

const api = createClient('apps/automations');
const enc = encodeURIComponent;

type MatchMap = Record<string, string | number | boolean | string[]>;
export type EventTriggerDef = { event: string; match?: MatchMap; notMatch?: MatchMap; when?: { sessionExists?: boolean; maxRounds?: number; roundKey?: string } };
export type TriggerRound = { roundKey: string; count: number; updated: string };
export type RunRecord = { automationId: string; occurrence: string; status: string; at: string; sessionKey?: string; title?: string; detail?: string; durationMs?: number };
export type RunsPage = { runs: RunRecord[]; nextPageToken?: string };
export type CatalogEvent = { type: string; source: string; description: string; fields: string[] };
export type CatalogAction = { id: string; app: string; name: string; description: string; params: string[] };
export type TriggerCatalog = { events: CatalogEvent[]; actions: CatalogAction[] };

export type AutomationInput = {
  enabled?: boolean; agent?: string; workflow?: string; action?: string;
  params?: Record<string, string | number | boolean>; trust?: 'public' | 'private';
  sessionKey?: string; input?: string; title?: string; dedupeKey?: string; coalesceKey?: string; deadline?: string;
  cron?: string; tz?: string; times?: string[]; on?: EventTriggerDef; whenBusy?: 'queue' | 'steer' | 'drop';
};
export type AutomationItem = AutomationInput & {
  id: string; source?: string;
  lastRun: string | null; nextRun: string | null; missedRuns: string[]; rounds?: TriggerRound[];
};
export type RunNowResult = {
  ok: boolean;
  automationId: string;
  occurrence: string;
  outcome: string;
  detail?: string;
  durationMs?: number;
  sessionKey?: string;
  data?: Record<string, unknown>;
};
export type AutomationsPauseState = { paused: boolean; pausedAt: string | null; reason: string | null };
export type AutomationsSnapshot = AutomationsPauseState & { items: AutomationItem[]; pendingCount: number };
export type PendingTriggerItem = {
  id: string; triggerId: string; sessionKey: string; kind: 'action' | 'session';
  title: string; detail: string; at: string; expiresAt: string | null;
};
type AutomationsPage = Partial<AutomationsPauseState> & { automations?: AutomationItem[]; pendingCount?: number; nextPageToken?: string };

// The page never holds the automations service token: the distributor adds it (apps/automations/*).
export async function loadAutomations(): Promise<AutomationsSnapshot> {
  const items: AutomationItem[] = [];
  let state: AutomationsPauseState = { paused: false, pausedAt: null, reason: null };
  let pendingCount = 0;
  for (let token = ''; ;) {
    const page = await api.get<AutomationsPage>('', { pageSize: 1000, pageToken: token || undefined });
    if (!token) {
      state = { paused: Boolean(page.paused), pausedAt: page.pausedAt ?? null, reason: page.reason ?? null };
      pendingCount = typeof page.pendingCount === 'number' ? page.pendingCount : 0;
    }
    items.push(...(page.automations ?? []));
    if (!page.nextPageToken) return { ...state, pendingCount, items };
    token = page.nextPageToken;
  }
}

export const pauseAutomations = (reason?: string) => api.post<AutomationsPauseState>('/pause', reason ? { reason } : {});
export const resumeAutomations = () => api.post<AutomationsPauseState>('/resume');
export const listPendingTriggers = async (): Promise<PendingTriggerItem[]> => {
  const body = await api.get<{ pending?: PendingTriggerItem[] }>('/pending');
  return Array.isArray(body.pending) ? body.pending : [];
};
export const dropPendingTrigger = async (id: string): Promise<void> => {
  const res = await api.raw(`/pending/${enc(id)}`, { method: 'DELETE' });
  if (!res.ok) await json(res);
};

export const getTriggerCatalog = async (): Promise<TriggerCatalog> => {
  try {
    const res = await api.raw('/catalog');
    if (!res.ok) return { events: [], actions: [] };
    const body = (await json<Partial<TriggerCatalog>>(res)) ?? {};
    return { events: Array.isArray(body.events) ? body.events : [], actions: Array.isArray(body.actions) ? body.actions : [] };
  } catch {
    return { events: [], actions: [] };
  }
};

const WRITABLE_KEYS: ReadonlyArray<keyof AutomationInput> = [
  'enabled', 'agent', 'workflow', 'action', 'params', 'trust', 'cron', 'tz', 'times', 'on',
  'title', 'dedupeKey', 'coalesceKey', 'deadline', 'whenBusy', 'sessionKey', 'input',
];

/** Copies every writable AutomationInput field from an existing AutomationItem and applies overrides. */
export function automationPayload(s: AutomationItem, over: Partial<AutomationInput> = {}): AutomationInput {
  const out: Record<string, unknown> = {};
  for (const k of WRITABLE_KEYS) if (s[k] !== undefined) out[k] = s[k];
  return { ...(out as AutomationInput), ...over };
}

export const upsertAutomation = (id: string, body: AutomationInput) => api.put<AutomationItem>(`/${enc(id)}`, body);
export const patchAutomation = (id: string, body: Partial<AutomationInput>) => api.patch<AutomationItem>(`/${enc(id)}`, body);
function isRunNowResult(body: unknown): body is RunNowResult {
  return Boolean(body && typeof body === 'object' && typeof (body as RunNowResult).ok === 'boolean' && typeof (body as RunNowResult).outcome === 'string');
}

export async function runAutomationNow(id: string, params?: Record<string, string | number | boolean>): Promise<RunNowResult> {
  const res = await api.raw(`/${enc(id)}/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params && Object.keys(params).length ? { params } : {}),
  });
  if (res.ok) return json<RunNowResult>(res);
  const body = await res.json().catch(() => null);
  if (isRunNowResult(body)) return body;
  const p = body as { detail?: string; error?: string; code?: string } | null;
  throw new ApiError(res.status, p?.detail ?? p?.error ?? `HTTP ${res.status}`, p?.code);
}
export const listAutomationRuns = (opts: { automationId?: string; status?: string; limit?: number; pageToken?: string } = {}) =>
  api.get<RunsPage>('/runs', opts);
// A 204 has no body to parse. keepalive lets a DELETE sent as the tab closes outlive the document.
export const deleteAutomation = async (id: string) => {
  const res = await api.raw(`/${enc(id)}`, { method: 'DELETE', keepalive: true });
  if (!res.ok) await json(res);
};
