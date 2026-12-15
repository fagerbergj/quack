import type { CodeResult, Declaration, Rubric } from '@quack/judge';
import { createMcpHandler, evalHttpService, sendProblem, type EvalAdapter, type EvalService } from '@quack/sdk';
import { A2UI_SURFACE_KIND, validateA2uiSurface, type A2uiSurfaceDocument } from './a2ui.ts';
import type { CalendarEvent, CalendarInfo } from './calendar.ts';
import type { PublicAccount } from './db.ts';
import type { GmailLabel, MessageDetail, MessageSummary } from './gmail.ts';
import { googleMcpTools, type GoogleRequester } from './tools.ts';

export type GoogleEvalFixture = {
  accounts: Array<Pick<PublicAccount, 'email'> & Partial<PublicAccount>>;
  messages?: Array<Pick<MessageSummary, 'id' | 'threadId' | 'from' | 'subject' | 'date' | 'snippet'> & Partial<MessageDetail>>;
  labels?: Array<GmailLabel & { account?: string }>;
  calendars?: CalendarInfo[];
  events?: Array<Pick<CalendarEvent, 'id' | 'summary' | 'start' | 'end'> & Partial<CalendarEvent>>;
};

const RICH_WIDGETS = new Set(['StatTile', 'EventRow', 'EmailRow', 'Callout', 'Badge', 'Details', 'Grid']);

function parseComponents(raw: string): Array<Record<string, unknown>> {
  try {
    const doc = JSON.parse(raw) as Partial<A2uiSurfaceDocument>;
    return (doc.messages ?? []).flatMap((m) => {
      const list = (m.updateComponents as { components?: unknown } | undefined)?.components;
      return Array.isArray(list) ? list.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object')) : [];
    });
  } catch {
    return [];
  }
}

function checkValidA2ui(content: string): CodeResult {
  const problems = validateA2uiSurface(content);
  return problems.length ? { met: 0, detail: problems.join('; ') } : { met: 1 };
}

function checkSubstantiveComponents(content: string): CodeResult {
  const comps = parseComponents(content);
  const rich = comps.filter((c) => typeof c.component === 'string' && RICH_WIDGETS.has(c.component));
  return comps.length >= 4 && rich.length >= 1
    ? { met: 1 }
    : { met: 0, detail: `found ${comps.length} components (${rich.length} rich widgets); expected at least 4 components with >= 1 rich widget` };
}

function checkBriefingWidgets(content: string): CodeResult {
  const kinds = new Set(parseComponents(content).map((c) => c.component).filter((k): k is string => typeof k === 'string' && RICH_WIDGETS.has(k)));
  return kinds.size >= 2
    ? { met: 1 }
    : { met: kinds.size === 1 ? 0.5 : 0, detail: `uses ${kinds.size} distinct rich widget type(s); expected >= 2` };
}

export const a2uiDeclaration: Declaration = {
  scopes: { surface: { split: { name: 'whole', from: 'surface' }, piece: 'surface' } },
  checks: {},
};

export const a2uiRubric: Rubric = {
  name: 'google.a2ui',
  version: 1,
  threshold: 0.8,
  criteria: [
    {
      id: 'structure',
      checks: [
        { id: 'valid_a2ui', label: 'Valid A2UI v1.0 surface with safe URLs and allowlisted actions', weight: 'gate', code: checkValidA2ui },
        { id: 'substantive_components', label: 'Contains substantive dashboard components', weight: 'gate', code: checkSubstantiveComponents },
        { id: 'briefing_widgets', label: 'Uses multiple structured briefing widgets', weight: 1, code: checkBriefingWidgets },
      ],
    },
  ],
};

function matchesAccount(itemAccount: string | undefined, filter: unknown, accounts: ReadonlyArray<{ email: string; label?: string | null }>): boolean {
  if (typeof filter !== 'string' || !filter.trim()) return true;
  const q = filter.trim().toLowerCase();
  const target = accounts.find((a) => a.email.toLowerCase() === q || a.label?.toLowerCase() === q)?.email.toLowerCase() ?? q;
  return (itemAccount ?? accounts[0]?.email ?? '').toLowerCase() === target;
}

