import type { ReactNode, Ref } from 'react';
import type { Failure, Spend } from './api.ts';
import { APPROVING, type SessionTitle } from './kinds.ts';
import { MoreIcon } from './MoreIcon.tsx';
import { SessionChips } from './slots.tsx';
import { SpendChip } from './SpendChip.tsx';
import { useMenu } from './useMenu.ts';
import type { SocketState } from './useSessionSocket.ts';

export type Tone = 'wait' | 'run' | 'idle' | 'fail';
const TONES: Record<Tone, string> = { wait: 'text-warning', run: 'text-info', idle: '', fail: 'text-danger' };

function StatusText({ text, tone }: { text: string; tone: Tone }) {
  const why = text === APPROVING.line ? APPROVING.why : undefined;
  return (
    <span role="status" title={why} aria-description={why} className={`flex flex-none items-center gap-1.5 ${TONES[tone]}`}>
      {tone === 'run' && <span aria-hidden="true" className="live-dot h-1.5 w-1.5 rounded-full bg-info" />}
      {text}
    </span>
  );
}

const ICON = { width: 18, height: 18, viewBox: '0 0 24 24', 'aria-hidden': true } as const;
// Every header action is this one 44px icon button; text actions live in the overflow menu.
export const iconBtn = 'grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-ink-2 no-underline hover:bg-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink';
const dot = "before:mr-1.5 before:content-['·']";

type Facts = { sessionKey: string; name: SessionTitle; status: string; tone: Tone; spend?: Spend; archived?: boolean };

// Line 1 identifies the session (a review's whole PR title, its number read only by screen readers since the badge shows it), cut by width alone; line 2 holds facts that may truncate.
function Title({ sessionKey, name, status, tone, spend, archived }: Facts) {
  return (
    <div className="flex min-w-0 flex-1 flex-col justify-center">
      <h1 className="m-0 truncate font-sans text-[15px] leading-5 font-semibold" title={name.full}>
        {name.number && <><span className="sr-only">{name.number}</span>{' '}</>}
        {name.full}
      </h1>
      {/* Clipped across only, so a chip's hit area can reach past the 18px line to the 24px minimum target without growing the bar. */}
      <p className="m-0 flex min-w-0 items-center gap-1.5 overflow-x-clip text-[12px] leading-[18px] whitespace-nowrap text-muted">
        <StatusText text={status} tone={tone} />
        <span className="contents [&>*]:relative [&>*]:before:absolute [&>*]:before:inset-x-0 [&>*]:before:-inset-y-1 [&>*]:before:content-['']"><SessionChips sessionKey={sessionKey} /></span>
        {name.scope && <span className={`min-w-0 truncate ${dot}`}>{name.scope}</span>}
        <SpendChip spend={spend} className={`flex-none ${dot}`} />
        {archived && <span className={`flex-none ${dot}`}>Archived</span>}
      </p>
    </div>
  );
}

type Entry = { label: string; run?: () => void; href?: string; external?: boolean; danger?: boolean };
type Link = { url: string; label: string };

function MenuEntry({ e, close }: { e: Entry; close: () => void }) {
  const cls = `flex min-h-11 w-full cursor-pointer items-center border-0 bg-transparent px-3 text-left text-[13px] no-underline hover:bg-soft lg:min-h-8 ${e.danger ? 'text-danger' : 'text-ink'}`;
  return e.href
    ? <a role="menuitem" tabIndex={-1} href={e.href} {...(e.external ? { target: '_blank', rel: 'noopener noreferrer' } : { download: true })} onClick={() => close()} className={cls}>{e.label}</a>
    : <button type="button" role="menuitem" tabIndex={-1} onClick={() => { close(); e.run?.(); }} className={cls}>{e.label}</button>;
}

type MenuActions = { archived: boolean; exportHref: string; rename: () => void; archive: () => void; remove: () => void };

