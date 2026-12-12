import { apiFetch, json, listAll } from '../../api.ts';

export type EventTriggerDef = {
  event: string;
  match?: Record<string, string | number | boolean | string[]>;
  notMatch?: Record<string, string | number | boolean | string[]>;
  when?: { sessionExists?: boolean; maxRounds?: number; roundKey?: string };
};

export type TriggerRound = { roundKey: string; count: number; updated: string };

export type ScheduleItem = {
  id: string;
  enabled?: boolean;
  source?: string;
  agent?: string;
  workflow?: string;
  trust?: 'public' | 'private';
  sessionKey: string;
  input: string;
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
  trust?: 'public' | 'private';
  sessionKey: string;
  input: string;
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

/** Copies every writable ScheduleInput field from an existing ScheduleItem and applies overrides. */
export function schedulePayload(s: ScheduleItem, over: Partial<ScheduleInput> = {}): ScheduleInput {
  return {
    ...(s.enabled !== undefined && { enabled: s.enabled }),
    ...(s.agent && { agent: s.agent }),
    ...(s.workflow && { workflow: s.workflow }),
    ...(s.trust && { trust: s.trust }),
    ...(s.cron && { cron: s.cron }),
    ...(s.tz && { tz: s.tz }),
    ...(s.on && { on: s.on }),
    ...(s.title && { title: s.title }),
    ...(s.dedupeKey && { dedupeKey: s.dedupeKey }),
    ...(s.deadline && { deadline: s.deadline }),
    ...(s.whenBusy && { whenBusy: s.whenBusy }),
    sessionKey: s.sessionKey,
    input: s.input,
    ...over,
  };
}
export const upsertSchedule = async (id: string, body: ScheduleInput) =>
  json<ScheduleItem>(await apiFetch(`apps/schedules/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
// A 204 has no body to parse. keepalive lets a DELETE sent as the tab closes outlive the document.
export const deleteSchedule = async (id: string) => {
  const res = await apiFetch(`apps/schedules/${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true });
  if (!res.ok) await json(res);
};
