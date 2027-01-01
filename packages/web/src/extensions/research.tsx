import { BLUE, plain, sentence, type Extension } from '../extension.ts';

function fallbackTitle(key: string): string {
  const slug = key.replace(/^research:/, '').replace(/[-_]+/g, ' ').trim();
  return slug ? sentence(slug) : key;
}

export const research: Extension = {
  artifact: (a) => (a.kind === 'research.report' ? { name: 'Report' } : undefined),
  session: {
    label: 'research', match: (r) => r.agent === 'researcher' || r.key.startsWith('research:'), icon: 'M18 11a7 7 0 1 0-14 0a7 7 0 1 0 14 0M20 20l-3.5-3.5', tint: BLUE,
    name: (r) => plain(r.title?.trim() || fallbackTitle(r.key)),
    words: () => ({ run: 'Researching', done: 'Report ready', none: 'No report yet' }),
  },
};