// Grouped from harmless to destructive: stop the run, everyday actions, reversible archive, then delete last.
function groupsOf(running: boolean, onAbort: () => void, manage?: MenuActions, link?: Link): Entry[][] {
  return [
    running ? [{ label: 'Stop', run: onAbort }] : [],
    [
      ...(link ? [{ label: link.label, href: link.url, external: true }] : []),
      ...(manage ? [{ label: 'Rename', run: manage.rename }, { label: 'Export', href: manage.exportHref }] : []),
    ],
    manage ? [manage.archived ? { label: 'Unarchive', run: manage.archive } : { label: 'Archive', run: manage.archive }] : [],
    manage ? [{ label: 'Delete', run: manage.remove, danger: true }] : [],
  ].filter((g) => g.length);
}

// Stopping the run, opening the source page, and housekeeping live behind one quiet menu; absent when none applies.
export function More({ running, onAbort, manage, link }: { running: boolean; onAbort: () => void; manage?: MenuActions; link?: Link }) {
  const menu = useMenu();
  if (!running && !manage && !link) return null;
  return (
    <div ref={menu.root} onKeyDown={menu.keys} className="relative">
      <button ref={menu.button} type="button" aria-label="More actions" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle} title="More actions" className={iconBtn}><MoreIcon /></button>
      {menu.open && (
        <div role="menu" aria-label="More actions" className="absolute right-0 z-20 mt-1 min-w-44 rounded-xl border border-line-strong bg-surface py-1 shadow-float">
          {groupsOf(running, onAbort, manage, link).map((g, i) => (
            <div key={i} role="group" className={i ? 'mt-1 border-t border-line pt-1' : ''}>{g.map((e) => <MenuEntry key={e.label} e={e} close={menu.close} />)}</div>
          ))}
        </div>
      )}
    </div>
  );
}

export type ArtifactToggle = { label: string; open: boolean; toggle: () => void };
type HeaderProps = Facts & { back: { href: string; label: string }; artifact?: ArtifactToggle; artifactRef?: Ref<HTMLButtonElement>; onDetails?: () => void; children: ReactNode };

export function Header({ back, artifact, artifactRef, onDetails, children, ...facts }: HeaderProps) {
  return (
    <div className="flex min-h-[calc(3.5rem+env(safe-area-inset-top,0px))] items-center gap-0.5 border-b border-line bg-canvas/70 px-1 pt-[env(safe-area-inset-top,0px)] lg:gap-1 lg:px-3">
      <a href={back.href} aria-label={back.label} title={back.label} className={`${iconBtn} lg:hidden`}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
      </a>
      <span aria-hidden="true" className="hidden h-11 w-9 flex-none place-items-center text-link lg:grid">
        <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={facts.name.icon} /></svg>
      </span>
      <Title {...facts} />
      {artifact && (
        <button ref={artifactRef} type="button" aria-label={artifact.label} title={artifact.label} aria-expanded={artifact.open} onClick={artifact.toggle} className={`${iconBtn} aria-expanded:bg-soft aria-expanded:text-ink`}>
          <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 17h4" /></svg>
        </button>
      )}
      {/* Below 1440px the rail is a sheet and this is its only way in, so it stays one tap away, not in the menu. */}
      {onDetails && (
        <button type="button" aria-label="Details" title="Details" onClick={onDetails} className={iconBtn}>
          <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 5h16v14H4zM15 5v14" /></svg>
        </button>
      )}
      {children}
    </div>
  );
}

export function statusOf(state: SocketState, waiting: number, running: boolean, failed?: Failure, approving?: boolean): [string, Tone] {
  if (state !== 'open') return [state === 'reconnecting' ? 'Reconnecting' : 'Connecting', 'idle'];
  if (waiting) return ['Waiting on you', 'wait'];
  if (approving) return [APPROVING.line, 'run'];
  if (failed && !running) return [`Failed · ${failed.step}`, 'fail'];
  return running ? ['Running', 'run'] : ['Idle', 'idle'];
}
