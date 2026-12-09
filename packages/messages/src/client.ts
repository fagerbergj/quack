export type Participant = {
  id: string;
  name: string;
  number?: string;
  formattedNumber?: string;
  isMe?: boolean;
};

export type Conversation = {
  id: string;
  name: string;
  isGroup: boolean;
  unread: boolean;
  lastMessageMs: number;
  lastMessageAt?: string;
  latestPreview?: string;
  latestFromMe: boolean;
  participants?: Participant[];
};

export type TextMessage = {
  id: string;
  conversationId: string;
  senderId?: string;
  senderName?: string;
  fromMe: boolean;
  body: string;
  timestampMs: number;
  timestamp: string;
  mediaType?: string;
};

export type SearchHit = TextMessage & {
  conversationName: string;
  isGroup: boolean;
};

export type UnansweredThread = Conversation & {
  lastMessageBody: string;
  lastSenderName?: string;
  pendingReplyCount: number;
};

export type SidecarStatus = {
  state: 'unpaired' | 'pairing' | 'connecting' | 'connected' | 'error';
  pairingEmoji?: string;
  qrUrl?: string;
  qrPngDataUrl?: string;
  phoneId?: string;
  connectedAt?: string;
  lastSyncAt?: string;
  phoneResponding: boolean;
  conversationCount: number;
  messageCount: number;
  error?: string;
};

export type StartPairingInput = {
  cookies?: string | Record<string, string>;
};

export type MessagesClient = {
  status: () => Promise<SidecarStatus>;
  startPairing: (input?: StartPairingInput) => Promise<SidecarStatus>;
  cancelPairing: () => Promise<SidecarStatus>;
  disconnect: (clearData?: boolean) => Promise<SidecarStatus>;
  sync: () => Promise<{ conversationCount: number; messageCount: number; status: SidecarStatus }>;
  listConversations: (opts?: { q?: string; unreadOnly?: boolean; limit?: number }) => Promise<{ conversations: Conversation[] }>;
  readMessages: (conversationId: string, opts?: { limit?: number; before?: number }) => Promise<{ conversation: Conversation | null; messages: TextMessage[] }>;
  search: (opts: { q: string; conversationId?: string; limit?: number }) => Promise<{ query: string; results: SearchHit[] }>;
  unanswered: (opts?: { days?: number; limit?: number }) => Promise<{ days: number; threads: UnansweredThread[] }>;
};

export class SidecarError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Reads a JSON response and throws SidecarError on non-2xx statuses. */
export async function readJsonResponse<T>(res: Response, fallbackLabel: string): Promise<T> {
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { detail: text };
  }
  if (!res.ok) {
    const msg = typeof parsed.detail === 'string' && parsed.detail
      ? parsed.detail
      : typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : `${fallbackLabel} HTTP ${res.status}`;
    throw new SidecarError(res.status, msg);
  }
  return parsed as T;
}

const buildQs = (entries: Record<string, string | number | boolean | undefined>): string => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(entries)) {
    if (v !== undefined && v !== false && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
};

export function createMessagesClient(opts: { baseUrl: string; token?: string; fetch?: typeof fetch; timeoutMs?: number }): MessagesClient {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const headers: Record<string, string> = opts.token ? { authorization: `Bearer ${opts.token}` } : {};

  async function request<T>(method: string, path: string, reqOpts?: { body?: unknown; timeoutMs?: number; timeoutMessage?: string }): Promise<T> {
    const reqHeaders: Record<string, string> = { ...headers };
    let body: string | undefined;
    if (reqOpts?.body !== undefined) {
      reqHeaders['content-type'] = 'application/json';
      body = JSON.stringify(reqOpts.body);
    }
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: reqHeaders,
        ...(body !== undefined && { body }),
        signal: AbortSignal.timeout(reqOpts?.timeoutMs ?? timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new SidecarError(504, reqOpts?.timeoutMessage ?? 'The Google Messages sidecar timed out.');
      }
      throw err;
    }
    return readJsonResponse<T>(res, 'sidecar returned');
  }

  return {
    status: () => request<SidecarStatus>('GET', '/status'),
    // Sidecar parses cURL, raw Cookie header, or JSON map; Gaia init waits up to 20s for phone response.
    startPairing: (input) => request<SidecarStatus>('POST', '/pair/start', {
      ...(input?.cookies !== undefined && { body: { cookies: input.cookies } }),
      timeoutMs: Math.max(timeoutMs, 35_000),
      timeoutMessage: 'The sidecar timed out waiting for an emoji — keep Google Messages open on your phone and retry.',
    }),
    cancelPairing: () => request<SidecarStatus>('POST', '/pair/cancel'),
    disconnect: (clearData = false) => request<SidecarStatus>('POST', `/pair/disconnect${buildQs({ clearData })}`),
    sync: () => request('POST', '/sync'),
    listConversations: (q = {}) => request('GET', `/conversations${buildQs(q)}`),
    readMessages: (conversationId, q = {}) => request('GET', `/conversations/${encodeURIComponent(conversationId)}/messages${buildQs(q)}`),
    search: (q) => request('GET', `/search${buildQs(q)}`),
    unanswered: (q = {}) => request('GET', `/unanswered${buildQs(q)}`),
  };
}
