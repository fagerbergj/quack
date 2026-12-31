// Shared label-path and deliverable validation helpers across core catalog and extensions.

export const LABEL_PATH_MAX = 80;
export const LABELS_MAX = 20;
export const LABEL_SUGGESTIONS_MAX = 5;
export const DISMISSED_LABELS_MAX = 50;
export const LABEL_RULE_MAX = 120;
export const LABEL_REASON_MAX = 200;
export const DELIVERABLE_KIND_MAX = 80;
export const DELIVERABLE_REF_MAX = 160;
export const DELIVERABLE_URL_MAX = 500;
export const DELIVERABLES_MAX = 20;

export const LABEL_SOURCES = ['rule', 'model', 'user'] as const;
export type LabelSource = (typeof LABEL_SOURCES)[number];

export const DELIVERABLE_STATUSES = ['open', 'merged', 'closed', 'delivered'] as const;
export type DeliverableStatus = (typeof DELIVERABLE_STATUSES)[number];

const LABEL_SEGMENT_RE = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/;

/** Normalizes a `/`-delimited label path (lowercase, trimmed, collapsed slashes); returns undefined when invalid. */
export function normalizeLabelPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned.length > LABEL_PATH_MAX || !LABEL_SEGMENT_RE.test(cleaned)) return undefined;
  return cleaned;
}

/** Whether a string is an http:// or https:// URL within maxLen characters. */
export function isHttpUrl(raw: unknown, maxLen = DELIVERABLE_URL_MAX): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const isLabelSource = (v: unknown): v is LabelSource =>
  typeof v === 'string' && (LABEL_SOURCES as readonly string[]).includes(v);

export const isDeliverableStatus = (v: unknown): v is DeliverableStatus =>
  typeof v === 'string' && (DELIVERABLE_STATUSES as readonly string[]).includes(v);
