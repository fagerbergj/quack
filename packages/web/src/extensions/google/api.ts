import { createClient, listVersions, startSession, toQuery, versionContent, type SealedArtifact } from '../../api.ts';

const api = createClient('apps/google');
const enc = encodeURIComponent;

export const BRIEFING_SESSION_KEY = 'briefing:daily';

export type GoogleAccount = { email: string; label: string; scopes: string[]; connectedAt: number; lastError: string | null; isDefault: boolean };
export type GoogleStatus = { configured: boolean; missingEnv: string[]; redirectUri: string; accounts: GoogleAccount[] };

export const getGoogleStatus = () => api.get<GoogleStatus>('/status');
export const updateGoogleAccount = (email: string, patch: { label?: string; isDefault?: boolean }) =>
  api.patch<{ account: GoogleAccount }>(`/accounts/${enc(email)}`, patch);
export const disconnectGoogleAccount = (email: string) => api.del<{ removed: string }>(`/accounts/${enc(email)}`);
export const modifyGmailLabels = (body: { account: string; messageId?: string; threadId?: string; addLabels?: string[]; removeLabels?: string[] }) =>
  api.post<{ account: string; threadId?: string; messageId?: string }>('/gmail/modify', body);
export const trashGmail = (body: { account: string; messageId?: string; threadId?: string }) =>
  api.post<{ account: string; threadId?: string; messageId?: string; trashed: boolean }>('/gmail/trash', body);

export async function getLatestBriefingVersion(): Promise<SealedArtifact | undefined> {
  return (await listVersions(BRIEFING_SESSION_KEY, 'a2ui.surface')).sort((a, b) => b.version - a.version)[0];
}

export async function getLatestBriefingDashboard(): Promise<SealedArtifact | undefined> {
  const latest = await getLatestBriefingVersion();
  return latest ? { ...latest, content: await versionContent(BRIEFING_SESSION_KEY, 'a2ui.surface', latest.version) } : undefined;
}

export const refreshBriefingDashboard = () =>
  startSession(BRIEFING_SESSION_KEY, 'quack', "Prepare today's interactive A2UI email and calendar dashboard.");

export const connectGoogleUrl = (account?: string, opts?: { popup?: boolean }): string =>
  `apps/google/auth/start${toQuery({ account, popup: opts?.popup ? '1' : undefined })}`;
