export type GoogleSettings = {
  /** Public origin used to build the OAuth callback URL when GOOGLE_REDIRECT_URI is unset. */
  publicBaseUrl?: string;
  /** Explicit OAuth callback URL overriding publicBaseUrl and forwarded headers. */
  redirectUri?: string;
  /** Env variable holding the OAuth client id (default: GOOGLE_CLIENT_ID). */
  clientIdEnv?: string;
  /** Env variable holding the OAuth client secret (default: GOOGLE_CLIENT_SECRET). */
  clientSecretEnv?: string;
};

const KNOWN = new Set(['publicBaseUrl', 'redirectUri', 'clientIdEnv', 'clientSecretEnv']);

const validUrl = (v: unknown) => typeof v === 'string' && /^https?:\/\//.test(v) && URL.canParse(v);

const URL_KEYS = ['publicBaseUrl', 'redirectUri'] as const;
const ENV_KEYS = ['clientIdEnv', 'clientSecretEnv'] as const;

/** Validates `extensions.google.settings` in deployment.json. */
export function settingsProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['must be an object'];
  const o = raw as Record<string, unknown>;
  const problems = Object.keys(o).filter((k) => !KNOWN.has(k)).map((k) => `unknown key "${k}"`);
  for (const k of URL_KEYS) if (o[k] !== undefined && !validUrl(o[k])) problems.push(`${k} must be an http(s) URL`);
  for (const k of ENV_KEYS) if (o[k] !== undefined && (typeof o[k] !== 'string' || !o[k].trim())) problems.push(`${k} must be a non-empty string`);
  return problems;
}
