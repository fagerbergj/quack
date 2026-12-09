import { apiFetch, json } from '../../api.ts';

export type GoogleAccount = {
  email: string;
  label: string;
  scopes: string[];
  connectedAt: number;
  lastError: string | null;
  isDefault: boolean;
};

export type GoogleStatus = {
  configured: boolean;
  missingEnv: string[];
  redirectUri: string;
  accounts: GoogleAccount[];
};

export const getGoogleStatus = () => apiFetch('apps/google/status').then((r) => json<GoogleStatus>(r));

export const updateGoogleAccount = (email: string, patch: { label?: string; isDefault?: boolean }) =>
  apiFetch(`apps/google/accounts/${encodeURIComponent(email)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  }).then((r) => json<{ account: GoogleAccount }>(r));

export const disconnectGoogleAccount = (email: string) =>
  apiFetch(`apps/google/accounts/${encodeURIComponent(email)}`, { method: 'DELETE' }).then((r) => json<{ removed: string }>(r));

export function connectGoogleUrl(account?: string, opts?: { popup?: boolean }): string {
  const params = new URLSearchParams();
  if (account) params.set('account', account);
  if (opts?.popup) params.set('popup', '1');
  const qs = params.toString();
  return qs ? `apps/google/auth/start?${qs}` : 'apps/google/auth/start';
}
