import type { BackfillStatus, MemoryStats } from './api.ts';

const KIND_WORDS: Record<string, string> = {
  'research.report': 'report',
  'remarkable.transcript': 'note',
  'sleeper.cards': 'card',
  'github.review': 'review',
  'contract.spec': 'spec',
  'mockup.html': 'mockup',
};

export const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val >= 100 ? Math.round(val) : Number(val.toFixed(1))} ${units[i]}`;
}

function kindWord(kind: string): string {
  const mapped = KIND_WORDS[kind];
  if (mapped) return mapped;
  const tail = kind.split('.').pop()?.replace(/s$/, '') || 'artifact';
  return tail;
}

export function kindLabel(kind: string | null): string {
  if (!kind) return 'Session';
  const word = kindWord(kind);
  return `${word[0]!.toUpperCase()}${word.slice(1)}`;
}

export function statsLeadParts(stats: MemoryStats): string[] {
  if (stats.totalChunks === 0) {
    return stats.excludedSessions > 0
      ? ['No indexed chunks', `${stats.excludedSessions.toLocaleString('en-US')} excluded`]
      : ['No indexed chunks yet'];
  }
  const parts: string[] = [plural(stats.totalChunks, 'chunk')];
  if (stats.totalSessions > 0) parts.push(plural(stats.totalSessions, 'session'));
  if (stats.excludedSessions > 0) parts.push(`${stats.excludedSessions.toLocaleString('en-US')} excluded`);
  if (stats.dbBytes > 0) parts.push(formatBytes(stats.dbBytes));
  return parts;
}

export function backfillSummary(status: BackfillStatus): string {
  const base = `Backfilling archive: scanned ${status.scanned}, indexed ${status.indexed}, skipped ${status.skipped}`;
  return status.errors > 0 ? `${base}, errors ${status.errors}…` : `${base}…`;
}

export function isNotMountedError(message: string): boolean {
  return message === 'no such app' || message === 'HTTP 404';
}

export function safeExternalUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function formatUrlLabel(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === '/' ? '' : u.pathname;
    const text = `${u.hostname}${path}`;
    return text.length > 48 ? `${text.slice(0, 45)}…` : text;
  } catch {
    return raw;
  }
}
