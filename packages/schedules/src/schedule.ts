import { CronExpressionParser } from 'cron-parser';

export type Schedule = {
  id: string;
  /** Agent the session is bound to on its first request; mutually exclusive with workflow. */
  agent?: string;
  /** Contributed workflow id (e.g. 'sleeper.lineup') the session runs; mutually exclusive with agent. */
  workflow?: string;
  /** Either a cron expression or explicit ISO times. */
  cron?: string;
  /** IANA zone the cron is read in, so wall-clock schedules follow DST. Default UTC. */
  tz?: string;
  times?: string[];
  sessionKey: string;
  input: string;
  /** An occurrence stays useful until the deadline. Default: until the next occurrence, or ONE_SHOT_GRACE_MS past the last of `times`. */
  deadline?: string;
};

const MAX_BACKLOG = 1000;
/** How long past its moment a one-shot (the last of a `times` list) stays useful by default. */
export const ONE_SHOT_GRACE_MS = 60_000;

const isoTime = (t: unknown) => typeof t === 'string' && !Number.isNaN(Date.parse(t));

function validateWindow(s: Schedule) {
  if (s.times && (!Array.isArray(s.times) || !s.times.every(isoTime))) throw new Error('times must be ISO times');
  if (s.deadline !== undefined && !isoTime(s.deadline)) throw new Error('deadline must be an ISO time');
}

/** Rejects a definition the timer could not honor; returns it unchanged. */
export function validate(s: Schedule): Schedule {
  const hasAgent = typeof s.agent === 'string' && s.agent.length > 0;
  const hasWorkflow = typeof s.workflow === 'string' && s.workflow.length > 0;
  if (hasAgent === hasWorkflow) throw new Error('need exactly one of agent or workflow');
  if (typeof s.id !== 'string' || !s.id || typeof s.sessionKey !== 'string' || !s.sessionKey || typeof s.input !== 'string') throw new Error('need id, sessionKey and input');
  if (!s.cron === !s.times) throw new Error('need exactly one of cron or times');
  validateWindow(s);
  if (s.tz !== undefined) new Intl.DateTimeFormat('en', { timeZone: s.tz });
  if (s.cron) CronExpressionParser.parse(s.cron, { tz: s.tz ?? 'UTC' });
  return s;
}

const sorted = (s: Schedule) => (s.times ?? []).map((t) => new Date(t)).sort((a, b) => +a - +b);

/** First occurrence strictly after `from`; undefined when explicit times run out. */
export function nextAfter(s: Schedule, from: Date): Date | undefined {
  if (s.times) return sorted(s).find((t) => t > from);
  return CronExpressionParser.parse(s.cron!, { currentDate: from, tz: s.tz ?? 'UTC' }).next().toDate();
}

/** Occurrences in (after, upTo], newest first; a backlog past MAX_BACKLOG drops its oldest. */
export function between(s: Schedule, after: Date, upTo: Date): Date[] {
  if (s.times) return sorted(s).filter((t) => t > after && t <= upTo).reverse().slice(0, MAX_BACKLOG);
  const it = CronExpressionParser.parse(s.cron!, { currentDate: new Date(+upTo + 1), tz: s.tz ?? 'UTC' });
  const found: Date[] = [];
  while (found.length < MAX_BACKLOG) {
    const t = it.prev().toDate();
    if (t <= after) break;
    found.push(t);
  }
  return found;
}

/** When the occurrence stops being worth running (ms since epoch). */
export function expiry(s: Schedule, occurrence: Date): number {
  if (s.deadline) return Date.parse(s.deadline);
  return Number(nextAfter(s, occurrence) ?? +occurrence + ONE_SHOT_GRACE_MS);
}
