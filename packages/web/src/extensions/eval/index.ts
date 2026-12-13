import { lazy } from 'react';
import { BLUE, plain, type Extension } from '../../extension.ts';

const Evals = lazy(() => import('./Evals.tsx').then((m) => ({ default: m.Evals })));

const ICON = 'M9 3h6M10 3v5.5L5.2 17a2 2 0 0 0 1.7 3h10.2a2 2 0 0 0 1.7-3L14 8.5V3M8 14h8';

export const evalExt: Extension = {
  nav: { route: 'evals', label: 'Evals', icon: ICON, tint: 'bg-soft text-ink-2', page: Evals },
  session: {
    label: 'eval',
    match: (r) => r.key.startsWith('eval:'),
    icon: ICON,
    tint: BLUE,
    name: (r) => plain(r.title ?? r.key),
    words: () => ({ run: 'Running eval trial', done: 'Eval trial finished', none: 'Queued' }),
  },
};
