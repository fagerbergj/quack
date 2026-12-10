import { apiFetch, json, listArtifacts, startSession, type SealedArtifact } from '../../api.ts';

export const BRIEFING_SESSION_KEY = 'briefing:daily';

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

export const modifyGmailLabels = (body: { account: string; messageId?: string; threadId?: string; addLabels?: string[]; removeLabels?: string[] }) =>
  apiFetch('apps/google/gmail/modify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => json<{ account: string; threadId?: string; messageId?: string }>(r));

export const trashGmail = (body: { account: string; messageId?: string; threadId?: string }) =>
  apiFetch('apps/google/gmail/trash', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => json<{ account: string; threadId?: string; messageId?: string; trashed: boolean }>(r));

export async function getLatestBriefingDashboard(): Promise<SealedArtifact | undefined> {
  try {
    const items = await listArtifacts(BRIEFING_SESSION_KEY);
    return items.find((a) => a.kind === 'a2ui.surface');
  } catch {
    return undefined;
  }
}

export const refreshBriefingDashboard = () =>
  startSession(BRIEFING_SESSION_KEY, 'daily-briefing', "Prepare today's interactive A2UI email and calendar dashboard.");

export function connectGoogleUrl(account?: string, opts?: { popup?: boolean }): string {
  const params = new URLSearchParams();
  if (account) params.set('account', account);
  if (opts?.popup) params.set('popup', '1');
  const qs = params.toString();
  return qs ? `apps/google/auth/start?${qs}` : 'apps/google/auth/start';
}
