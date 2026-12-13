import { lazy } from 'react';
import { BLUE, plain, type Extension } from '../../extension.ts';
import { documentTree, stateCounts } from './api.ts';
import { transcriptCard } from './TranscriptCard.tsx';
import { useLoad } from '../../useLoad.ts';

const Remarkable = lazy(() => import('./Remarkable.tsx').then((m) => ({ default: m.Remarkable })));

// No line while loading, or when the service is not registered; the tile still opens the page, which says why.
function useStatus() {
  const { data: counts } = useLoad(async () => stateCounts(await documentTree()), [], undefined);
  if (!counts) return undefined;
  if (counts.changed) return { text: `${counts.changed} changed`, warn: true };
  if (counts.failed) return { text: `${counts.failed} failed`, warn: true };
  if (counts.ingesting) return { text: `${counts.ingesting} ingesting`, warn: false };
  if (counts.fresh) return { text: `${counts.fresh} new`, warn: false };
  return { text: 'Up to date', warn: false };
}

const ICON = 'M4 20h4L19 9l-4-4L4 16ZM13.5 6.5l4 4';

export const remarkable: Extension = {
  session: {
    label: 'reMarkable', match: (r) => r.key.startsWith('remarkable:'), icon: ICON, tint: BLUE,
    name: (r) => plain(r.title ?? r.key.slice('remarkable:'.length)),
    words: () => ({ run: 'Transcribing', done: 'Transcribed', none: 'Not transcribed yet' }),
  },
  artifact: (a) => (a.kind === 'remarkable.transcript' ? { name: 'Transcript' } : undefined),
  card: (a) => (a.kind === 'remarkable.transcript' && a.content !== undefined ? transcriptCard(a.content) : undefined),
  nav: { route: 'remarkable', label: 'reMarkable', icon: ICON, tint: 'bg-soft text-ink-2', page: Remarkable, status: useStatus },
};
