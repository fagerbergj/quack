import { createClient } from '../../api.ts';

const api = createClient('apps/remarkable');

export type State = 'new' | 'changed' | 'ingesting' | 'failed' | 'current';
export type Entry = { id: string; name: string; folder: boolean; modified: string; state?: State; error?: string; children?: Entry[] };

// The page never holds the reMarkable service token: the distributor adds it (apps/remarkable/*).
export const documentTree = () => api.get<{ tree: Entry[] }>('').then((d) => d.tree);
export const ingest = (ids: string[]) => api.post<{ batch: string }>('/ingest', { ids });
export const notebooks = (es: Entry[]): Entry[] => es.flatMap((e) => (e.folder ? notebooks(e.children ?? []) : [e]));

export function stateCounts(es: Entry[]) {
  const all = notebooks(es);
  return {
    changed: all.filter((n) => n.state === 'changed').length,
    failed: all.filter((n) => n.state === 'failed').length,
    ingesting: all.filter((n) => n.state === 'ingesting').length,
    fresh: all.filter((n) => n.state === 'new').length,
  };
}
