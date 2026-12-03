import type { HTMLAttributes, ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger' | 'merged';

const TONES: Record<BadgeTone, string> = {
  neutral: 'bg-soft text-ink-2',
  accent: 'bg-soft text-accent-ink',
  info: 'bg-info-bg text-info',
  success: 'bg-success-bg text-success',
  warning: 'bg-warning-bg text-warning',
  danger: 'bg-danger-bg text-danger',
  merged: 'bg-merged-bg text-merged',
};

const SHAPES = {
  pill: 'inline-flex flex-none items-center rounded-full px-2 py-px text-xs font-medium',
  tag: 'inline-flex flex-none items-center rounded-md px-2 py-0.5 text-[11px] font-semibold uppercase',
} as const;

/** Status or metadata badge mapped 1:1 to Mallard semantic surface/ink tokens. */
export function Badge({ tone = 'neutral', shape = 'pill', className = '', children, ...rest }: {
  tone?: BadgeTone; shape?: keyof typeof SHAPES; children: ReactNode;
} & HTMLAttributes<HTMLSpanElement>) {
  return <span {...rest} className={`${SHAPES[shape]} ${TONES[tone]} ${className}`.trim()}>{children}</span>;
}
