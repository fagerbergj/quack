import type { Extension } from '../../extension.ts';
import { Memory } from './Memory.tsx';

const ICON = 'M4 7h16M5 7v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7M3 4h18v3H3zM10 12h4';

const textArg = (args: Record<string, unknown>, key: string): string =>
  typeof args[key] === 'string' ? args[key].trim() : '';

export const memoryExtension: Extension = {
  nav: { route: 'memory', label: 'Memory', icon: ICON, tint: 'bg-soft text-ink-2', page: Memory },
  steps: {
    list_sessions: () => 'Listing archived sessions',
    search_sessions: (args) => {
      const q = textArg(args, 'query');
      return q ? `Searching past sessions for "${q}"` : 'Searching past sessions';
    },
    search_artifacts: (args) => {
      const q = textArg(args, 'query');
      return q ? `Searching past artifacts for "${q}"` : 'Searching past artifacts';
    },
    read_archive: (args) => {
      const key = textArg(args, 'session_key');
      return key ? `Reading archived chunks from ${key}` : 'Reading archived chunks';
    },
  },
};
