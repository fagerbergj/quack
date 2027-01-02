import { CronExpressionParser } from 'cron-parser';
import { isPlainObject, type TrustLevel } from '@quack/sdk';

export type EventCondition = {
  /** Only fire when the resolved target session already exists. */
  sessionExists?: boolean;
  /** Maximum number of firings per `roundKey` before recording `'capped'` and stopping. */
  maxRounds?: number;
  /** Template key for grouping rounds (default: the resolved `sessionKey`). */
  roundKey?: string;
};

export type MatchMap = Record<string, string | number | boolean | readonly string[]>;

export type EventTrigger = {
  /** Event name, prefix wildcard (`github.*`), or `*`. */
  event: string;
  /** Dot-path equality or allow-list matchers evaluated against the event payload. */
  match?: MatchMap;
  /** Dot-path exclusion matchers; the trigger is skipped if any entry matches the event payload. */
  notMatch?: MatchMap;
  when?: EventCondition;
};

export type ActionParams = Record<string, string | number | boolean>;

export type RunNowResult =
  | { status: number; error: string }
  | {
    status: number;
    body: {
      ok: boolean;
      automationId: string;
      occurrence: string;
      outcome: 'fired' | 'failed';
      detail: string;
      durationMs: number;
      sessionKey?: string;
      data?: Record<string, unknown>;
    };
  };

/** Validates and copies a scalar action-params object (`string | number | boolean` values). */
export function parseScalarParams(raw: unknown): ActionParams | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error('params must be an object');
  const out: ActionParams = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      throw new Error(`params.${k} must be a string, number, or boolean`);
    }
    out[k] = v;
  }
  return out;
}

export type Automation = {
  id: string;
  /** Set false to pause a schedule or event trigger without deleting it (default true). */
  enabled?: boolean;
  /** Agent the session is bound to on its first request; mutually exclusive with workflow and action. */
  agent?: string;
  /** Contributed workflow id (e.g. 'sleeper.lineup') the session runs; mutually exclusive with agent and action. */
  workflow?: string;
  /** Deterministic app action (`<app>.<action>`, e.g. `github.merge_pull_request`); mutually exclusive with agent and workflow. */
  action?: string;
  /** Parameters passed to `action` (string values support strict `{{...}}` event templates). */
  params?: ActionParams;
  /** Optional trust clamp (`'public'` withholds private MCPs even for private events). */
  trust?: TrustLevel;
  /** Either a cron expression, explicit ISO times, or an event trigger (`on`). */
  cron?: string;
  /** IANA zone the cron is read in, so wall-clock schedules follow DST. Default UTC. */
  tz?: string;
  times?: string[];
  on?: EventTrigger;
  sessionKey?: string;
  input?: string;
  /** Optional skill names activated on the target session before submitting `input` (invalid with `action`). */
  skills?: string[];
  /** Optional session title (supports `{{...}}` templates for event triggers). */
  title?: string;
  /** Behavior when target session is busy mid-run (default `'queue'`). */
  whenBusy?: 'queue' | 'steer' | 'drop';
  /** Optional idempotency key template for event triggers (default: `event.id`). */
  dedupeKey?: string;
  /** Optional coalescing key template for event triggers; replaces an older unread queued follow-up on the target session with the same key. */
  coalesceKey?: string;
  /** An occurrence stays useful until the deadline. Default: until the next occurrence, or ONE_SHOT_GRACE_MS past the last of `times`. */
  deadline?: string;
};

export const AUTOMATION_FIELDS = new Set([
  'enabled', 'agent', 'workflow', 'action', 'params', 'trust', 'cron', 'tz', 'times', 'on',
  'sessionKey', 'input', 'skills', 'title', 'whenBusy', 'dedupeKey', 'coalesceKey', 'deadline',
]);

const MAX_BACKLOG = 1000;
/** How long past its moment a one-shot (the last of a `times` list) stays useful by default. */
export const ONE_SHOT_GRACE_MS = 60_000;

const isoTime = (t: unknown) => typeof t === 'string' && !Number.isNaN(Date.parse(t));

function validateMatchValue(prefix: string, key: string, v: unknown) {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return;
  if (Array.isArray(v) && v.every((item) => typeof item === 'string')) return;
  throw new Error(`${prefix}.${key} must be a string, number, boolean, or string array`);
}

function validateMatchMap(prefix: string, map: unknown) {
  if (!isPlainObject(map)) throw new Error(`${prefix} must be an object`);
  for (const [k, v] of Object.entries(map)) validateMatchValue(prefix, k, v);
}

function validateEventWhen(when: EventCondition) {
  if (!isPlainObject(when)) throw new Error('on.when must be an object');
  if (when.sessionExists !== undefined && typeof when.sessionExists !== 'boolean') throw new Error('on.when.sessionExists must be boolean');
  if (when.maxRounds !== undefined && (!Number.isInteger(when.maxRounds) || when.maxRounds < 1)) throw new Error('on.when.maxRounds must be a positive integer');
  if (when.roundKey !== undefined && (typeof when.roundKey !== 'string' || !when.roundKey.trim())) throw new Error('on.when.roundKey must be a non-empty string');
}

