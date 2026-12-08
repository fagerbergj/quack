export type AuthFetcher = <T>(email: string, url: string, init?: RequestInit) => Promise<T>;

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const MAX_BODY_CHARS = 12_000;

type Header = { name: string; value: string };
type MimePart = { mimeType?: string; headers?: Header[]; body?: { data?: string }; parts?: MimePart[] };
type RawMessage = { id: string; threadId: string; labelIds?: string[]; snippet?: string; internalDate?: string; payload?: MimePart };

export type MessageSummary = {
  account: string;
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  labelIds: string[];
  unread: boolean;
};

export type MessageDetail = MessageSummary & {
  cc: string;
  messageIdHeader: string;
  body: string;
  truncated: boolean;
};

export type GmailLabel = { id: string; name: string; type: string };

const headerOf = (headers: Header[] | undefined, name: string): string =>
  headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

const decodeBase64Url = (data: string): string =>
  Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

const encodeBase64Url = (text: string): string =>
  Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Strips scripts/styles and HTML tags into readable plain text. */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function collectParts(part: MimePart | undefined, plain: string[], html: string[]): void {
  if (!part) return;
  if (part.body?.data) {
    if (part.mimeType === 'text/plain') plain.push(decodeBase64Url(part.body.data));
    else if (part.mimeType === 'text/html') html.push(decodeBase64Url(part.body.data));
  }
  for (const child of part.parts ?? []) collectParts(child, plain, html);
}

/** Extracts text/plain (preferred) or HTML-stripped text from a Gmail MIME payload. */
export function extractBody(payload: MimePart | undefined): { body: string; truncated: boolean } {
  const plain: string[] = [];
  const html: string[] = [];
  collectParts(payload, plain, html);
  const raw = (plain.length ? plain.join('\n\n') : html.map(stripHtml).join('\n\n')).trim();
  if (raw.length <= MAX_BODY_CHARS) return { body: raw, truncated: false };
  return { body: raw.slice(0, MAX_BODY_CHARS), truncated: true };
}

function cleanHeader(name: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`${name} must not contain newline characters`);
  return value.trim();
}