const fullAccounts = (pin: GoogleEvalFixture): PublicAccount[] =>
  (pin.accounts ?? []).map((a, i) => ({
    email: a.email, label: a.label ?? '', isDefault: a.isDefault ?? i === 0,
    scopes: a.scopes ?? [], connectedAt: a.connectedAt ?? 0, lastError: a.lastError ?? null,
  }));

function handleGmailRead(base: string, body: Record<string, unknown>, isGet: boolean, pin: GoogleEvalFixture, defaultEmail: string): unknown {
  const accounts = pin.accounts ?? [];
  if (base === '/gmail/search') {
    const query = typeof body.query === 'string' ? body.query.toLowerCase() : '';
    const msgs = (pin.messages ?? []).filter((m) => matchesAccount(m.account, body.account, accounts) && (!query.includes('is:unread') || m.unread));
    return { messages: msgs.map((m) => ({ ...m, account: m.account || defaultEmail, to: m.to ?? defaultEmail, labelIds: m.labelIds ?? ['INBOX'], unread: Boolean(m.unread) })) };
  }
  if (base === '/gmail/read') {
    const msgs = (pin.messages ?? []).filter((m) => (body.messageId && m.id === body.messageId) || (body.threadId && m.threadId === body.threadId));
    const detail: MessageDetail[] = msgs.map((m) => ({
      ...m, account: m.account || defaultEmail, to: m.to ?? defaultEmail, cc: m.cc ?? '',
      labelIds: m.labelIds ?? ['INBOX'], unread: Boolean(m.unread), messageIdHeader: m.messageIdHeader ?? `<${m.id}@eval.local>`,
      body: m.body ?? m.snippet, truncated: false,
    }));
    return { account: detail[0]?.account ?? defaultEmail, messages: detail };
  }
  if (isGet && base === '/gmail/labels') {
    const labels = pin.labels ?? [{ id: 'INBOX', name: 'INBOX', type: 'system', account: defaultEmail }];
    return { labels: labels.map((l) => ({ ...l, account: l.account || defaultEmail })) };
  }
  if (isGet && base === '/gmail/filters') return { filters: [] };
  return undefined;
}

function handleCalendarRead(base: string, body: Record<string, unknown>, pin: GoogleEvalFixture, defaultEmail: string): unknown {
  const accounts = pin.accounts ?? [];
  if (base === '/calendar/list') {
    const calendars = pin.calendars ?? accounts.map((a) => ({ account: a.email, id: 'primary', summary: a.email, primary: true, accessRole: 'owner' }));
    return { calendars };
  }
  const events = (pin.events ?? []).filter((e) => matchesAccount(e.account, body.account, accounts));
  if (base === '/calendar/events') {
    return { events: events.map((e) => ({ ...e, account: e.account || defaultEmail, calendarId: e.calendarId || 'primary', allDay: Boolean(e.allDay), attendees: e.attendees ?? [] })) };
  }
  if (base === '/calendar/freebusy') {
    return { busy: events.map((e) => ({ account: e.account || defaultEmail, calendarId: e.calendarId || 'primary', start: e.start, end: e.end })) };
  }
  return undefined;
}

function handleReadRoute(path: string, body: Record<string, unknown>, isGet: boolean, pin: GoogleEvalFixture): unknown {
  const accounts = fullAccounts(pin);
  const defaultEmail = accounts[0]?.email ?? 'user@example.com';
  const base = path.split('?')[0]!;
  if (base === '/accounts') return { accounts };
  return handleGmailRead(base, body, isGet, pin, defaultEmail) ?? handleCalendarRead(base, body, pin, defaultEmail);
}

