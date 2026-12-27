import { createElement, lazy, Suspense } from 'react';
import { textArg, type Extension } from '../../extension.ts';
import { useLoad } from '../../useLoad.ts';
import { parseA2uiArtifact } from './a2ui.ts';
import { getGoogleStatus } from './api.ts';

const A2uiSurfaceCard = lazy(() => import('./A2uiSurfaceCard.tsx').then((m) => ({ default: m.A2uiSurfaceCard })));
const Google = lazy(() => import('./Google.tsx').then((m) => ({ default: m.Google })));

const ICON = 'M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Zm0 2 8 5 8-5';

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
  artifact: (a) => {
    const doc = parseA2uiArtifact(a);
    return doc ? { name: doc.title } : undefined;
  },
  card: (a) => {
    const doc = parseA2uiArtifact(a);
    return doc ? createElement(Suspense, { key: a.hash, fallback: null }, createElement(A2uiSurfaceCard, { artifact: a })) : undefined;
  },
  steps: {
    google_accounts: () => 'Listing Google accounts',
    gmail_search: (a) => (textArg(a, 'query') ? `Searching Gmail for "${textArg(a, 'query')}"` : 'Searching Gmail'),
    gmail_read: () => 'Reading email',
    gmail_list_labels: () => 'Listing Gmail labels',
    gmail_list_filters: () => 'Listing Gmail filters',
    gmail_create_label: (a) => (textArg(a, 'name') ? `Creating label "${textArg(a, 'name')}"` : 'Creating Gmail label'),
    gmail_create_draft: (a) => (textArg(a, 'to') ? `Drafting email to ${textArg(a, 'to')}` : 'Creating email draft'),
    gmail_create_filter: () => 'Creating Gmail filter',
    gmail_delete_filter: () => 'Deleting Gmail filter',
    gmail_modify_labels: () => 'Updating email labels',
    gmail_trash: () => 'Moving email to Trash',
    gmail_unsubscribe: () => 'Unsubscribing from mailing list',
    calendar_list: () => 'Listing calendars',
    calendar_events: () => 'Checking calendar events',
    calendar_freebusy: () => 'Checking availability',
    calendar_create_event: (a) => (textArg(a, 'summary') ? `Creating event "${textArg(a, 'summary')}"` : 'Creating calendar event'),
    calendar_update_event: () => 'Updating calendar event',
    calendar_respond_event: (a) => (
      textArg(a, 'responseStatus') === 'declined' ? 'Declining calendar invite'
        : textArg(a, 'responseStatus') === 'accepted' ? 'Accepting calendar invite'
          : 'Responding to calendar invite'
    ),
    calendar_delete_event: () => 'Deleting calendar event',
    render_ui: (a) => (textArg(a, 'title') ? `Rendering "${textArg(a, 'title')}"` : 'Rendering dashboard'),
  },
};
