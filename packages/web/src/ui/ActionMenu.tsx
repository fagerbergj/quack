import { createContext, useContext, type MouseEvent, type ReactNode } from 'react';
import { MoreIcon } from '../MoreIcon.tsx';
import { useMenu } from '../useMenu.ts';
import { IconButton } from './Button.tsx';

const MenuCloseContext = createContext<(refocus?: boolean) => void>(() => undefined);

const ITEM_CLASS = 'flex min-h-11 w-full cursor-pointer items-center border-0 bg-transparent px-3 text-left text-[13.5px] no-underline hover:bg-soft focus-visible:bg-soft focus-visible:outline-none';

/** Overflow button and accessible menu popup with keyboard navigation via `useMenu`. */
export function ActionMenu({ label, align = 'right', widthClass = 'min-w-44', trigger, className = '', buttonClassName = '', buttonSize = 'md', children }: {
  label: string; align?: 'right' | 'left'; widthClass?: string; trigger?: ReactNode; className?: string; buttonClassName?: string; buttonSize?: 'xs' | 'sm' | 'md'; children: ReactNode;
}) {
  const menu = useMenu();
  const side = align === 'left' ? 'left-0' : 'right-0';
  return (
    <div ref={menu.root} onKeyDown={menu.keys} className={`relative flex-none ${className}`.trim()}>
      <IconButton ref={menu.button} label={label} size={buttonSize} aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle} className={buttonClassName}>
        {trigger ?? <MoreIcon />}
      </IconButton>
      {menu.open && (
        <>
          <div
            data-testid="menu-backdrop"
            aria-hidden="true"
            className="fixed inset-0 z-10"
            onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
            onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); menu.close(false); }}
          />
          <div role="menu" aria-label={label} className={`absolute ${side} z-20 mt-1 ${widthClass} rounded-xl border border-line-strong bg-surface py-1 shadow-float`}>
            <MenuCloseContext value={menu.close}>{children}</MenuCloseContext>
          </div>
        </>
      )}
    </div>
  );
}

/** Action or navigation row inside `ActionMenu`; closes the menu automatically on selection. */
export function MenuItem({ onSelect, href, tone = 'default', disabled = false, className = '', children }: {
  onSelect?: () => void; href?: string; tone?: 'default' | 'danger'; disabled?: boolean; className?: string; children: ReactNode;
}) {
  const close = useContext(MenuCloseContext);
  const cls = `${ITEM_CLASS} ${tone === 'danger' ? 'text-danger' : 'text-ink'} ${disabled ? 'cursor-not-allowed opacity-50' : ''} ${className}`.trim();
  const handle = (e: MouseEvent) => {
    if (disabled) {
      e.preventDefault();
      return;
    }
    close(false);
    onSelect?.();
  };
  if (href) {
    return (
      <a
        role="menuitem"
        href={disabled ? undefined : href}
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : undefined}
        onClick={handle}
        className={cls}
      >
        {children}
      </a>
    );
  }
  return <button type="button" role="menuitem" disabled={disabled} onClick={handle} className={cls}>{children}</button>;
}

/** Visual separator between groups of items inside `ActionMenu`. */
export function MenuDivider() {
  return <div role="separator" className="my-1 border-t border-line" />;
}
