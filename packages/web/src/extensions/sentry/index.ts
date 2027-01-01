import { lazy } from 'react';
import { plain, textArg, type Extension } from '../../extension.ts';
import { useLoad } from '../../useLoad.ts';
import { getSentryOverview } from './api.ts';
import { SENTRY_ICON_PATH } from './formatters.tsx';

const SentryPage = lazy(() => import('./SentryPage.tsx').then((m) => ({ default: m.SentryPage })));

function useSentryStatus() {
  const { data } = useLoad(getSentryOverview, [], undefined);
  if (!data || !data.configured) return undefined;
  if (data.counts.unresolved > 0) {
    const suffix = data.counts.unresolvedHasMore ? '+' : '';
    return { text: `${data.counts.unresolved}${suffix} unresolved`, warn: true };
  }
  return undefined;
}

export const sentryExtension: Extension = {
  session: {
    label: 'Sentry',
    match: (r) => r.key.startsWith('sentry:'),
    icon: SENTRY_ICON_PATH,
    tint: 'bg-danger/10 text-danger',
    name: (r) => plain(r.title ?? r.key),
    words: () => ({ run: 'Triaging', done: 'Triaged', none: 'Sentry issue' }),
  },
  nav: {
    route: 'sentry',
    label: 'Sentry',
    icon: SENTRY_ICON_PATH,
    tint: 'bg-danger/10 text-danger',
    page: SentryPage,
    status: useSentryStatus,
  },
  steps: {
    sentry_list_projects: () => 'Listing Sentry projects',
    sentry_list_issues: (a) => (textArg(a, 'project') ? `Listing Sentry issues in "${textArg(a, 'project')}"` : 'Listing Sentry issues'),
    sentry_get_issue: (a) => (textArg(a, 'issue_id') ? `Inspecting Sentry issue #${textArg(a, 'issue_id')}` : 'Inspecting Sentry issue'),
    sentry_update_issue: (a) => {
      const id = textArg(a, 'issue_id');
      const status = textArg(a, 'status');
      return id && status ? `Marking Sentry issue #${id} as ${status}` : 'Updating Sentry issue';
    },
  },
};
