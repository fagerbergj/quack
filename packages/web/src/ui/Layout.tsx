import { useState, type HTMLAttributes, type ReactNode } from 'react';
import type { BadgeTone } from './Badge.tsx';

const BACK_CLASS = 'focus-ring inline-flex min-h-11 cursor-pointer items-center self-start border-0 bg-transparent p-0 text-[14px] font-medium text-link no-underline hover:underline';
const HEAD_CLASS = 'm-0 font-sans text-xs font-semibold tracking-wider text-muted uppercase';
const CARD_PAD = { none: '', sm: 'p-3', md: 'p-4' } as const;

const TILE_TONES: Record<BadgeTone, string> = {
  neutral: 'bg-soft text-muted',
  accent: 'bg-soft text-accent-ink',
  info: 'bg-info-bg text-info',
  success: 'bg-success-bg text-success',
  warning: 'bg-warning-bg text-warning',
  danger: 'bg-danger-bg text-danger',
  merged: 'bg-merged-bg text-merged',
};

const DOT_TONES: Record<BadgeTone, string> = {
  neutral: 'bg-muted',
  accent: 'bg-accent',
  info: 'bg-info',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  merged: 'bg-merged',
};

type BackLinkProps = { label: string; onClick?: () => void; href?: string; className?: string };

/** Navigates up one view level; renders a link when `href` is set, otherwise a button. */
export function BackLink({ label, onClick, href, className = '' }: BackLinkProps) {
  const cls = `${BACK_CLASS} ${className}`.trim();
  if (href) return <a href={href} className={cls}>‹ {label}</a>;
  return <button type="button" onClick={onClick} className={cls}>‹ {label}</button>;
}

/** Standard page header with optional back link, desktop-only title toggle, lead copy, and right actions. */
export function PageHeader({ title, lead, back, actions, desktopOnlyTitle = false, className = '' }: {
  title: string; lead?: ReactNode; back?: BackLinkProps; actions?: ReactNode; desktopOnlyTitle?: boolean; className?: string;
}) {
  const titleCls = `m-0 text-[20px] font-bold tracking-[-0.02em] text-ink [overflow-wrap:anywhere] ${desktopOnlyTitle ? 'hidden lg:block' : ''}`.trim();
  return (
    <div className={`flex flex-col gap-2 ${className}`.trim()}>
      {back && <BackLink {...back} />}
      <header className="flex items-start justify-between gap-3 px-1">
        <div className="min-w-0">
          <h1 className={titleCls}>{title}</h1>
          {lead && <p className="m-0 text-[13px] text-ink-2 lg:mt-0.5">{lead}</p>}
        </div>
        {actions && <div className="flex flex-none items-center gap-1.5">{actions}</div>}
      </header>
    </div>
  );
}

/** Groups related content under a muted uppercase section heading with an optional trailing action. */
export function Section({ title, label, action, className = '', children }: {
  title: ReactNode; label?: string; action?: ReactNode; className?: string; children: ReactNode;
}) {
  const ariaLabel = label ?? (typeof title === 'string' ? title : undefined);
  return (
    <section aria-label={ariaLabel} className={className || undefined}>
      {action ? (
        <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
          <h2 className={`${HEAD_CLASS} flex items-baseline gap-2`}>{title}</h2>
          {action}
        </div>
      ) : (
        <h2 className={`${HEAD_CLASS} mb-1.5 flex items-baseline gap-2 px-1`}>{title}</h2>
      )}
      {children}
    </section>
  );
}

/** Elevated surface container matching Mallard Native's soft 22px card radius, border, and shadow tokens. */
export function Card({ as = 'div', padding = 'md', className = '', children, ...rest }: {
  as?: 'div' | 'section' | 'article' | 'figure'; padding?: keyof typeof CARD_PAD; children: ReactNode;
} & HTMLAttributes<HTMLElement>) {
  const Tag = as;
  return (
    <Tag {...rest} className={`rounded-[22px] border border-line bg-surface shadow-card ${CARD_PAD[padding]} ${className}`.trim()}>
      {children}
    </Tag>
  );
}

