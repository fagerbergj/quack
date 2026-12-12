import type { EventTrigger } from './schedule.ts';

const TEMPLATE_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/** Safely reads a dot-separated field path from a nested plain object. */
export function lookupPath(source: unknown, path: string): unknown {
  let cur: unknown = source;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

const scalarString = (val: unknown): string =>
  typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' ? String(val) : JSON.stringify(val);

/** Substitutes `{{path.to.field}}` placeholders against `vars`; missing keys render as empty string. */
export function renderTemplate(template: string, vars: Record<string, unknown>): string {
  return template.replace(TEMPLATE_RE, (_m, key: string) => {
    const val = lookupPath(vars, key);
    return val === undefined || val === null ? '' : scalarString(val);
  });
}

function eventNameMatches(pattern: string, actual: string): boolean {
  if (pattern === '*' || pattern === actual) return true;
  return pattern.endsWith('.*') && actual.startsWith(pattern.slice(0, -1));
}

function valueMatches(expected: string | number | boolean | readonly string[], actual: unknown): boolean {
  if (Array.isArray(expected)) return actual !== undefined && actual !== null && expected.includes(scalarString(actual));
  return actual === expected;
}

/** Builds the template and matcher variable scope for an incoming event. */
export function eventVars(
  event: { id: string; type: string; data: unknown },
  session: string,
  linkedSession?: string,
): Record<string, unknown> {
  const dataObj = event.data && typeof event.data === 'object' && !Array.isArray(event.data)
    ? (event.data as Record<string, unknown>)
    : {};
  return {
    ...dataObj,
    data: dataObj,
    session,
    eventId: event.id,
    eventType: event.type,
    ...(linkedSession && { linkedSession }),
  };
}

/** True when `event` satisfies `trigger.event` and every dot-path matcher in `trigger.match`. */
export function matchesEvent(trigger: EventTrigger, event: { id: string; type: string; data: unknown }, session: string): boolean {
  if (!eventNameMatches(trigger.event, event.type)) return false;
  if (!trigger.match) return true;
  const vars = eventVars(event, session);
  return Object.entries(trigger.match).every(([path, expected]) => valueMatches(expected, lookupPath(vars, path)));
}

/** Derives the default correlation link key for PR/issue events when `event.data.linkKey` is absent. */
export function defaultLinkKey(data: Record<string, unknown>): string | undefined {
  if (typeof data.linkKey === 'string' && data.linkKey) return data.linkKey;
  if (typeof data.fullRepo === 'string' && (typeof data.number === 'number' || typeof data.number === 'string')) {
    return `pr:${data.fullRepo}#${data.number}`;
  }
  return undefined;
}
