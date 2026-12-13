import { EXTENSIONS } from './extensions/index.ts';
import type { View } from './view.ts';

type Args = Record<string, unknown>;
const file = (a: Args) => {
  const p = a.path ?? a.file_path;
  return typeof p === 'string' ? p.split('/').pop() || undefined : undefined;
};

const kind = (a: Args) => (typeof a.type === 'string' && a.type.trim() ? a.type.trim() : undefined);
const name = (a: Args) => (typeof a.name === 'string' && a.name.trim() ? a.name.trim() : undefined);

// Core only knows the generic tools; an extension names the ones it owns.
const CORE: Record<string, (a: Args) => string> = {
  read: (a) => (file(a) ? `Reading ${file(a)}` : 'Reading a file'),
  bash: () => 'Running a command',
  deliver_artifact: (a) => (kind(a) ? `Delivering ${kind(a)}` : 'Delivering artifact'),
  artifact_schema: (a) => (kind(a) ? `Checking ${kind(a)} schema` : 'Listing artifact schemas'),
  load_skill: (a) => (name(a) ? `Loading ${name(a)} skill` : 'Loading a skill'),
  tool_search: () => 'Searching tools',
};

/** What a running session is doing, in plain words, from its in-flight tool call or generation. */
export function stepLabel(view: Pick<View, 'tool' | 'partial'>): string {
  const t = view.tool;
  if (t) {
    const args = (typeof t.args === 'object' && t.args ? t.args : {}) as Args;
    const own = EXTENSIONS.map((e) => e.steps?.[t.name]).find(Boolean) ?? CORE[t.name];
    return own?.(args) ?? 'Working';
  }
  const last = view.partial?.content.at(-1);
  return last?.type === 'thinking' ? 'Thinking' : last?.type === 'text' ? 'Writing' : 'Working';
}
