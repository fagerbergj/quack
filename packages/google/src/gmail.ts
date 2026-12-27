import { badRequest, mapLimit } from '@quack/sdk';
import { parseUnsubscribeHeaders, type UnsubscribeInfo } from './unsubscribe.ts';

export type AuthFetcher = <T>(email: string, url: string, init?: RequestInit) => Promise<T>;

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const MAX_BODY_CHARS = 12_000;
const MAX_BATCH_IDS = 100;
const META_CONCURRENCY = 10;
const PREVIEW_MAX = 50;
const BLOCKED_MODIFY_LABELS = new Set(['TRASH', 'SPAM']);
const SEARCH_META_QUERY = 'format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Unsubscribe-Post';
const PREVIEW_META_QUERY = 'format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date';
const UNSUB_META_QUERY = 'format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Unsubscribe-Post';

type Header = { name: string; value: string };
type MimePart = { mimeType?: string; headers?: Header[]; body?: { data?: string }; parts?: MimePart[] };
type RawMessage = { id: string; threadId: string; labelIds?: string[]; snippet?: string; internalDate?: string; payload?: MimePart };

export type MessageSummary = {
  account: string; id: string; threadId: string; from: string; to: string; subject: string;
  date: string; snippet: string; labelIds: string[]; unread: boolean; listUnsubscribe?: UnsubscribeInfo;
};
export type MessageDetail = MessageSummary & { cc: string; messageIdHeader: string; body: string; truncated: boolean };
export type MessagePreview = { id: string; from: string; subject: string; date: string };
export type GmailLabel = { id: string; name: string; type: string };
export type GmailFilterCriteria = {
  from?: string; to?: string; subject?: string; query?: string; negatedQuery?: string;
  hasAttachment?: boolean; excludeChats?: boolean; size?: number; sizeComparison?: 'larger' | 'smaller';
};
export type GmailFilterAction = { addLabelIds?: string[]; removeLabelIds?: string[]; forward?: string };
export type GmailFilter = { id: string; criteria: GmailFilterCriteria; action: GmailFilterAction };
export type SearchPage = { messages: MessageSummary[]; nextPageToken?: string };
export type GmailClient = ReturnType<typeof createGmailClient>;