function validateEventTrigger(on: EventTrigger) {
  if (!isPlainObject(on)) throw new Error('on must be an object');
  if (typeof on.event !== 'string' || !on.event.trim()) throw new Error('on.event must be a non-empty string');
  if (on.match !== undefined) validateMatchMap('on.match', on.match);
  if (on.notMatch !== undefined) validateMatchMap('on.notMatch', on.notMatch);
  if (on.when !== undefined) validateEventWhen(on.when);
}

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const TRUST_VALUES = new Set(['public', 'private']);
const WHEN_BUSY_VALUES = new Set(['queue', 'steer', 'drop']);

function validateOptionalMeta(s: Automation) {
  if (s.enabled !== undefined && typeof s.enabled !== 'boolean') throw new Error('enabled must be boolean');
  if (s.trust !== undefined && !TRUST_VALUES.has(s.trust)) throw new Error('trust must be public or private');
  if (s.whenBusy !== undefined && !WHEN_BUSY_VALUES.has(s.whenBusy)) throw new Error('whenBusy must be queue, steer, or drop');
  if (s.title !== undefined && typeof s.title !== 'string') throw new Error('title must be a string');
  if (s.dedupeKey !== undefined && typeof s.dedupeKey !== 'string') throw new Error('dedupeKey must be a string');
  if (s.coalesceKey !== undefined && !isNonEmptyString(s.coalesceKey)) throw new Error('coalesceKey must be a non-empty string');
}

function validateWindow(s: Automation) {
  if (s.times && (!Array.isArray(s.times) || !s.times.every(isoTime))) throw new Error('times must be ISO times');
  if (s.deadline !== undefined && !isoTime(s.deadline)) throw new Error('deadline must be an ISO time');
}

const ACTION_RE = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;

function validateParams(params: unknown, allowTemplates: boolean) {
  if (params === undefined) return;
  if (!isPlainObject(params)) throw new Error('params must be an object');
  for (const [k, v] of Object.entries(params)) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new Error(`params.${k} must be a string, number, or boolean`);
    if (!allowTemplates && typeof v === 'string' && v.includes('{{')) throw new Error(`params.${k} cannot use {{...}} templates without an event trigger`);
  }
}

function validateSkills(skills: unknown, knownSkills?: ReadonlySet<string>) {
  if (!Array.isArray(skills) || skills.length === 0 || !skills.every((x) => typeof x === 'string' && x.trim().length > 0)) {
    throw new Error('skills must be a non-empty array of skill names');
  }
  if (!knownSkills) return;
  const unknown = skills.map((s) => s.trim()).filter((name) => !knownSkills.has(name));
  if (unknown.length) throw new Error(`unknown skill${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);
}

function validateTarget(s: Automation, knownSkills?: ReadonlySet<string>) {
  const hasAgent = typeof s.agent === 'string' && s.agent.length > 0;
  const hasWorkflow = typeof s.workflow === 'string' && s.workflow.length > 0;
  const hasAction = typeof s.action === 'string' && s.action.length > 0;
  if (Number(hasAgent) + Number(hasWorkflow) + Number(hasAction) !== 1) throw new Error('need exactly one of agent, workflow, or action');
  if (hasAction) {
    if (!ACTION_RE.test(s.action!)) throw new Error('action must be <app>.<name>');
    if (s.skills !== undefined) throw new Error('skills is not valid with action');
    validateParams(s.params, Boolean(s.on));
    return;
  }
  if (s.params !== undefined) throw new Error('params is only valid with action');
  if (typeof s.sessionKey !== 'string' || !s.sessionKey || typeof s.input !== 'string') throw new Error('need id, sessionKey and input');
  if (s.skills !== undefined) validateSkills(s.skills, knownSkills);
}

/** Rejects a definition the timer or trigger engine could not honor; returns it unchanged. */
export function validate(s: Automation, opts?: { knownSkills?: ReadonlySet<string> }): Automation {
  if (typeof s.id !== 'string' || !s.id) throw new Error('need id');
  validateTarget(s, opts?.knownSkills);
  const triggerModes = [Boolean(s.cron), Boolean(s.times), Boolean(s.on)].filter(Boolean).length;
  if (triggerModes !== 1) throw new Error('need exactly one of cron, times, or on');
  validateOptionalMeta(s);
  validateWindow(s);
  if (s.on) validateEventTrigger(s.on);
  if (s.tz !== undefined) new Intl.DateTimeFormat('en', { timeZone: s.tz });
  if (s.cron) CronExpressionParser.parse(s.cron, { tz: s.tz ?? 'UTC' });
  return s;
}

const sorted = (s: Automation) => (s.times ?? []).map((t) => new Date(t)).sort((a, b) => +a - +b);

/** First occurrence strictly after `from`; undefined for event triggers or when explicit times run out. */
export function nextAfter(s: Automation, from: Date): Date | undefined {
  if (s.on) return undefined;
  if (s.times) return sorted(s).find((t) => t > from);
  return CronExpressionParser.parse(s.cron!, { currentDate: from, tz: s.tz ?? 'UTC' }).next().toDate();
}

/** Occurrences in (after, upTo], newest first; a backlog past MAX_BACKLOG drops its oldest. */
export function between(s: Automation, after: Date, upTo: Date): Date[] {
  if (s.on) return [];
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
export function expiry(s: Automation, occurrence: Date): number {
  if (s.deadline) return Date.parse(s.deadline);
  return Number(nextAfter(s, occurrence) ?? +occurrence + ONE_SHOT_GRACE_MS);
}
