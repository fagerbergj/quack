import type { ReactNode } from 'react';

export type MeterTone = 'accent' | 'info' | 'success' | 'warning' | 'danger';

const FILL: Record<MeterTone, string> = {
  accent: 'bg-accent',
  info: 'bg-info',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
};

/** Accessible progress or budget bar rendered with Mallard semantic fill tones. */
export function Meter({ value, max = 100, label, tone = 'accent', detail, className = '' }: {
  value: number; max?: number; label: string; tone?: MeterTone; detail?: ReactNode; className?: string;
}) {
  const safeMax = max > 0 ? max : 100;
  const clamped = Math.max(0, Math.min(safeMax, value));
  const pct = (clamped / safeMax) * 100;
  return (
    <div className={`flex flex-col gap-1 ${className}`.trim()}>
      {detail && (
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="font-medium text-ink-2">{label}</span>
          <span className="tabular-nums text-muted">{detail}</span>
        </div>
      )}
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        className="h-2 w-full overflow-hidden rounded-full bg-soft"
      >
        <div className={`h-full rounded-full transition-[width] ${FILL[tone]}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
