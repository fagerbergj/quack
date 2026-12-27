import { unprocessable } from '@quack/sdk';
import type { AuthFetcher } from './gmail.ts';

const CAL_BASE = 'https://www.googleapis.com/calendar/v3';

export type RsvpResponse = 'accepted' | 'declined' | 'tentative';
export type SendUpdates = 'all' | 'externalOnly' | 'none';

export const RSVP_RESPONSES: readonly RsvpResponse[] = ['accepted', 'declined', 'tentative'];
export const SEND_UPDATES_MODES: readonly SendUpdates[] = ['all', 'externalOnly', 'none'];

export type CalendarInfo = {
  account: string;
  id: string;
  summary: string;
  primary: boolean;
  accessRole: string;
  timeZone?: string;
};

export type EventAttendee = {
  email: string;
  displayName?: string;
  responseStatus?: string;
  comment?: string;
  self?: boolean;
};

export type CalendarEvent = {
  account: string;
  calendarId: string;
  id: string;
  summary: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
  status?: string;
  htmlLink?: string;
  attendees: EventAttendee[];
};

type RawAttendee = EventAttendee & Record<string, unknown>;

type RawEvent = {
  id: string;
  summary?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  location?: string;
  description?: string;
  status?: string;
  htmlLink?: string;
  attendees?: RawAttendee[];
};

function toEvent(account: string, calendarId: string, raw: RawEvent): CalendarEvent {
  const allDay = Boolean(raw.start?.date && !raw.start?.dateTime);
  return {
    account,
    calendarId,
    id: raw.id,
    summary: raw.summary ?? '(no title)',
    start: raw.start?.dateTime ?? raw.start?.date ?? '',
    end: raw.end?.dateTime ?? raw.end?.date ?? '',
    allDay,
    ...(raw.location && { location: raw.location }),
    ...(raw.description && { description: raw.description }),
    ...(raw.status && { status: raw.status }),
    ...(raw.htmlLink && { htmlLink: raw.htmlLink }),
    attendees: raw.attendees ?? [],
  };
}

// Date-only values (YYYY-MM-DD) represent all-day events; full timestamps carry a time zone.
function eventTime(value: string, timeZone?: string): { date: string } | { dateTime: string; timeZone?: string } {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return { date: value.trim() };
  return { dateTime: value.trim(), ...(timeZone && { timeZone }) };
}

export type CalendarClient = ReturnType<typeof createCalendarClient>;

