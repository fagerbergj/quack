import { createElement, lazy, Suspense } from 'react';
import { lazyPick, type Extension } from '../../extension.ts';
import { useLoad } from '../../useLoad.ts';
import { getNewsSummary, parseNewsReportArtifact } from './api.ts';

const NewsPage = lazy(() => import('./NewsPage.tsx').then((m) => ({ default: m.NewsPage })));
const NewsCard = lazyPick(() => import('./NewsCard.tsx'), 'NewsCard');

const ICON = 'M4 5h16M4 12h16M4 19h10';

function useNewsStatus() {
  const { data } = useLoad(getNewsSummary, [], undefined);
  if (!data) return undefined;
  if (data.sourceErrorCount > 0) return { text: `${data.sourceErrorCount} source issue${data.sourceErrorCount === 1 ? '' : 's'}`, warn: true };
  if (data.unreadCount > 0) return { text: `${data.unreadCount} unread`, warn: false };
  return undefined;
}

export const newsExtension: Extension = {
  artifact: (a) => (a.kind === 'news.report' ? { name: 'News Report' } : undefined),
  card: (a) => {
    if (a.kind !== 'news.report') return undefined;
    const report = parseNewsReportArtifact(a.content);
    return report && createElement(Suspense, { key: a.hash, fallback: null }, createElement(NewsCard, { a, report }));
  },
  nav: {
    route: 'news',
    label: 'News',
    icon: ICON,
    tint: 'bg-soft text-ink-2',
    page: NewsPage,
    status: useNewsStatus,
  },
  steps: {
    news_list_sources: () => 'Listing News Report sources',
    news_add_source: () => 'Adding a News Report source',
    news_run: () => 'Starting a News Report curation run',
    news_latest_report: () => 'Reading the latest News Report',
    news_update_interests: () => 'Updating News Report interests',
  },
};
