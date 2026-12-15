import { HttpError } from '@quack/sdk';
import { parseUnsubscribeHeaders, type UnsubscribeInfo } from './unsubscribe.ts';

export type AuthFetcher = <T>(email: string, url: string, init?: RequestInit) => Promise<T>;

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const MAX_BODY_CHARS = 12_000;
const MAX_BATCH_IDS = 100;
const META_CONCURRENCY = 10;
const BLOCKED_MODIFY_LABELS = new Set(['TRASH', 'SPAM']);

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
  listUnsubscribe?: UnsubscribeInfo;
};

export type MessageDetail = MessageSummary & {
  cc: string;
  messageIdHeader: string;
  body: string;
  truncated: boolean;
};

export type GmailLabel = { id: string; name: string; type: string };

export type ReplyContext = {
  messageId: string;
  threadId: string;
  from: string;
  replyTo: string;
  subject: string;
  messageIdHeader: string;
  references: string;
};

export type SendEmailInput = {
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body: string;
  replyToMessageId?: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
};

export type GmailFilterCriteria = {
  from?: string;
  to?: string;
  subject?: string;
  query?: string;
  negatedQuery?: string;
  hasAttachment?: boolean;
  excludeChats?: boolean;
  size?: number;
  sizeComparison?: 'larger' | 'smaller';
};

export type GmailFilterAction = {
  addLabelIds?: string[];
  removeLabelIds?: string[];
  forward?: string;
};