/** Builds a base64url-encoded RFC 2822 message, rejecting header newline injection. */
export function buildRawMessage(input: {
  to: string; cc?: string; bcc?: string; subject: string; body: string; inReplyTo?: string; references?: string;
}): string {
  const lines = [
    `To: ${cleanHeader('to', input.to)}`,
    ...(input.cc?.trim() ? [`Cc: ${cleanHeader('cc', input.cc)}`] : []),
    ...(input.bcc?.trim() ? [`Bcc: ${cleanHeader('bcc', input.bcc)}`] : []),
    `Subject: ${cleanHeader('subject', input.subject)}`,
    ...(input.inReplyTo?.trim() ? [`In-Reply-To: ${cleanHeader('inReplyTo', input.inReplyTo)}`] : []),
    ...(input.references?.trim() ? [`References: ${cleanHeader('references', input.references)}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    input.body,
  ];
  return encodeBase64Url(lines.join('\r\n'));
}

function summarize(account: string, msg: RawMessage): MessageSummary {
  const headers = msg.payload?.headers;
  const labelIds = msg.labelIds ?? [];
  return {
    account,
    id: msg.id,
    threadId: msg.threadId,
    from: headerOf(headers, 'From'),
    to: headerOf(headers, 'To'),
    subject: headerOf(headers, 'Subject'),
    date: headerOf(headers, 'Date'),
    snippet: msg.snippet ?? '',
    labelIds,
    unread: labelIds.includes('UNREAD'),
  };
}

function detailOf(account: string, msg: RawMessage): MessageDetail {
  const headers = msg.payload?.headers;
  const { body, truncated } = extractBody(msg.payload);
  return {
    ...summarize(account, msg),
    cc: headerOf(headers, 'Cc'),
    messageIdHeader: headerOf(headers, 'Message-ID'),
    body,
    truncated,
  };
}

export type GmailClient = ReturnType<typeof createGmailClient>;

/** Gmail REST v1 client backed by an authenticated fetcher. */
export function createGmailClient(call: AuthFetcher) {
  return {
    async search(account: string, opts: { query?: string; maxResults?: number; labelIds?: string[] }): Promise<MessageSummary[]> {
      const params = new URLSearchParams({ maxResults: String(Math.min(25, Math.max(1, opts.maxResults ?? 10))) });
      if (opts.query?.trim()) params.set('q', opts.query.trim());
      for (const l of opts.labelIds ?? []) params.append('labelIds', l);
      const list = await call<{ messages?: Array<{ id: string }> }>(account, `${GMAIL_BASE}/messages?${params}`);
      const ids = list.messages ?? [];
      if (!ids.length) return [];
      const metaQuery = 'format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date';
      const rows = await Promise.all(ids.map((m) => call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(m.id)}?${metaQuery}`)));
      return rows.map((m) => summarize(account, m));
    },
    async read(account: string, opts: { messageId?: string; threadId?: string }): Promise<MessageDetail[]> {
      if (opts.threadId) {
        const thread = await call<{ messages?: RawMessage[] }>(account, `${GMAIL_BASE}/threads/${encodeURIComponent(opts.threadId)}?format=full`);
        return (thread.messages ?? []).map((m) => detailOf(account, m));
      }
      if (!opts.messageId) throw new Error('messageId or threadId is required');
      const msg = await call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(opts.messageId)}?format=full`);
      return [detailOf(account, msg)];
    },
    async listLabels(account: string): Promise<GmailLabel[]> {
      const res = await call<{ labels?: GmailLabel[] }>(account, `${GMAIL_BASE}/labels`);
      return (res.labels ?? []).map((l) => ({ id: l.id, name: l.name, type: l.type }));
    },
    async createDraft(account: string, input: { to: string; cc?: string; bcc?: string; subject: string; body: string; threadId?: string; inReplyTo?: string; references?: string }) {
      const raw = buildRawMessage(input);
      const message = { raw, ...(input.threadId && { threadId: input.threadId }) };
      const res = await call<{ id: string; message?: { id: string; threadId: string } }>(account, `${GMAIL_BASE}/drafts`, { method: 'POST', body: JSON.stringify({ message }) });
      return { account, draftId: res.id, messageId: res.message?.id ?? '', threadId: res.message?.threadId ?? input.threadId ?? '' };
    },
    async send(account: string, input: { to: string; cc?: string; bcc?: string; subject: string; body: string; threadId?: string; inReplyTo?: string; references?: string }) {
      const raw = buildRawMessage(input);
      const res = await call<{ id: string; threadId: string }>(account, `${GMAIL_BASE}/messages/send`, {
        method: 'POST',
        body: JSON.stringify({ raw, ...(input.threadId && { threadId: input.threadId }) }),
      });
      return { account, messageId: res.id, threadId: res.threadId };
    },
    async modifyLabels(account: string, opts: { messageId?: string; threadId?: string; addLabels?: string[]; removeLabels?: string[] }) {
      const body = JSON.stringify({ addLabelIds: opts.addLabels ?? [], removeLabelIds: opts.removeLabels ?? [] });
      if (opts.threadId) {
        const res = await call<{ id: string }>(account, `${GMAIL_BASE}/threads/${encodeURIComponent(opts.threadId)}/modify`, { method: 'POST', body });
        return { account, threadId: res.id };
      }
      if (!opts.messageId) throw new Error('messageId or threadId is required');
      const res = await call<{ id: string; labelIds?: string[] }>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(opts.messageId)}/modify`, { method: 'POST', body });
      return { account, messageId: res.id, labelIds: res.labelIds ?? [] };
    },
    async trash(account: string, opts: { messageId?: string; threadId?: string }) {
      if (opts.threadId) {
        const res = await call<{ id: string }>(account, `${GMAIL_BASE}/threads/${encodeURIComponent(opts.threadId)}/trash`, { method: 'POST' });
        return { account, threadId: res.id, trashed: true };
      }
      if (!opts.messageId) throw new Error('messageId or threadId is required');
      const res = await call<{ id: string }>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(opts.messageId)}/trash`, { method: 'POST' });
      return { account, messageId: res.id, trashed: true };
    },
  };
}
