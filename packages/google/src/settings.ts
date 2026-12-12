export type GoogleSettings = {
  /** Public origin used to build the OAuth callback URL when GOOGLE_REDIRECT_URI is unset. */
  publicBaseUrl?: string;
  /** Explicit OAuth callback URL overriding publicBaseUrl and forwarded headers. */
  redirectUri?: string;
  /** Env variable holding the OAuth client id (default: GOOGLE_CLIENT_ID). */
  clientIdEnv?: string;
  /** Env variable holding the OAuth client secret (default: GOOGLE_CLIENT_SECRET). */
  clientSecretEnv?: string;
  /** Background Gmail + Calendar hook polling interval in ms (0 or omitted disables background polling). */
  pollIntervalMs?: number;
  /** Lookahead window in minutes for `google.calendar.event_upcoming` hooks (default: 30). */
  calendarLookaheadMin?: number;
};

const KNOWN = new Set(['publicBaseUrl', 'redirectUri', 'clientIdEnv', 'clientSecretEnv', 'pollIntervalMs', 'calendarLookaheadMin']);

const validUrl = (v: unknown) => typeof v === 'string' && /^https?:\/\//.test(v) && URL.canParse(v);
const URL_KEYS = ['publicBaseUrl', 'redirectUri'] as const;
const ENV_KEYS = ['clientIdEnv', 'clientSecretEnv'] as const;

function pollingProblems(o: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (o.pollIntervalMs !== undefined && (typeof o.pollIntervalMs !== 'number' || !Number.isInteger(o.pollIntervalMs) || o.pollIntervalMs < 0)) {
    out.push('pollIntervalMs must be a non-negative integer');
  }
  if (o.calendarLookaheadMin !== undefined && (typeof o.calendarLookaheadMin !== 'number' || !Number.isInteger(o.calendarLookaheadMin) || o.calendarLookaheadMin < 1 || o.calendarLookaheadMin > 1440)) {
    out.push('calendarLookaheadMin must be an integer between 1 and 1440');
  }
  return out;
}

/** Validates `extensions.google.settings` in deployment.json. */
export function settingsProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['must be an object'];
  const o = raw as Record<string, unknown>;
  const problems = Object.keys(o).filter((k) => !KNOWN.has(k)).map((k) => `unknown key "${k}"`);
  for (const k of URL_KEYS) if (o[k] !== undefined && !validUrl(o[k])) problems.push(`${k} must be an http(s) URL`);
  for (const k of ENV_KEYS) if (o[k] !== undefined && (typeof o[k] !== 'string' || !o[k].trim())) problems.push(`${k} must be a non-empty string`);
  return [...problems, ...pollingProblems(o)];
}