/** Google Calendar REST v3 client backed by an authenticated fetcher. */
export function createCalendarClient(call: AuthFetcher, defaultTimeZone?: string) {
  return {
    async listCalendars(account: string): Promise<CalendarInfo[]> {
      const res = await call<{ items?: Array<{ id: string; summary?: string; primary?: boolean; accessRole?: string; timeZone?: string }> }>(account, `${CAL_BASE}/users/me/calendarList`);
      return (res.items ?? []).map((c) => ({
        account,
        id: c.id,
        summary: c.summary ?? c.id,
        primary: Boolean(c.primary),
        accessRole: c.accessRole ?? 'reader',
        ...(c.timeZone && { timeZone: c.timeZone }),
      }));
    },
    async listEvents(account: string, opts: { calendarId?: string; timeMin?: string; timeMax?: string; query?: string; maxResults?: number }): Promise<CalendarEvent[]> {
      const calId = opts.calendarId || 'primary';
      const params = new URLSearchParams({
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: String(Math.min(100, Math.max(1, opts.maxResults ?? 25))),
      });
      if (opts.timeMin) params.set('timeMin', opts.timeMin);
      if (opts.timeMax) params.set('timeMax', opts.timeMax);
      if (opts.query?.trim()) params.set('q', opts.query.trim());
      const res = await call<{ items?: RawEvent[] }>(account, `${CAL_BASE}/calendars/${encodeURIComponent(calId)}/events?${params}`);
      return (res.items ?? []).map((e) => toEvent(account, calId, e));
    },
    async freeBusy(account: string, opts: { timeMin: string; timeMax: string; calendarIds?: string[]; timeZone?: string }) {
      const ids = opts.calendarIds?.length ? opts.calendarIds : ['primary'];
      const tz = opts.timeZone ?? defaultTimeZone;
      const res = await call<{ calendars?: Record<string, { busy?: Array<{ start: string; end: string }> }> }>(account, `${CAL_BASE}/freeBusy`, {
        method: 'POST',
        body: JSON.stringify({ timeMin: opts.timeMin, timeMax: opts.timeMax, ...(tz && { timeZone: tz }), items: ids.map((id) => ({ id })) }),
      });
      const busy = Object.entries(res.calendars ?? {}).flatMap(([calendarId, info]) =>
        (info.busy ?? []).map((b) => ({ account, calendarId, start: b.start, end: b.end })),
      );
      return { account, busy };
    },
    async createEvent(account: string, opts: {
      calendarId?: string; summary: string; start: string; end: string; timeZone?: string; location?: string; description?: string;
    }): Promise<CalendarEvent> {
      const calId = opts.calendarId || 'primary';
      const tz = opts.timeZone ?? defaultTimeZone;
      const body = {
        summary: opts.summary,
        start: eventTime(opts.start, tz),
        end: eventTime(opts.end, tz),
        ...(opts.location !== undefined && { location: opts.location }),
        ...(opts.description !== undefined && { description: opts.description }),
      };
      const res = await call<RawEvent>(account, `${CAL_BASE}/calendars/${encodeURIComponent(calId)}/events?sendUpdates=none`, { method: 'POST', body: JSON.stringify(body) });
      return toEvent(account, calId, res);
    },
    async updateEvent(account: string, opts: {
      calendarId?: string; eventId: string; summary?: string; start?: string; end?: string; timeZone?: string; location?: string; description?: string;
    }): Promise<CalendarEvent> {
      const calId = opts.calendarId || 'primary';
      const tz = opts.timeZone ?? defaultTimeZone;
      const patch = {
        ...(opts.summary !== undefined && { summary: opts.summary }),
        ...(opts.start !== undefined && { start: eventTime(opts.start, tz) }),
        ...(opts.end !== undefined && { end: eventTime(opts.end, tz) }),
        ...(opts.location !== undefined && { location: opts.location }),
        ...(opts.description !== undefined && { description: opts.description }),
      };
      const res = await call<RawEvent>(account, `${CAL_BASE}/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(opts.eventId)}?sendUpdates=none`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      return toEvent(account, calId, res);
    },
    async deleteEvent(account: string, opts: { calendarId?: string; eventId: string }) {
      const calId = opts.calendarId || 'primary';
      await call<unknown>(account, `${CAL_BASE}/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(opts.eventId)}?sendUpdates=none`, { method: 'DELETE' });
      return { account, calendarId: calId, eventId: opts.eventId, deleted: true };
    },
    async getEvent(account: string, opts: { calendarId?: string; eventId: string }): Promise<CalendarEvent> {
      const calId = opts.calendarId || 'primary';
      const raw = await call<RawEvent>(account, `${CAL_BASE}/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(opts.eventId)}`);
      return toEvent(account, calId, raw);
    },
    async respondEvent(account: string, opts: {
      calendarId?: string; eventId: string; responseStatus: RsvpResponse; comment?: string; sendUpdates?: SendUpdates;
    }): Promise<CalendarEvent> {
      const calId = opts.calendarId || 'primary';
      const sendUpdates = opts.sendUpdates ?? 'all';
      const eventUrl = `${CAL_BASE}/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(opts.eventId)}`;
      const existing = await call<RawEvent>(account, eventUrl);
      const attendees = existing.attendees ?? [];
      const selfIdx = attendees.findIndex((a) => a.self === true || a.email?.toLowerCase() === account.toLowerCase());
      if (selfIdx < 0) {
        throw unprocessable('You are not listed as an attendee on this event; only invited attendees can RSVP.');
      }
      const nextAttendees = attendees.map((a, i) => (
        i === selfIdx
          ? { ...a, responseStatus: opts.responseStatus, ...(opts.comment !== undefined && { comment: opts.comment }) }
          : a
      ));
      const patched = await call<RawEvent>(account, `${eventUrl}?sendUpdates=${encodeURIComponent(sendUpdates)}`, {
        method: 'PATCH',
        body: JSON.stringify({ attendees: nextAttendees }),
      });
      return toEvent(account, calId, patched);
    },
  };
}
