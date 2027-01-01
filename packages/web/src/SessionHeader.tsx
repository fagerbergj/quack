import { Fragment, useRef, type ReactNode, type Ref } from 'react';
import type { Failure, SessionTicket, Spend } from './api.ts';
import { APPROVING, type SessionTitle } from './kinds.ts';
import { safeHttpUrl } from './sessionTree.ts';
import { headerIssueLink, IssueBadge } from './IssueBadge.tsx';
import { SessionChips } from './slots.tsx';
import { SpendChip } from './SpendChip.tsx';
import { ActionMenu, Badge, IconButton, MenuDivider, MenuItem } from './ui/index.ts';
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
const MENU_LINK_CLASS = 'flex min-h-11 w-full cursor-pointer items-center border-0 bg-transparent px-3 text-left text-[13.5px] text-ink no-underline hover:bg-soft focus-visible:bg-soft focus-visible:outline-none';

type Facts = { sessionKey: string; name: SessionTitle; status: string; tone: Tone; spend?: Spend; archived?: boolean; group?: string; ticket?: SessionTicket };

// Line 1 identifies the session (a review's whole PR title, its number read only by screen readers since the badge shows it), cut by width alone; line 2 holds facts that wrap instead of clipping on mobile.
function Title({ sessionKey, name, status, tone, spend, archived, group, ticket }: Facts) {
  const issue = headerIssueLink(sessionKey, ticket);
  const ticketUrl = safeHttpUrl(ticket?.url);
  return (
    <div className="flex min-w-0 flex-1 flex-col justify-center">
      <h1 className="m-0 truncate font-sans text-[15px] leading-5 font-semibold" title={name.full}>
        {name.number && <><span className="sr-only">{name.number}</span>{' '}</>}
        {name.full}
      </h1>
      <p className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] leading-[18px] text-muted">
        <StatusText text={status} tone={tone} />
        <span className="contents [&>*]:relative [&>*]:before:absolute [&>*]:before:inset-x-0 [&>*]:before:-inset-y-1 [&>*]:before:content-['']"><SessionChips sessionKey={sessionKey} /></span>
        {issue && <IssueBadge issue={issue} />}
        {name.scope && <span className="min-w-0 truncate">{name.scope}</span>}
        {group && <Badge tone="neutral">{group}</Badge>}
        {!issue && ticket && (ticketUrl
          ? <a href={ticketUrl} target="_blank" rel="noopener noreferrer" className="font-mono text-link no-underline hover:underline">{ticket.ref}</a>
          : <span className="font-mono text-ink-2">{ticket.ref}</span>)}
        <SpendChip spend={spend} className="flex-none" />
        {archived && <Badge tone="neutral">Archived</Badge>}
      </p>
    </div>
  );
}

type Entry = { label: string; run?: () => void; href?: string; external?: boolean; danger?: boolean };
type Link = { url: string; label: string };

type MenuActions = {
  archived: boolean;
  pinned?: boolean;
  exportHref: string;
  pin?: () => void;
  group?: () => void;
  ticket?: () => void;
  rename: () => void;
  archive: () => void;
  remove: () => void;
};

// Grouped from harmless to destructive: stop the run, everyday actions, reversible archive, then delete last.
function groupsOf(running: boolean, onAbort: () => void, manage?: MenuActions, link?: Link): Entry[][] {
  return [
    running ? [{ label: 'Stop', run: onAbort }] : [],
    [
      ...(link ? [{ label: link.label, href: link.url, external: true }] : []),
      ...(manage?.pin ? [{ label: manage.pinned ? 'Unpin' : 'Pin', run: manage.pin }] : []),
      ...(manage?.group ? [{ label: 'Move to group…', run: manage.group }] : []),
      ...(manage?.ticket ? [{ label: 'Ticket & deliverables…', run: manage.ticket }] : []),
      ...(manage ? [{ label: 'Rename', run: manage.rename }, { label: 'Export', href: manage.exportHref }] : []),
    ],
    manage ? [manage.archived ? { label: 'Unarchive', run: manage.archive } : { label: 'Archive', run: manage.archive }] : [],
    manage ? [{ label: 'Delete', run: manage.remove, danger: true }] : [],
  ].filter((g) => g.length);
}

