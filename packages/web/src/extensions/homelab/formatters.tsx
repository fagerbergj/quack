import { useState, type ReactNode } from 'react';
import { ActionMenu, IconTile, type BadgeTone, type MeterTone } from '../../ui/index.ts';

const OK_STATES = new Set(['ok', 'online', 'running', 'healthy', 'complete', 'completed', 'up']);
export const WARN_STATES = new Set(['starting', 'restarting', 'paused', 'deploying', 'pending', 'in_progress', 'degraded', 'unknown', 'removing']);
const BAD_STATES = new Set(['unhealthy', 'not_ok', 'notok', 'offline', 'down', 'exited', 'dead', 'error', 'failed', 'stopped']);
const HEX_ID_RE = /^[0-9a-f]{20,}$/i;

export function stateTone(state: string, health?: string): BadgeTone {
  const h = health?.trim().toLowerCase();
  if (h && BAD_STATES.has(h)) return 'danger';
  if (h && WARN_STATES.has(h)) return 'warning';
  const s = state.trim().toLowerCase();
  if (OK_STATES.has(s)) return 'success';
  if (s === 'exited' || s === 'stopped') return 'neutral';
  if (BAD_STATES.has(s)) return 'danger';
  if (WARN_STATES.has(s)) return 'warning';
  return 'neutral';
}

export function meterTone(pct: number): MeterTone {
  if (pct >= 90) return 'danger';
  if (pct >= 75) return 'warning';
  return 'accent';
}

export const formatPercent = (v?: number): string =>
  v === undefined || !Number.isFinite(v) ? '—' : `${Math.round(v)}%`;

export const formatGbPair = (used?: number, total?: number): string => {
  if (used === undefined || total === undefined || !Number.isFinite(used) || !Number.isFinite(total)) return '—';
  const fmt = (n: number) => (n >= 100 ? Math.round(n).toString() : n.toFixed(1));
  return `${fmt(used)} / ${fmt(total)} GB`;
};

export const shortMem = (memUsage?: string): string | undefined => {
  if (!memUsage) return undefined;
  const used = memUsage.split('/')[0]?.trim();
  return used || undefined;
};

export const humanizeOp = (op: string): string =>
  op.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim();

export const isReadableUser = (name?: string): boolean => {
  const trimmed = name?.trim();
  return Boolean(trimmed && !HEX_ID_RE.test(trimmed));
};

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

export function HomelabListRow({ tone, icon, title, subtitle, monoSubtitle = false, tooltip, trailing, menuLabel, onOpen, menu }: {
  tone: BadgeTone;
  icon: ReactNode;
  title: string;
  subtitle: string;
  monoSubtitle?: boolean;
  tooltip: string;
  trailing: ReactNode;
  menuLabel: string;
  onOpen: () => void;
  menu: ReactNode;
}) {
  return (
    <li className="flex items-center gap-1 pr-2 transition-colors hover:bg-soft/70 sm:pr-3">
      <button
        type="button"
        onClick={onOpen}
        title={tooltip}
        className="focus-ring flex min-h-15 min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent py-2.5 pr-2 pl-3 text-left text-ink sm:pl-4"
      >
        <IconTile tone={tone}>{icon}</IconTile>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[15px] font-semibold text-ink">{title}</span>
          <span className={`truncate text-muted ${monoSubtitle ? 'font-mono text-[12px]' : 'text-[13px]'}`}>{subtitle}</span>
        </span>
        <span className="flex flex-none items-center gap-2.5 text-xs tabular-nums">{trailing}</span>
      </button>
      <ActionMenu label={menuLabel}>{menu}</ActionMenu>
    </li>
  );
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

export function LayersIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="12 3 2 8 12 13 22 8 12 3" />
      <polyline points="2 13 12 18 22 13" />
      <polyline points="2 18 12 23 22 18" />
    </svg>
  );
}

export function BoxIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </svg>
  );
}
