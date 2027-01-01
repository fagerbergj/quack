import { createElement, lazy, Suspense } from 'react';
import { lazyPick, plain, textArg, type Extension } from '../../extension.ts';
import { useLoad } from '../../useLoad.ts';
import { getComputerUseOverview, parsePlaytestReport } from './api.ts';

const ComputerUsePage = lazy(() => import('./ComputerUsePage.tsx').then((m) => ({ default: m.ComputerUsePage })));
const PlaytestReportCard = lazyPick(() => import('./PlaytestReportCard.tsx'), 'PlaytestReportCard');
const PlaytestStudio = lazyPick(() => import('./PlaytestStudio.tsx'), 'PlaytestStudio');

export const COMPUTER_USE_ICON_PATH = 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Zm5 16h8m-4-4v4';

function useComputerUseStatus() {
  const { data } = useLoad(getComputerUseOverview, [], undefined);
  if (!data || !data.configured) return undefined;
  if (!data.reachable) return { text: 'offline', warn: true };
  if (data.sessions.length > 0) {
    return { text: `${data.sessions.length} active`, warn: false };
  }
  return undefined;
}

export const computerUseExtension: Extension = {
  artifact: (a) => (a.kind === 'playtest.report' ? { name: 'Playtest Report' } : undefined),
  card: (a) => {
    if (a.kind !== 'playtest.report') return undefined;
    const report = parsePlaytestReport(a.content);
    return report && createElement(Suspense, { key: a.hash, fallback: null }, createElement(PlaytestReportCard, { a, report }));
  },
  session: {
    label: 'Playtest',
    match: (r) => r.key.startsWith('playtest:'),
    icon: COMPUTER_USE_ICON_PATH,
    tint: 'bg-accent/10 text-accent',
    name: (r) => plain(r.title ?? r.key),
    words: () => ({ run: 'Playtesting', done: 'Playtested', none: 'Game playtest' }),
  },
  studio: {
    match: (key) => key.startsWith('playtest:'),
    kinds: ['playtest.report'],
    label: 'Live View',
    owns: () => false,
    Pane: PlaytestStudio,
  },
  nav: {
    route: 'computer-use',
    label: 'Computer Use',
    icon: COMPUTER_USE_ICON_PATH,
    tint: 'bg-accent/10 text-accent',
    page: ComputerUsePage,
    status: useComputerUseStatus,
  },
  steps: {
    computer_open: (a) => {
      const id = textArg(a, 'id');
      const url = textArg(a, 'url');
      if (id && url) return `Opening "${id}" at ${url}`;
      return url ? `Opening browser at ${url}` : 'Opening browser session';
    },
    computer_action: (a) => {
      const id = textArg(a, 'id');
      const count = Array.isArray(a.actions) ? a.actions.length : (textArg(a, 'type') ? 1 : 0);
      if (id && count > 1) return `Running ${count} actions in "${id}"`;
      if (id && textArg(a, 'type')) return `Running ${textArg(a, 'type')} in "${id}"`;
      return id ? `Interacting with "${id}"` : 'Running browser action';
    },
    computer_screenshot: (a) => (textArg(a, 'id') ? `Capturing screenshot of "${textArg(a, 'id')}"` : 'Capturing browser screenshot'),
    computer_dom_hint: (a) => (textArg(a, 'id') ? `Inspecting controls in "${textArg(a, 'id')}"` : 'Inspecting page controls'),
    computer_logs: (a) => (textArg(a, 'id') ? `Reading logs from "${textArg(a, 'id')}"` : 'Reading browser logs'),
    computer_list: () => 'Listing active browser sessions',
    computer_close: (a) => {
      if (a.all === true) return 'Closing all browser sessions';
      return textArg(a, 'id') ? `Closing browser session "${textArg(a, 'id')}"` : 'Closing browser session';
    },
  },
};
