import { apiFetch, json } from '../../api.ts';

export type MessagesStatus = {
  configured: boolean;
  missingEnv: string[];
  state?: 'unpaired' | 'pairing' | 'connecting' | 'connected' | 'error';
  pairingMode?: 'google' | 'qr';
  pairingEmoji?: string;
  pairingEmojiUrl?: string;
  qrUrl?: string;
  qrPngDataUrl?: string;
  phoneId?: string;
  connectedAt?: string;
  lastSyncAt?: string;
  phoneResponding?: boolean;
  conversationCount?: number;
  messageCount?: number;
  error?: string;
};

export const getMessagesStatus = () => apiFetch('apps/messages/status').then((r) => json<MessagesStatus>(r));
export const startMessagesPairing = (cookies?: string) =>
  apiFetch('apps/messages/pair/start', {
    method: 'POST',
    ...(cookies !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cookies }) }),
  }).then((r) => json<MessagesStatus>(r));
export const cancelMessagesPairing = () => apiFetch('apps/messages/pair/cancel', { method: 'POST' }).then((r) => json<MessagesStatus>(r));
export const disconnectMessages = (clearData = false) =>
  apiFetch(`apps/messages/pair/disconnect${clearData ? '?clearData=true' : ''}`, { method: 'POST' }).then((r) => json<MessagesStatus>(r));
export const syncMessages = () =>
  apiFetch('apps/messages/sync', { method: 'POST' }).then((r) => json<{ conversationCount: number; messageCount: number; status: MessagesStatus }>(r));