const headerOf = (headers: Header[] | undefined, name: string) => headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
const decodeBase64Url = (data: string) => Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const encodeBase64Url = (text: string) => Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Strips scripts/styles and HTML tags into readable plain text. */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/gi, (m) => ({ '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" })[m.toLowerCase()] ?? m)
    .replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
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
  return raw.length <= MAX_BODY_CHARS ? { body: raw, truncated: false } : { body: raw.slice(0, MAX_BODY_CHARS), truncated: true };
}

function cleanHeader(name: string, value: string): string {
  if (/[\r\n]/.test(value)) throw badRequest(`${name} must not contain newline characters`);
  return value.trim();
}

/** Builds a base64url-encoded RFC 2822 message, rejecting header newline injection. */
export function buildRawMessage(input: {
  to: string; cc?: string; bcc?: string; subject: string; body: string; inReplyTo?: string; references?: string;
}): string {
  return encodeBase64Url([
    `To: ${cleanHeader('to', input.to)}`,
    ...(input.cc?.trim() ? [`Cc: ${cleanHeader('cc', input.cc)}`] : []),
    ...(input.bcc?.trim() ? [`Bcc: ${cleanHeader('bcc', input.bcc)}`] : []),
    `Subject: ${cleanHeader('subject', input.subject)}`,
    ...(input.inReplyTo?.trim() ? [`In-Reply-To: ${cleanHeader('inReplyTo', input.inReplyTo)}`] : []),
    ...(input.references?.trim() ? [`References: ${cleanHeader('references', input.references)}`] : []),
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', '', input.body,
  ].join('\r\n'));
}

function summarize(account: string, msg: RawMessage): MessageSummary {
  const h = msg.payload?.headers;
  const labelIds = msg.labelIds ?? [];
  const listUnsubscribe = parseUnsubscribeHeaders(headerOf(h, 'List-Unsubscribe'), headerOf(h, 'List-Unsubscribe-Post'));
  return {
    account, id: msg.id, threadId: msg.threadId, from: headerOf(h, 'From'), to: headerOf(h, 'To'),
    subject: headerOf(h, 'Subject'), date: headerOf(h, 'Date'), snippet: msg.snippet ?? '',
    labelIds, unread: labelIds.includes('UNREAD'), ...(listUnsubscribe && { listUnsubscribe }),
  };
}

const detailOf = (account: string, msg: RawMessage): MessageDetail => ({
  ...summarize(account, msg),
  cc: headerOf(msg.payload?.headers, 'Cc'),
  messageIdHeader: headerOf(msg.payload?.headers, 'Message-ID'),
  ...extractBody(msg.payload),
});

const toPreview = (m: RawMessage): MessagePreview => ({
  id: m.id, from: headerOf(m.payload?.headers, 'From'), subject: headerOf(m.payload?.headers, 'Subject'), date: headerOf(m.payload?.headers, 'Date'),
});

function normalizeBatchIds(ids: readonly string[]): string[] {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (!unique.length) throw new Error('messageIds must not be empty');
  if (unique.length > MAX_BATCH_IDS) throw new Error(`at most ${MAX_BATCH_IDS} messageIds per call`);
  return unique;
}

function cleanFilterCriteria(raw: GmailFilterCriteria): GmailFilterCriteria {
  const out: GmailFilterCriteria = {};
  for (const k of ['from', 'to', 'subject', 'query', 'negatedQuery'] as const) {
    const v = raw[k]?.trim();
    if (v) out[k] = v;
  }
  if (typeof raw.hasAttachment === 'boolean') out.hasAttachment = raw.hasAttachment;
  if (typeof raw.excludeChats === 'boolean') out.excludeChats = raw.excludeChats;
  if (typeof raw.size === 'number' && raw.size > 0) {
    out.size = Math.floor(raw.size);
    if (raw.sizeComparison === 'larger' || raw.sizeComparison === 'smaller') out.sizeComparison = raw.sizeComparison;
  }
  return out;
}

function cleanFilterAction(raw: GmailFilterAction): GmailFilterAction {
  const clean = (xs?: string[]) => [...new Set((xs ?? []).map((id) => id.trim()).filter(Boolean))];
  const [add, remove] = [clean(raw.addLabelIds), clean(raw.removeLabelIds)];
  return { ...(add.length && { addLabelIds: add }), ...(remove.length && { removeLabelIds: remove }) };
}

/** Gmail REST v1 client backed by an authenticated fetcher. */
export function createGmailClient(call: AuthFetcher) {
  const post = <T>(account: string, path: string, body?: unknown) =>
    call<T>(account, `${GMAIL_BASE}${path}`, { method: 'POST', ...(body !== undefined && { body: JSON.stringify(body) }) });

  const searchPage = async (account: string, opts: { query?: string; maxResults?: number; labelIds?: string[]; pageToken?: string }): Promise<SearchPage> => {
    const params = new URLSearchParams({ maxResults: String(Math.min(100, Math.max(1, opts.maxResults ?? 10))) });
    if (opts.query?.trim()) params.set('q', opts.query.trim());
    if (opts.pageToken?.trim()) params.set('pageToken', opts.pageToken.trim());
    for (const l of opts.labelIds ?? []) params.append('labelIds', l);
    const list = await call<{ messages?: Array<{ id: string }>; nextPageToken?: string } | undefined>(account, `${GMAIL_BASE}/messages?${params}`);
    const ids = list?.messages ?? [];
    if (!ids.length) return { messages: [], ...(list?.nextPageToken && { nextPageToken: list.nextPageToken }) };
    const rows = await mapLimit(ids, META_CONCURRENCY, (m) => call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(m.id)}?${SEARCH_META_QUERY}`));
    return { messages: rows.map((m) => summarize(account, m)), ...(list?.nextPageToken && { nextPageToken: list.nextPageToken }) };
  };

  const listLabels = async (account: string): Promise<GmailLabel[]> =>
    ((await call<{ labels?: GmailLabel[] } | undefined>(account, `${GMAIL_BASE}/labels`))?.labels ?? []).map(({ id, name, type }) => ({ id, name, type }));

  return {
    searchPage,
    search: async (account: string, opts: { query?: string; maxResults?: number; labelIds?: string[]; pageToken?: string }) => (await searchPage(account, opts)).messages,
    async read(account: string, opts: { messageId?: string; threadId?: string }): Promise<MessageDetail[]> {
      if (opts.threadId) {
        const thread = await call<{ messages?: RawMessage[] } | undefined>(account, `${GMAIL_BASE}/threads/${encodeURIComponent(opts.threadId)}?format=full`);
        return (thread?.messages ?? []).map((m) => detailOf(account, m));
      }
      if (!opts.messageId) throw new Error('messageId or threadId is required');
      const msg = await call<RawMessage | undefined>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(opts.messageId)}?format=full`);
      return msg ? [detailOf(account, msg)] : [];
    },
    listLabels,
    async createLabel(account: string, rawName: string): Promise<{ account: string; id: string; name: string; created: boolean }> {
      const name = rawName.trim();
      if (!name || name.length > 200) throw new Error('label name must be 1..200 characters');
      const existing = (await listLabels(account)).find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (existing) return { account, id: existing.id, name: existing.name, created: false };
      const res = await post<GmailLabel | undefined>(account, '/labels', { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' });
      if (!res?.id) throw new Error('Gmail returned an empty label response');
      return { account, id: res.id, name: res.name, created: true };
    },
    async createDraft(account: string, input: { to: string; cc?: string; bcc?: string; subject: string; body: string; threadId?: string; inReplyTo?: string; references?: string }) {
      const message = { raw: buildRawMessage(input), ...(input.threadId && { threadId: input.threadId }) };
      const res = await post<{ id: string; message?: { id: string; threadId: string } } | undefined>(account, '/drafts', { message });
      if (!res?.id) throw new Error('Gmail returned an empty draft response');
      return { account, draftId: res.id, messageId: res.message?.id ?? '', threadId: res.message?.threadId ?? input.threadId ?? '' };
    },
    async listFilters(account: string): Promise<GmailFilter[]> {
      const res = await call<{ filter?: GmailFilter[] } | undefined>(account, `${GMAIL_BASE}/settings/filters`);
      return (res?.filter ?? []).map((f) => ({ id: f.id, criteria: f.criteria ?? {}, action: f.action ?? {} }));
    },
    async createFilter(account: string, input: { criteria: GmailFilterCriteria; action: GmailFilterAction }): Promise<{ account: string; filter: GmailFilter }> {
      const [criteria, action] = [cleanFilterCriteria(input.criteria), cleanFilterAction(input.action)];
      if (!Object.keys(criteria).length) throw badRequest('at least one filter criterion (from, to, subject, query, negatedQuery, hasAttachment) is required');
      if (!action.addLabelIds?.length && !action.removeLabelIds?.length) throw badRequest('at least one filter action (addLabelIds or removeLabelIds) is required');
      const res = await post<GmailFilter>(account, '/settings/filters', { criteria, action });
      return { account, filter: { id: res.id, criteria: res.criteria ?? criteria, action: res.action ?? action } };
    },
    async deleteFilter(account: string, rawFilterId: string): Promise<{ account: string; filterId: string; deleted: true }> {
      const filterId = rawFilterId.trim();
      if (!filterId) throw badRequest('filterId is required');
      await call<void>(account, `${GMAIL_BASE}/settings/filters/${encodeURIComponent(filterId)}`, { method: 'DELETE' });
      return { account, filterId, deleted: true };
    },
    async modifyLabels(account: string, opts: { messageId?: string; threadId?: string; messageIds?: string[]; addLabels?: string[]; removeLabels?: string[] }) {
      const [addLabelIds, removeLabelIds] = [opts.addLabels ?? [], opts.removeLabels ?? []];
      if (addLabelIds.some((l) => BLOCKED_MODIFY_LABELS.has(l.toUpperCase()))) {
        throw new Error('Cannot add TRASH or SPAM via gmail_modify_labels; use gmail_trash to move messages to Trash');
      }
      if (opts.messageIds?.length) {
        const ids = normalizeBatchIds(opts.messageIds);
        await post<void>(account, '/messages/batchModify', { ids, addLabelIds, removeLabelIds });
        return { account, messageIds: ids, count: ids.length };
      }
      if (opts.threadId) return { account, threadId: (await post<{ id: string }>(account, `/threads/${encodeURIComponent(opts.threadId)}/modify`, { addLabelIds, removeLabelIds })).id };
      if (!opts.messageId) throw new Error('messageId, threadId, or messageIds is required');
      const res = await post<{ id: string; labelIds?: string[] }>(account, `/messages/${encodeURIComponent(opts.messageId)}/modify`, { addLabelIds, removeLabelIds });
      return { account, messageId: res.id, labelIds: res.labelIds ?? [] };
    },
    async trash(account: string, opts: { messageId?: string; threadId?: string; messageIds?: string[] }) {
      if (opts.messageIds?.length) {
        const ids = normalizeBatchIds(opts.messageIds);
        await post<void>(account, '/messages/batchModify', { ids, addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] });
        return { account, messageIds: ids, count: ids.length, trashed: true };
      }
      if (opts.threadId) return { account, threadId: (await post<{ id: string }>(account, `/threads/${encodeURIComponent(opts.threadId)}/trash`)).id, trashed: true };
      if (!opts.messageId) throw new Error('messageId, threadId, or messageIds is required');
      return { account, messageId: (await post<{ id: string }>(account, `/messages/${encodeURIComponent(opts.messageId)}/trash`)).id, trashed: true };
    },
    async unsubscribeMeta(account: string, messageId: string): Promise<{ account: string; messageId: string; from: string; subject: string; unsubscribe?: UnsubscribeInfo }> {
      const msg = await call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(messageId)}?${UNSUB_META_QUERY}`);
      const h = msg.payload?.headers;
      const unsubscribe = parseUnsubscribeHeaders(headerOf(h, 'List-Unsubscribe'), headerOf(h, 'List-Unsubscribe-Post'));
      return { account, messageId: msg.id, from: headerOf(h, 'From'), subject: headerOf(h, 'Subject'), ...(unsubscribe && { unsubscribe }) };
    },
    async preview(account: string, opts: { messageId?: string; threadId?: string; messageIds?: string[] }): Promise<MessagePreview[]> {
      if (opts.messageIds?.length) {
        const ids = normalizeBatchIds(opts.messageIds).slice(0, PREVIEW_MAX);
        return mapLimit(ids, META_CONCURRENCY, (id) =>
          call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(id)}?${PREVIEW_META_QUERY}`).then(toPreview, () => ({ id, from: '', subject: id, date: '' })),
        );
      }
      if (opts.threadId) {
        const first = (await call<{ messages?: RawMessage[] }>(account, `${GMAIL_BASE}/threads/${encodeURIComponent(opts.threadId)}?${PREVIEW_META_QUERY}`)).messages?.[0];
        return first ? [toPreview(first)] : [];
      }
      if (!opts.messageId) return [];
      return [toPreview(await call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(opts.messageId)}?${PREVIEW_META_QUERY}`))];
    },
  };
}
