import { apiFetch, json, listAll } from '../../api.ts';

export type EventTriggerDef = {
  event: string;
  match?: Record<string, string | number | boolean | string[]>;
  notMatch?: Record<string, string | number | boolean | string[]>;
  when?: { sessionExists?: boolean; maxRounds?: number; roundKey?: string };
};

export type TriggerRound = { roundKey: string; count: number; updated: string };

export type CatalogEvent = { type: string; source: string; description: string; fields: string[] };
export type CatalogAction = { id: string; app: string; name: string; description: string; params: string[] };
export type TriggerCatalog = { events: CatalogEvent[]; actions: CatalogAction[] };

export type ScheduleItem = {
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

export type ScheduleInput = {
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

// The page never holds the schedules service token: the distributor adds it (apps/schedules/*).
export const listSchedules = () => listAll<ScheduleItem>('apps/schedules', 'schedules');

export const getTriggerCatalog = async (): Promise<TriggerCatalog> => {
  try {
    const res = await apiFetch('apps/schedules/catalog');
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

const WRITABLE_KEYS: ReadonlyArray<keyof ScheduleInput> = [
  'enabled', 'agent', 'workflow', 'action', 'params', 'trust', 'cron', 'tz', 'on',
  'title', 'dedupeKey', 'deadline', 'whenBusy', 'sessionKey', 'input',
];

/** Copies every writable ScheduleInput field from an existing ScheduleItem and applies overrides. */
export function schedulePayload(s: ScheduleItem, over: Partial<ScheduleInput> = {}): ScheduleInput {
  const out: Record<string, unknown> = {};
  for (const k of WRITABLE_KEYS) {
    if (s[k] !== undefined) out[k] = s[k];
  }
  return { ...(out as ScheduleInput), ...over };
}
export const upsertSchedule = async (id: string, body: ScheduleInput) =>
  json<ScheduleItem>(await apiFetch(`apps/schedules/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
// A 204 has no body to parse. keepalive lets a DELETE sent as the tab closes outlive the document.
export const deleteSchedule = async (id: string) => {
  const res = await apiFetch(`apps/schedules/${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true });
  if (!res.ok) await json(res);
};
