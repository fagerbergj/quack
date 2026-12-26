import { apiFetch, json } from '../../api.ts';

export type EventTriggerDef = {
  event: string;
  match?: Record<string, string | number | boolean | string[]>;
  notMatch?: Record<string, string | number | boolean | string[]>;
  when?: { sessionExists?: boolean; maxRounds?: number; roundKey?: string };
};

export type TriggerRound = { roundKey: string; count: number; updated: string };

export type RunRecord = {
  automationId: string;
  occurrence: string;
  status: string;
  at: string;
  sessionKey?: string;
  title?: string;
  detail?: string;
  durationMs?: number;
};
export type RunsPage = { runs: RunRecord[]; nextPageToken?: string };

export type CatalogEvent = { type: string; source: string; description: string; fields: string[] };
export type CatalogAction = { id: string; app: string; name: string; description: string; params: string[] };
export type TriggerCatalog = { events: CatalogEvent[]; actions: CatalogAction[] };

export type AutomationItem = {
  id: string;
  enabled?: boolean;
  source?: string;
  agent?: string;
  workflow?: string;
  action?: string;
  params?: Record<string, string | number | boolean>;
  trust?: 'public' | 'private';
  sessionKey?: string;
  input?: string;
  title?: string;
  dedupeKey?: string;
  deadline?: string;
  cron?: string;
  tz?: string;
  times?: string[];
  on?: EventTriggerDef;
  whenBusy?: 'queue' | 'steer' | 'drop';
  lastRun: string | null;
  nextRun: string | null;
  missedRuns: string[];
  rounds?: TriggerRound[];
};

export type AutomationInput = {
  enabled?: boolean;
  agent?: string;
  workflow?: string;
  action?: string;
  params?: Record<string, string | number | boolean>;
  trust?: 'public' | 'private';
  sessionKey?: string;
  input?: string;
  title?: string;
  dedupeKey?: string;
  deadline?: string;
  cron?: string;
  tz?: string;
  on?: EventTriggerDef;
  whenBusy?: 'queue' | 'steer' | 'drop';
};

export type AutomationsPauseState = {
  paused: boolean;
  pausedAt: string | null;
  reason: string | null;
};

export type AutomationsSnapshot = AutomationsPauseState & {
  items: AutomationItem[];
};

type AutomationsPage = {
  automations?: AutomationItem[];
  paused?: boolean;
  pausedAt?: string | null;
  reason?: string | null;
  nextPageToken?: string;
};

// The page never holds the automations service token: the distributor adds it (apps/automations/*).
export async function loadAutomations(): Promise<AutomationsSnapshot> {
  const items: AutomationItem[] = [];
  let state: AutomationsPauseState = { paused: false, pausedAt: null, reason: null };
  for (let token = ''; ;) {
    const query = new URLSearchParams({ pageSize: '1000', ...(token && { pageToken: token }) });
    const page = await json<AutomationsPage>(await apiFetch(`apps/automations?${query}`));
    if (!token) {
      state = { paused: Boolean(page.paused), pausedAt: page.pausedAt ?? null, reason: page.reason ?? null };
    }
    items.push(...(page.automations ?? []));
    if (!page.nextPageToken) return { ...state, items };
    token = page.nextPageToken;
  }
}

export const pauseAutomations = async (reason?: string): Promise<AutomationsPauseState> =>
  json<AutomationsPauseState>(
    await apiFetch('apps/automations/pause', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  );

export const resumeAutomations = async (): Promise<AutomationsPauseState> =>
  json<AutomationsPauseState>(await apiFetch('apps/automations/resume', { method: 'POST' }));

export const getTriggerCatalog = async (): Promise<TriggerCatalog> => {
  try {
    const res = await apiFetch('apps/automations/catalog');
    if (!res.ok) return { events: [], actions: [] };
    const body = (await json<Partial<TriggerCatalog>>(res)) ?? {};
    return {
      events: Array.isArray(body.events) ? body.events : [],
      actions: Array.isArray(body.actions) ? body.actions : [],
    };
  } catch {
    return { events: [], actions: [] };
  }
};

const WRITABLE_KEYS: ReadonlyArray<keyof AutomationInput> = [
  'enabled', 'agent', 'workflow', 'action', 'params', 'trust', 'cron', 'tz', 'on',
  'title', 'dedupeKey', 'deadline', 'whenBusy', 'sessionKey', 'input',
];

/** Copies every writable AutomationInput field from an existing AutomationItem and applies overrides. */
export function automationPayload(s: AutomationItem, over: Partial<AutomationInput> = {}): AutomationInput {
  const out: Record<string, unknown> = {};
  for (const k of WRITABLE_KEYS) {
    if (s[k] !== undefined) out[k] = s[k];
  }
  return { ...(out as AutomationInput), ...over };
}
export const upsertAutomation = async (id: string, body: AutomationInput) =>
  json<AutomationItem>(await apiFetch(`apps/automations/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
export const patchAutomation = async (id: string, body: Partial<AutomationInput>) =>
  json<AutomationItem>(await apiFetch(`apps/automations/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
export const listAutomationRuns = async (opts: { automationId?: string; status?: string; limit?: number; pageToken?: string } = {}): Promise<RunsPage> => {
  const q = new URLSearchParams();
  if (opts.automationId) q.set('automationId', opts.automationId);
  if (opts.status) q.set('status', opts.status);
  if (opts.limit) q.set('limit', String(opts.limit));
  if (opts.pageToken) q.set('pageToken', opts.pageToken);
  const qs = q.toString();
  return json<RunsPage>(await apiFetch(`apps/automations/runs${qs ? `?${qs}` : ''}`));
};
// A 204 has no body to parse. keepalive lets a DELETE sent as the tab closes outlive the document.
export const deleteAutomation = async (id: string) => {
  const res = await apiFetch(`apps/automations/${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true });
  if (!res.ok) await json(res);
};
