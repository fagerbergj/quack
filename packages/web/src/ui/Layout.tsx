import type { HTMLAttributes, ReactNode } from 'react';

const BACK_CLASS = 'focus-ring inline-flex min-h-11 cursor-pointer items-center self-start border-0 bg-transparent p-0 text-[14px] font-medium text-link no-underline hover:underline';
const HEAD_CLASS = 'm-0 font-sans text-xs font-semibold tracking-wider text-muted uppercase';
const CARD_PAD = { none: '', sm: 'p-3', md: 'p-4' } as const;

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

/** Elevated surface container matching Mallard's card border, radius, and shadow tokens. */
export function Card({ as = 'div', padding = 'md', className = '', children, ...rest }: {
  as?: 'div' | 'section' | 'article' | 'figure'; padding?: keyof typeof CARD_PAD; children: ReactNode;
} & HTMLAttributes<HTMLElement>) {
  const Tag = as;
  return (
    <Tag {...rest} className={`rounded-xl border border-line bg-surface shadow-card ${CARD_PAD[padding]} ${className}`.trim()}>
      {children}
    </Tag>
  );
}

/** List container on a card surface; rounds edge rows without clipping overflow popups. */
export function ListCard({ divided = true, className = '', children, ...rest }: {
  divided?: boolean; children: ReactNode;
} & HTMLAttributes<HTMLUListElement>) {
  const divCls = divided ? 'divide-y divide-line' : '';
  return (
    <ul
      {...rest}
      className={`m-0 flex list-none flex-col rounded-xl border border-line bg-surface p-0 shadow-card [&>li:first-child]:rounded-t-xl [&>li:last-child]:rounded-b-xl [&>li:first-child>button]:rounded-t-xl [&>li:last-child>button]:rounded-b-xl ${divCls} ${className}`.trim()}
    >
      {children}
    </ul>
  );
}
