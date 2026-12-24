import { lazy } from 'react';
import type { Extension } from '../../extension.ts';

const Automations = lazy(() => import('./Automations.tsx').then((m) => ({ default: m.Automations })));

export const automations: Extension = {
  nav: { route: 'automations', label: 'Automations', icon: 'M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18', tint: 'bg-soft text-ink-2', page: Automations },
};