function fixtureFilter(args: Record<string, unknown>, seq: number) {
  const criteria: Record<string, unknown> = {};
  for (const k of ['from', 'to', 'subject', 'query', 'negatedQuery'] as const) {
    if (typeof args[k] === 'string' && args[k]) criteria[k] = args[k];
  }
  if (typeof args.hasAttachment === 'boolean') criteria.hasAttachment = args.hasAttachment;
  const action: Record<string, unknown> = {};
  if (Array.isArray(args.addLabelIds)) action.addLabelIds = args.addLabelIds;
  if (Array.isArray(args.removeLabelIds)) action.removeLabelIds = args.removeLabelIds;
  return { id: `flt-${seq}`, criteria, action };
}

const WRITE_ROUTES: Record<string, (account: string, args: Record<string, unknown>, seq: number) => unknown> = {
  '/gmail/labels': (account, args, seq) => ({ account, id: `Label_${seq}`, name: typeof args.name === 'string' ? args.name : '', created: true }),
  '/gmail/drafts': (account, _args, seq) => ({ draftId: `draft-${seq}`, account }),
  '/gmail/send': (account, args, seq) => ({ account, messageId: `sent-${seq}`, threadId: args.threadId ?? `th-${seq}`, to: args.to ?? '', subject: args.subject ?? '' }),
  '/gmail/filters': (account, args, seq) => ({ account, filter: fixtureFilter(args, seq) }),
  '/gmail/filters/delete': (account, args) => ({ account, filterId: args.filterId ?? '', deleted: true }),
};

function handleWriteRoute(path: string, account: string, args: Record<string, unknown>, seq: number): unknown {
  const handler = WRITE_ROUTES[path];
  if (handler) return handler(account, args, seq);
  if (path.startsWith('/calendar/events/')) {
    const id = args.eventId ?? `ev-${seq}`;
    return { account, eventId: id, event: { id, account, calendarId: args.calendarId ?? 'primary', summary: args.summary ?? '', start: args.start ?? '', end: args.end ?? '', attendees: [] } };
  }
  return { account, threadId: args.threadId, messageId: args.messageId };
}

function fixtureRequester(pin: GoogleEvalFixture, captured: unknown[]): GoogleRequester {
  const defaultEmail = pin.accounts[0]?.email ?? 'user@example.com';
  return async <T>(path: string, body?: unknown) => {
    const isGet = body === undefined;
    const args = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const read = handleReadRoute(path, args, isGet, pin);
    if (read !== undefined) return { ok: true, data: read as T };
    captured.push({ path, body: args });
    const account = typeof args.account === 'string' && args.account ? args.account : defaultEmail;
    return { ok: true, data: handleWriteRoute(path, account, args, captured.length) as T };
  };
}

/** Deterministic offline eval double serving `/apps/google/mcp` and `/apps/google/accounts` from a pinned fixture. */
export function googleEvalService(pin: GoogleEvalFixture): Promise<EvalService> {
  const captured: unknown[] = [];
  const mcp = createMcpHandler({ name: 'google', version: '1.0.0', tools: googleMcpTools(fixtureRequester(pin, captured)) });
  return evalHttpService('google', async (incoming, res) => {
    const path = (incoming.url ?? '').replace(/^\/apps\/google/, '');
    if (incoming.method === 'POST' && path === '/mcp') { await mcp(incoming, res); return; }
    if (incoming.method === 'GET' && path === '/accounts') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ accounts: fullAccounts(pin) }));
      return;
    }
    sendProblem(res, 404, 'not available in eval');
  }, captured);
}

export const googleEvalAdapter: EvalAdapter = {
  kind: A2UI_SURFACE_KIND.kind,
  services: { 'google.fixture': (pin) => googleEvalService(pin as unknown as GoogleEvalFixture) },
  judge: {
    rubric: a2uiRubric,
    declaration: a2uiDeclaration,
    inputs: async (_session, content) => ({ surface: content }),
  },
};
