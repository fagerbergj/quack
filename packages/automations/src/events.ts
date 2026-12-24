import { matchesEventPattern } from '@quack/sdk';
import type { EventTrigger } from './automation.ts';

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

/** Strict template rendering for routing keys: returns undefined if any placeholder resolves missing or empty. */
export function renderStrictTemplate(template: string, vars: Record<string, unknown>): string | undefined {
  let missing = false;
  const rendered = template.replace(TEMPLATE_RE, (_m, key: string) => {
    const val = lookupPath(vars, key);
    if (val === undefined || val === null) { missing = true; return ''; }
    const text = scalarString(val);
    if (!text.trim()) { missing = true; return ''; }
    return text;
  });
  return missing ? undefined : rendered;
}

function valueMatches(expected: string | number | boolean | readonly string[], actual: unknown): boolean {
  if (Array.isArray(actual)) {
    const items = actual.map(scalarString);
    return Array.isArray(expected) ? expected.some((e) => items.includes(e)) : items.includes(scalarString(expected));
  }
  if (Array.isArray(expected)) return actual !== undefined && actual !== null && expected.includes(scalarString(actual));
  return actual === expected;
}

/** Builds the template and matcher variable scope for an incoming event. */
export function eventVars(
  event: { id: string; type: string; trust?: string; data: unknown },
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
    trust: event.trust ?? 'private',
    eventId: event.id,
    eventType: event.type,
    ...(linkedSession && { linkedSession }),
  };
}

/** True when `event` satisfies `trigger.event`, every matcher in `trigger.match`, and no exclusion in `trigger.notMatch`. */
export function matchesEvent(trigger: EventTrigger, event: { id: string; type: string; trust?: string; data: unknown }, session: string): boolean {
  if (!matchesEventPattern(trigger.event, event.type)) return false;
  if (!trigger.match && !trigger.notMatch) return true;
  const vars = eventVars(event, session);
  const matched = !trigger.match || Object.entries(trigger.match).every(([path, expected]) => valueMatches(expected, lookupPath(vars, path)));
  const excluded = trigger.notMatch ? Object.entries(trigger.notMatch).some(([path, forbidden]) => valueMatches(forbidden, lookupPath(vars, path))) : false;
  return matched && !excluded;
}

/** Derives the default correlation link key for PR events (not issue events, avoiding PR/issue number collisions). */
export function defaultLinkKey(eventType: string, data: Record<string, unknown>): string | undefined {
  if (typeof data.linkKey === 'string' && data.linkKey) return data.linkKey;
  const repo = typeof data.fullRepo === 'string' ? data.fullRepo : '';
  if (!repo) return undefined;
  if (typeof data.prNumber === 'number' || typeof data.prNumber === 'string') return `pr:${repo}#${data.prNumber}`;
  const isPrEvent = eventType.startsWith('github.pr.') || data.isPr === true;
  if (isPrEvent && (typeof data.number === 'number' || typeof data.number === 'string')) return `pr:${repo}#${data.number}`;
  return undefined;
}
