import type { ButtonHTMLAttributes, Ref } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

const BASE = 'focus-ring inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[10px] font-medium transition disabled:cursor-default disabled:opacity-50';

const VARIANTS: Record<ButtonVariant, string> = {
  primary: 'border-0 bg-ink font-semibold text-on-ink hover:bg-ink-2 disabled:bg-line-strong disabled:text-muted disabled:opacity-100',
  secondary: 'border border-line bg-surface text-ink-2 hover:bg-soft hover:text-ink',
  ghost: 'border-0 bg-transparent text-ink-2 hover:bg-soft hover:text-ink',
  danger: 'border border-danger-line bg-surface text-danger hover:bg-danger-bg',
};

const SIZES: Record<ButtonSize, string> = {
  md: 'min-h-11 px-3.5 text-[13.5px] sm:min-h-[34px] sm:text-[13px]',
  sm: 'min-h-11 px-2.5 text-xs sm:min-h-[30px]',
};

const ICON_SIZES = { xs: 'h-7 w-7 lg:h-6 lg:w-6', sm: 'h-11 w-11 sm:h-9 sm:w-9', md: 'h-11 w-11' } as const;

/** Standard action button with mobile-first touch targets and Mallard semantic variants. */
export function Button({ variant = 'secondary', size = 'md', type = 'button', className = '', ...rest }: {
  variant?: ButtonVariant; size?: ButtonSize; ref?: Ref<HTMLButtonElement>;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type={type} {...rest} className={`${BASE} ${VARIANTS[variant]} ${SIZES[size]} ${className}`.trim()} />;
}

/** Circular icon-only button requiring an accessible `label`. */
export function IconButton({ label, size = 'md', type = 'button', className = '', ...rest }: {
  label: string; size?: keyof typeof ICON_SIZES; ref?: Ref<HTMLButtonElement>;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'>) {
  return (
    <button
      type={type}
      aria-label={label}
      {...rest}
      className={`focus-ring relative z-10 grid flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted transition hover:bg-soft hover:text-ink disabled:cursor-default disabled:opacity-50 ${ICON_SIZES[size]} ${className}`.trim()}
    />
  );
}
