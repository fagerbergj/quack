import { isAppMissing } from '../../format.ts';
import type { BackfillStatus, MemoryStats } from './api.ts';

const KIND_WORDS: Record<string, string> = {
  'research.report': 'report', 'remarkable.transcript': 'note', 'sleeper.cards': 'card',
  'github.review': 'review', 'contract.spec': 'spec', 'mockup.html': 'mockup',
};

export const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) { val /= 1024; i += 1; }
  return `${val >= 100 ? Math.round(val) : Number(val.toFixed(1))} ${units[i]}`;
}

export function kindLabel(kind: string | null): string {
  if (!kind) return 'Session';
  const word = KIND_WORDS[kind] ?? (kind.split('.').pop()?.replace(/s$/, '') || 'artifact');
  return `${word[0]!.toUpperCase()}${word.slice(1)}`;
}

export function statsLeadParts(stats: MemoryStats): string[] {
  if (stats.totalChunks === 0) {
    return stats.excludedSessions > 0
      ? ['No indexed chunks', `${stats.excludedSessions.toLocaleString('en-US')} excluded`]
      : ['No indexed chunks yet'];
  }
  return [
    plural(stats.totalChunks, 'chunk'),
    stats.totalSessions > 0 && plural(stats.totalSessions, 'session'),
    stats.excludedSessions > 0 && `${stats.excludedSessions.toLocaleString('en-US')} excluded`,
    stats.dbBytes > 0 && formatBytes(stats.dbBytes),
  ].filter(Boolean) as string[];
}

export const backfillSummary = (s: BackfillStatus) =>
  `Backfilling archive: scanned ${s.scanned}, indexed ${s.indexed}, skipped ${s.skipped}${s.errors > 0 ? `, errors ${s.errors}` : ''}…`;

export const isNotMountedError = (message: string) => isAppMissing(message) || message === 'HTTP 404';

export function safeExternalUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch { return undefined; }
}

export function formatUrlLabel(raw: string): string {
  try {
    const u = new URL(raw);
    const text = `${u.hostname}${u.pathname === '/' ? '' : u.pathname}`;
    return text.length > 48 ? `${text.slice(0, 45)}…` : text;
  } catch { return raw; }
}
