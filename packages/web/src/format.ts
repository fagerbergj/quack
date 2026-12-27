import { useEffect, useRef, useState } from 'react';

/** Extracts a readable error message from an unknown rejection value. */
export const errMsg = (err: unknown, fallback = 'Request failed'): string =>
  err instanceof Error && err.message ? err.message : typeof err === 'string' && err ? err : fallback;

/** True when a distributor route failed because the optional extension app is not mounted. */
export const isAppMissing = (err: unknown): boolean => errMsg(err, '').toLowerCase().includes('no such app');

/** Formats a byte count using decimal units (B, KB, MB, GB). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

/** Formats a count with singular/plural noun (`plural(2, 'run')` => `"2 runs"`). */
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Formats a timestamp as a concise relative age (`just now`, `5m ago`, `3h ago`, `2d ago`). */
export function relativeTime(ts: string | number | Date | null | undefined, nowMs = Date.now()): string {
  if (ts === null || ts === undefined || ts === '') return 'never';
  const ms = ts instanceof Date ? ts.getTime() : typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms)) return '—';
  const diffSec = Math.trunc((nowMs - ms) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 60) return 'just now';
  const unit = abs < 3600 ? `${Math.floor(abs / 60)}m` : abs < 86_400 ? `${Math.floor(abs / 3600)}h` : `${Math.floor(abs / 86_400)}d`;
  return diffSec < 0 ? `in ${unit}` : `${unit} ago`;
}

/** Formats a millisecond duration (`420ms`, `2.4s`, `12s`, `3m 15s`). */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const roundedMs = Math.round(ms);
  if (roundedMs < 1000) return `${roundedMs}ms`;
  const sec = ms / 1000;
  if (sec < 9.95) return `${sec.toFixed(1)}s`;
  const totalSec = Math.round(sec);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return rem ? `${mins}m ${rem}s` : `${mins}m`;
}

/** Runs `fn` on a fixed interval while `active` is true, keeping the latest callback without resetting the timer. */
export function usePoll(active: boolean, fn: () => void | Promise<void>, ms: number): void {
  const ref = useRef(fn);
  useEffect(() => { ref.current = fn; }, [fn]);
  useEffect(() => {
    if (!active || ms <= 0) return;
    const id = setInterval(() => { void ref.current(); }, ms);
    return () => clearInterval(id);
  }, [active, ms]);
}

/** Returns a ticking epoch-ms timestamp refreshed every `ms` milliseconds. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  usePoll(ms > 0, () => setNow(Date.now()), ms);
  return now;
}