// Stopping the run, opening the source page, and housekeeping live behind one quiet menu; absent when none applies.
export function More({ running, onAbort, manage, link }: { running: boolean; onAbort: () => void; manage?: MenuActions; link?: Link }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  if (!running && !manage && !link) return null;
  const groups = groupsOf(running, onAbort, manage, link);
  const focusTrigger = () => wrapRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus();
  const closeMenu = () => wrapRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"][aria-expanded="true"]')?.click();

  return (
    <div ref={wrapRef} className="flex-none">
      <ActionMenu label="More actions">
        {groups.map((g, i) => (
          <Fragment key={i}>
            {i > 0 && <MenuDivider />}
            {g.map((e) => (
              e.href ? (
                <a
                  key={e.label}
                  role="menuitem"
                  tabIndex={-1}
                  href={e.href}
                  {...(e.external ? { target: '_blank', rel: 'noopener noreferrer' } : { download: true })}
                  onClick={closeMenu}
                  className={MENU_LINK_CLASS}
                >
                  {e.label}
                </a>
              ) : (
                <MenuItem
                  key={e.label}
                  tone={e.danger ? 'danger' : 'default'}
                  onSelect={() => { focusTrigger(); e.run?.(); }}
                >
                  {e.label}
                </MenuItem>
              )
            ))}
          </Fragment>
        ))}
      </ActionMenu>
    </div>
  );
}

export type ArtifactToggle = { label: string; open: boolean; toggle: () => void };
export type PinToggle = { pinned: boolean; toggle: () => void };
type HeaderProps = Facts & { back: { href: string; label: string }; artifact?: ArtifactToggle; artifactRef?: Ref<HTMLButtonElement>; onDetails?: () => void; pin?: PinToggle; children: ReactNode };

export function Header({ back, artifact, artifactRef, onDetails, pin, children, ...facts }: HeaderProps) {
  return (
    <div className="flex min-h-[calc(3.5rem+env(safe-area-inset-top,0px))] items-center gap-0.5 border-b border-line bg-canvas/70 px-1 pt-[max(0.25rem,env(safe-area-inset-top,0px))] pb-1 lg:gap-1 lg:px-3">
      <a href={back.href} aria-label={back.label} title={back.label} className="focus-ring grid h-11 w-11 flex-none place-items-center rounded-full text-ink-2 no-underline transition hover:bg-soft hover:text-ink lg:hidden">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
      </a>
      <span aria-hidden="true" className="hidden h-11 w-9 flex-none place-items-center text-link lg:grid">
        <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={facts.name.icon} /></svg>
      </span>
      <Title {...facts} />
      {artifact && (
        <IconButton ref={artifactRef} label={artifact.label} title={artifact.label} aria-expanded={artifact.open} onClick={artifact.toggle} className="text-ink-2 aria-expanded:bg-soft aria-expanded:text-ink">
          <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 17h4" /></svg>
        </IconButton>
      )}
      {/* Below 1440px the rail is a sheet and this is its only way in, so it stays one tap away, not in the menu. */}
      {onDetails && (
        <IconButton label="Details" title="Details" onClick={onDetails} className="text-ink-2">
          <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 5h16v14H4zM15 5v14" /></svg>
        </IconButton>
      )}
      {pin && (
        <IconButton
          label={pin.pinned ? 'Unpin' : 'Pin'}
          title={pin.pinned ? 'Unpin' : 'Pin'}
          aria-pressed={pin.pinned}
          onClick={pin.toggle}
          className="text-ink-2 aria-pressed:bg-link-bg aria-pressed:text-link aria-pressed:hover:bg-link-bg aria-pressed:hover:text-link"
        >
          <svg {...ICON} fill={pin.pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 4h5l-.8 5.2 2.8 3H7.5l2.8-3zM12 12.2V20" /></svg>
        </IconButton>
      )}
      {children}
    </div>
  );
}

export function statusOf(state: SocketState, waiting: number, running: boolean, failed?: Failure, approving?: boolean): [string, Tone] {
  if (state !== 'open') return [state === 'reconnecting' ? 'Reconnecting' : 'Connecting', 'idle'];
  if (waiting) return ['Waiting on you', 'wait'];
  if (approving) return [APPROVING.line, 'run'];
  if (failed && !running) return [`Failed at ${failed.step}`, 'fail'];
  return running ? ['Running', 'run'] : ['Idle', 'idle'];
}
