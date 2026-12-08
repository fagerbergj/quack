import type { Extension } from '../../extension.ts';
import { useLoad } from '../../useLoad.ts';
import { getGoogleStatus } from './api.ts';
import { Google } from './Google.tsx';

const ICON = 'M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Zm0 2 8 5 8-5';

const strArg = (args: Record<string, unknown>, key: string) => (typeof args[key] === 'string' ? args[key].trim() : '');

function useStatus() {
  const { data } = useLoad(getGoogleStatus, [], undefined);
  if (!data) return undefined;
  if (!data.configured) return { text: 'Needs setup', warn: true };
  if (data.accounts.some((a) => a.lastError)) return { text: 'Reconnect needed', warn: true };
  if (!data.accounts.length) return { text: 'Not connected', warn: false };
  return { text: `${data.accounts.length} ${data.accounts.length === 1 ? 'account' : 'accounts'}`, warn: false };
}

export const googleExtension: Extension = {
  nav: { route: 'google', label: 'Google', icon: ICON, tint: 'bg-soft text-ink-2', page: Google, status: useStatus },
  steps: {
    google_accounts: () => 'Listing Google accounts',
    gmail_search: (a) => (strArg(a, 'query') ? `Searching Gmail for "${strArg(a, 'query')}"` : 'Searching Gmail'),
    gmail_read: () => 'Reading email',
    gmail_list_labels: () => 'Listing Gmail labels',
    gmail_create_draft: (a) => (strArg(a, 'to') ? `Drafting email to ${strArg(a, 'to')}` : 'Creating email draft'),
    gmail_send: (a) => (strArg(a, 'to') ? `Sending email to ${strArg(a, 'to')}` : 'Sending email'),
    gmail_modify_labels: () => 'Updating email labels',
    gmail_trash: () => 'Moving email to Trash',
    calendar_list: () => 'Listing calendars',
    calendar_events: () => 'Checking calendar events',
    calendar_freebusy: () => 'Checking availability',
    calendar_create_event: (a) => (strArg(a, 'summary') ? `Creating event "${strArg(a, 'summary')}"` : 'Creating calendar event'),
    calendar_update_event: () => 'Updating calendar event',
    calendar_rsvp: (a) => (strArg(a, 'status') ? `Responding ${strArg(a, 'status')} to event` : 'Updating RSVP'),
    calendar_delete_event: () => 'Deleting calendar event',
  },
};