export type GmailFilter = {
  id: string;
  criteria: GmailFilterCriteria;
  action: GmailFilterAction;
};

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
  if (/[\r\n]/.test(value)) throw new HttpError(400, `${name} must not contain newline characters`);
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
  const listUnsubscribe = parseUnsubscribeHeaders(headerOf(headers, 'List-Unsubscribe'), headerOf(headers, 'List-Unsubscribe-Post'));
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
    ...(listUnsubscribe && { listUnsubscribe }),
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

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = Array.from<R>({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function normalizeBatchIds(ids: readonly string[]): string[] {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (!unique.length) throw new Error('messageIds must not be empty');
  if (unique.length > MAX_BATCH_IDS) throw new Error(`at most ${MAX_BATCH_IDS} messageIds per call`);
  return unique;
}

export type SearchPage = { messages: MessageSummary[]; nextPageToken?: string };

export type GmailClient = ReturnType<typeof createGmailClient>;

const SEARCH_META_QUERY = 'format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Unsubscribe-Post';
const PREVIEW_META_QUERY = 'format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date';
const PREVIEW_MAX = 50;

export type MessagePreview = { id: string; from: string; subject: string; date: string };

const toPreview = (m: RawMessage): MessagePreview => ({
  id: m.id,
  from: headerOf(m.payload?.headers, 'From'),
  subject: headerOf(m.payload?.headers, 'Subject'),
  date: headerOf(m.payload?.headers, 'Date'),
});

const UNSUB_META_QUERY = 'format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=List-Unsubscribe&metadataHeaders=List-Unsubscribe-Post';
const REPLY_META_QUERY = 'format=metadata&metadataHeaders=From&metadataHeaders=Reply-To&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=References';

const firstText = (...values: Array<string | undefined>): string => values.map((v) => v?.trim() ?? '').find(Boolean) ?? '';

function ensureRePrefix(subject: string): string {
  const trimmed = subject.trim();
  if (!trimmed) return 'Re:';
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

function mergeReferences(existing?: string, messageIdHeader?: string): string | undefined {
  const refs = existing?.trim() ?? '';
  const id = messageIdHeader?.trim() ?? '';
  if (refs && id) return refs.includes(id) ? refs : `${refs} ${id}`;
  return refs || id || undefined;
}

/** Resolves final email headers for a new send or threaded reply, defaulting To/Subject/In-Reply-To/References from reply context. */
export function resolveReplyFields(input: SendEmailInput, ctx?: ReplyContext): {
  to: string; cc?: string; bcc?: string; subject: string; body: string; threadId?: string; inReplyTo?: string; references?: string;
} {
  const to = firstText(input.to, ctx?.replyTo, ctx?.from);
  if (!to) throw new HttpError(400, 'to is required');
  const isReply = [input.replyToMessageId, input.threadId, input.inReplyTo, ctx?.messageId].some(Boolean);
  const rawSubject = firstText(input.subject, ctx?.subject);
  if (!rawSubject && !isReply) throw new HttpError(400, 'subject is required');
  if (!input.body.trim()) throw new HttpError(400, 'body is required');
  const out: { to: string; cc?: string; bcc?: string; subject: string; body: string; threadId?: string; inReplyTo?: string; references?: string } = {
    to,
    subject: isReply ? ensureRePrefix(rawSubject) : rawSubject,
    body: input.body,
  };
  const optional = {
    cc: firstText(input.cc),
    bcc: firstText(input.bcc),
    threadId: firstText(input.threadId, ctx?.threadId),
    inReplyTo: firstText(input.inReplyTo, ctx?.messageIdHeader),
    references: firstText(input.references, mergeReferences(ctx?.references, ctx?.messageIdHeader)),
  };
  for (const [k, v] of Object.entries(optional) as Array<[keyof typeof optional, string]>) {
    if (v) out[k] = v;
  }
  return out;
}

const toReplyContext = (msg: RawMessage): ReplyContext => {
  const headers = msg.payload?.headers;
  return {
    messageId: msg.id,
    threadId: msg.threadId,
    from: headerOf(headers, 'From'),
    replyTo: headerOf(headers, 'Reply-To'),
    subject: headerOf(headers, 'Subject'),
    messageIdHeader: headerOf(headers, 'Message-ID'),
    references: headerOf(headers, 'References'),
  };
};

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
  const add = [...new Set((raw.addLabelIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const remove = [...new Set((raw.removeLabelIds ?? []).map((id) => id.trim()).filter(Boolean))];
  return { ...(add.length && { addLabelIds: add }), ...(remove.length && { removeLabelIds: remove }) };
}

/** Gmail REST v1 client backed by an authenticated fetcher. */
export function createGmailClient(call: AuthFetcher) {
  const searchPage = async (account: string, opts: { query?: string; maxResults?: number; labelIds?: string[]; pageToken?: string }): Promise<SearchPage> => {
    const params = new URLSearchParams({ maxResults: String(Math.min(100, Math.max(1, opts.maxResults ?? 10))) });
    if (opts.query?.trim()) params.set('q', opts.query.trim());
    if (opts.pageToken?.trim()) params.set('pageToken', opts.pageToken.trim());
    for (const l of opts.labelIds ?? []) params.append('labelIds', l);
    const list = await call<{ messages?: Array<{ id: string }>; nextPageToken?: string }>(account, `${GMAIL_BASE}/messages?${params}`);
    const ids = list.messages ?? [];
    if (!ids.length) return { messages: [], ...(list.nextPageToken && { nextPageToken: list.nextPageToken }) };
    const rows = await mapBounded(ids, META_CONCURRENCY, (m) => call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(m.id)}?${SEARCH_META_QUERY}`));
    return { messages: rows.map((m) => summarize(account, m)), ...(list.nextPageToken && { nextPageToken: list.nextPageToken }) };
  };
  const listLabels = async (account: string): Promise<GmailLabel[]> => {
    const res = await call<{ labels?: GmailLabel[] }>(account, `${GMAIL_BASE}/labels`);
    return (res.labels ?? []).map((l) => ({ id: l.id, name: l.name, type: l.type }));
  };
  const replyContext = async (account: string, opts: { replyToMessageId?: string; threadId?: string }): Promise<ReplyContext> => {
    if (opts.replyToMessageId) {
      const msg = await call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(opts.replyToMessageId)}?${REPLY_META_QUERY}`);
      return toReplyContext(msg);
    }
    if (!opts.threadId) throw new Error('replyToMessageId or threadId is required');
    const thread = await call<{ messages?: RawMessage[] }>(account, `${GMAIL_BASE}/threads/${encodeURIComponent(opts.threadId)}?${REPLY_META_QUERY}`);
    const last = thread.messages?.at(-1);
    if (!last) throw new Error(`No messages found in thread ${opts.threadId}`);
    return toReplyContext(last);
  };
  return {
    searchPage,
    async search(account: string, opts: { query?: string; maxResults?: number; labelIds?: string[]; pageToken?: string }): Promise<MessageSummary[]> {
      return (await searchPage(account, opts)).messages;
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
    listLabels,
    async createLabel(account: string, rawName: string): Promise<{ account: string; id: string; name: string; created: boolean }> {
      const name = rawName.trim();
      if (!name || name.length > 200) throw new Error('label name must be 1..200 characters');
      const existing = (await listLabels(account)).find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (existing) return { account, id: existing.id, name: existing.name, created: false };
      const res = await call<GmailLabel>(account, `${GMAIL_BASE}/labels`, {
        method: 'POST',
        body: JSON.stringify({ name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }),
      });
      return { account, id: res.id, name: res.name, created: true };
    },
    async createDraft(account: string, input: { to: string; cc?: string; bcc?: string; subject: string; body: string; threadId?: string; inReplyTo?: string; references?: string }) {
      const raw = buildRawMessage(input);
      const message = { raw, ...(input.threadId && { threadId: input.threadId }) };
      const res = await call<{ id: string; message?: { id: string; threadId: string } }>(account, `${GMAIL_BASE}/drafts`, { method: 'POST', body: JSON.stringify({ message }) });
      return { account, draftId: res.id, messageId: res.message?.id ?? '', threadId: res.message?.threadId ?? input.threadId ?? '' };
    },
    replyContext,
    async send(account: string, input: SendEmailInput): Promise<{ account: string; messageId: string; threadId: string; to: string; subject: string }> {
      const missingReplyField = !input.to?.trim() || !input.subject?.trim() || !input.inReplyTo?.trim();
      const needsCtx = Boolean(input.replyToMessageId) || (Boolean(input.threadId) && missingReplyField);
      const ctx = needsCtx ? await replyContext(account, { replyToMessageId: input.replyToMessageId, threadId: input.threadId }) : undefined;
      const resolved = resolveReplyFields(input, ctx);
      const raw = buildRawMessage(resolved);
      const body = { raw, ...(resolved.threadId && { threadId: resolved.threadId }) };
      const res = await call<{ id: string; threadId?: string }>(account, `${GMAIL_BASE}/messages/send`, { method: 'POST', body: JSON.stringify(body) });
      return { account, messageId: res.id, threadId: res.threadId ?? resolved.threadId ?? '', to: resolved.to, subject: resolved.subject };
    },
    async listFilters(account: string): Promise<GmailFilter[]> {
      const res = await call<{ filter?: GmailFilter[] }>(account, `${GMAIL_BASE}/settings/filters`);
      return (res.filter ?? []).map((f) => ({ id: f.id, criteria: f.criteria ?? {}, action: f.action ?? {} }));
    },
    async createFilter(account: string, input: { criteria: GmailFilterCriteria; action: GmailFilterAction }): Promise<{ account: string; filter: GmailFilter }> {
      const criteria = cleanFilterCriteria(input.criteria);
      const action = cleanFilterAction(input.action);
      if (!Object.keys(criteria).length) throw new HttpError(400, 'at least one filter criterion (from, to, subject, query, negatedQuery, hasAttachment) is required');
      if (!action.addLabelIds?.length && !action.removeLabelIds?.length) throw new HttpError(400, 'at least one filter action (addLabelIds or removeLabelIds) is required');
      const res = await call<GmailFilter>(account, `${GMAIL_BASE}/settings/filters`, { method: 'POST', body: JSON.stringify({ criteria, action }) });
      return { account, filter: { id: res.id, criteria: res.criteria ?? criteria, action: res.action ?? action } };
    },
    async deleteFilter(account: string, rawFilterId: string): Promise<{ account: string; filterId: string; deleted: true }> {
      const filterId = rawFilterId.trim();
      if (!filterId) throw new HttpError(400, 'filterId is required');
      await call<void>(account, `${GMAIL_BASE}/settings/filters/${encodeURIComponent(filterId)}`, { method: 'DELETE' });
      return { account, filterId, deleted: true };
    },
    async modifyLabels(account: string, opts: { messageId?: string; threadId?: string; messageIds?: string[]; addLabels?: string[]; removeLabels?: string[] }) {
      const addLabelIds = opts.addLabels ?? [];
      const removeLabelIds = opts.removeLabels ?? [];
      if (addLabelIds.some((l) => BLOCKED_MODIFY_LABELS.has(l.toUpperCase()))) {
        throw new Error('Cannot add TRASH or SPAM via gmail_modify_labels; use gmail_trash to move messages to Trash');
      }
      if (opts.messageIds?.length) {
        const ids = normalizeBatchIds(opts.messageIds);
        await call<void>(account, `${GMAIL_BASE}/messages/batchModify`, { method: 'POST', body: JSON.stringify({ ids, addLabelIds, removeLabelIds }) });
        return { account, messageIds: ids, count: ids.length };
      }
      const body = JSON.stringify({ addLabelIds, removeLabelIds });
      if (opts.threadId) {
        const res = await call<{ id: string }>(account, `${GMAIL_BASE}/threads/${encodeURIComponent(opts.threadId)}/modify`, { method: 'POST', body });
        return { account, threadId: res.id };
      }
      if (!opts.messageId) throw new Error('messageId, threadId, or messageIds is required');
      const res = await call<{ id: string; labelIds?: string[] }>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(opts.messageId)}/modify`, { method: 'POST', body });
      return { account, messageId: res.id, labelIds: res.labelIds ?? [] };
    },
    async trash(account: string, opts: { messageId?: string; threadId?: string; messageIds?: string[] }) {
      if (opts.messageIds?.length) {
        const ids = normalizeBatchIds(opts.messageIds);
        await call<void>(account, `${GMAIL_BASE}/messages/batchModify`, { method: 'POST', body: JSON.stringify({ ids, addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] }) });
        return { account, messageIds: ids, count: ids.length, trashed: true };
      }
      if (opts.threadId) {
        const res = await call<{ id: string }>(account, `${GMAIL_BASE}/threads/${encodeURIComponent(opts.threadId)}/trash`, { method: 'POST' });
        return { account, threadId: res.id, trashed: true };
      }
      if (!opts.messageId) throw new Error('messageId, threadId, or messageIds is required');
      const res = await call<{ id: string }>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(opts.messageId)}/trash`, { method: 'POST' });
      return { account, messageId: res.id, trashed: true };
    },
    async unsubscribeMeta(account: string, messageId: string): Promise<{ account: string; messageId: string; from: string; subject: string; unsubscribe?: UnsubscribeInfo }> {
      const msg = await call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(messageId)}?${UNSUB_META_QUERY}`);
      const headers = msg.payload?.headers;
      const unsubscribe = parseUnsubscribeHeaders(headerOf(headers, 'List-Unsubscribe'), headerOf(headers, 'List-Unsubscribe-Post'));
      return { account, messageId: msg.id, from: headerOf(headers, 'From'), subject: headerOf(headers, 'Subject'), ...(unsubscribe && { unsubscribe }) };
    },
    async preview(account: string, opts: { messageId?: string; threadId?: string; messageIds?: string[] }): Promise<MessagePreview[]> {
      if (opts.messageIds?.length) {
        const ids = normalizeBatchIds(opts.messageIds).slice(0, PREVIEW_MAX);
        const rows = await mapBounded(ids, META_CONCURRENCY, (id) =>
          call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(id)}?${PREVIEW_META_QUERY}`).then(toPreview, () => ({ id, from: '', subject: id, date: '' })),
        );
        return rows;
      }
      if (opts.threadId) {
        const thread = await call<{ messages?: RawMessage[] }>(account, `${GMAIL_BASE}/threads/${encodeURIComponent(opts.threadId)}?${PREVIEW_META_QUERY}`);
        const first = thread.messages?.[0];
        return first ? [toPreview(first)] : [];
      }
      if (!opts.messageId) return [];
      const msg = await call<RawMessage>(account, `${GMAIL_BASE}/messages/${encodeURIComponent(opts.messageId)}?${PREVIEW_META_QUERY}`);
      return [toPreview(msg)];
    },
  };
}