/** List container on a card surface; rounds edge rows without clipping ActionMenu popups. */
export function ListCard({ divided = true, className = '', children, ...rest }: {
  divided?: boolean; children: ReactNode;
} & HTMLAttributes<HTMLUListElement>) {
  const divCls = divided ? 'divide-y divide-line' : '';
  return (
    <ul
      {...rest}
      className={`m-0 flex list-none flex-col rounded-[22px] border border-line bg-surface p-0 shadow-card [&>li:first-child]:rounded-t-[22px] [&>li:last-child]:rounded-b-[22px] [&>li:first-child>a:only-child]:rounded-t-[22px] [&>li:last-child>a:only-child]:rounded-b-[22px] [&>li:first-child>button:only-child]:rounded-t-[22px] [&>li:last-child>button:only-child]:rounded-b-[22px] ${divCls} ${className}`.trim()}
    >
      {children}
    </ul>
  );
}

/** Soft semantic icon or short-label tile for scannable list rows (Artifacts / Sessions style). */
export function IconTile({ tone = 'neutral', className = '', children, ...rest }: {
  tone?: BadgeTone; children: ReactNode;
} & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      {...rest}
      className={`grid h-8 w-8 flex-none place-items-center rounded-[10px] ${TILE_TONES[tone]} ${className}`.trim()}
    >
      {children}
    </span>
  );
}

/** Calm 1-line status strip with semantic indicator dot and optional right-aligned text action. */
export function StatusStrip({ tone = 'warning', message, actionLabel, actionDisabled = false, onAction, className = '' }: {
  tone?: BadgeTone;
  message: ReactNode;
  actionLabel?: string;
  actionDisabled?: boolean;
  onAction?: () => void;
  className?: string;
}) {
  return (
    <div role="status" className={`flex items-center justify-between gap-2 rounded-2xl border border-line bg-soft px-3.5 py-2 text-xs ${className}`.trim()}>
      <span className="flex min-w-0 items-center gap-2 text-ink-2">
        <span aria-hidden="true" className={`h-1.5 w-1.5 flex-none rounded-full ${DOT_TONES[tone]}`} />
        <span className="truncate">{message}</span>
      </span>
      {actionLabel && onAction && (
        <button
          type="button"
          disabled={actionDisabled}
          onClick={onAction}
          className="focus-ring flex-none cursor-pointer border-0 bg-transparent px-1 py-2 text-xs font-semibold text-link hover:underline disabled:opacity-50 sm:p-0"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}

/** Quiet collapsible info card (Sleeper style) that keeps secondary detail tucked behind one clean header row. */
export function DisclosureCard({ title, subtitle, meta, defaultOpen = false, keepMounted = false, className = '', children }: {
  title: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
  defaultOpen?: boolean;
  keepMounted?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={`rounded-[22px] border border-line bg-surface shadow-card ${className}`.trim()}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="focus-ring flex w-full cursor-pointer items-center justify-between gap-3 rounded-[22px] border-0 bg-transparent px-4 py-3 text-left transition hover:bg-soft/60"
      >
        <span className="min-w-0">
          <span className="block text-[14.5px] font-semibold text-ink">{title}</span>
          {subtitle && <span className="mt-0.5 block text-xs text-muted">{subtitle}</span>}
        </span>
        <span className="flex flex-none items-center gap-2 text-xs tabular-nums">
          {meta}
          <span aria-hidden="true" className={`text-[18px] leading-none text-muted transition-transform ${open ? 'rotate-90' : ''}`}>›</span>
        </span>
      </button>
      {(open || keepMounted) && (
        <div hidden={!open} className="border-t border-line px-4 pt-3 pb-4">
          {children}
        </div>
      )}
    </section>
  );
}
