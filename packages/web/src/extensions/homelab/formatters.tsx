import { useState } from 'react';
import type { BadgeTone } from '../../ui/index.ts';

const OK_STATES = new Set(['ok', 'running', 'healthy', 'complete', 'completed', 'up']);
const WARN_STATES = new Set(['starting', 'restarting', 'paused', 'deploying', 'pending', 'in_progress', 'degraded', 'unknown', 'removing']);
const BAD_STATES = new Set(['unhealthy', 'not_ok', 'down', 'exited', 'dead', 'error', 'failed', 'stopped']);

export function stateTone(state: string, health?: string): BadgeTone {
  const h = health?.trim().toLowerCase();
  if (h && BAD_STATES.has(h)) return 'danger';
  if (h && WARN_STATES.has(h)) return 'warning';
  const s = state.trim().toLowerCase();
  if (OK_STATES.has(s)) return 'success';
  if (BAD_STATES.has(s)) return 'danger';
  if (WARN_STATES.has(s)) return 'warning';
  return 'neutral';
}

export const formatPercent = (v?: number): string =>
  v === undefined || !Number.isFinite(v) ? '—' : `${Math.round(v)}%`;

export const formatGbPair = (used?: number, total?: number): string =>
  used === undefined || total === undefined || !Number.isFinite(used) || !Number.isFinite(total)
    ? '—'
    : `${used.toFixed(1)} / ${total.toFixed(1)} GB`;

/** Tracks a pending confirmation target and busy flag around an async mutation. */
export function useConfirmAction<T>(run: (item: T) => Promise<void>) {
  const [pending, setPending] = useState<T | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const executePending = async () => {
    if (!pending) return;
    setConfirmBusy(true);
    try {
      await run(pending);
      setPending(null);
    } finally {
      setConfirmBusy(false);
    }
  };
  return { pending, setPending, confirmBusy, executePending };
}

export function RefreshIcon({ spinning = false }: { spinning?: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={spinning ? 'animate-spin' : undefined}
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}
