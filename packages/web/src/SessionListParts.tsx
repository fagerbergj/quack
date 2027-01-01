import { useState, type MouseEvent } from 'react';
import { EXTENSIONS } from './extensions/index.ts';
import { look, type Look, type Tone } from './kinds.ts';
import { age, type Row } from './sessions.ts';
import {
  archivableInBranch,
  rowCueOf,
  type ScopeFolder,
  type SortMode,
} from './sessionTree.ts';
import { SessionChips } from './slots.tsx';
import { IssueBadge, issueLinkOf } from './IssueBadge.tsx';
import { SpendChip } from './SpendChip.tsx';
import { ActionMenu, MenuDivider, MenuItem } from './ui/index.ts';
import { useMenu } from './useMenu.ts';
import { Waiting, waitReason } from './Waiting.tsx';

const TONE: Record<Tone, string> = { muted: 'text-muted', warn: 'text-warning', bad: 'text-danger' };
export type RowKind = 'pinned' | 'needs' | 'running' | 'recent' | 'failed';

export type RowActions = {
  onPin: (r: Row) => void;
  onGroup: (r: Row) => void;
  onTicket: (r: Row) => void;
  onArchive: (r: Row) => void;
};

const SORT_LABELS: Record<SortMode, string> = {
  activity: 'Activity',
  needs: 'Needs first',
  title: 'Title',
};

function Chevron({ open, size = 13 }: { open: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`flex-none text-muted transition-transform ${open ? 'rotate-90' : ''}`}>
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

const NAMESPACE_ICON_PATHS: Record<string, string> = {
  github: 'M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4M9 18c-4.51 2-5-2-7-2',
  briefing: 'M12 3v2M5.6 5.6l1.4 1.4M18.4 5.6l-1.4 1.4M3 16h18M7 16a5 5 0 0 1 10 0M5 20h14',
  inbox: 'M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1ZM3.5 7.5 12 13l8.5-5.5',
  watch: 'M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12ZM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
};

function extensionIconPath(id: string): string | undefined {
  const probe = { key: `${id}:probe`, agent: 'quack', title: '' };
  for (const ext of EXTENSIONS) {
    if (ext.nav?.route === id) return ext.nav.icon;
    if (ext.session?.match(probe)) return ext.session.icon;
  }
  return NAMESPACE_ICON_PATHS[id];
}

function ServerRackIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-muted">
      <rect x="3" y="4" width="18" height="7" rx="2" />
      <rect x="3" y="13" width="18" height="7" rx="2" />
      <path d="M7 7.5h.01M7 16.5h.01" />
    </svg>
  );
}

function RepoBranchIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-muted">
      <circle cx="6" cy="6" r="2.4" />
      <circle cx="6" cy="18" r="2.4" />
      <circle cx="18" cy="8" r="2.4" />
      <path d="M6 8.4v7.2M18 10.4c0 4-5 3-8.4 4.2" />
    </svg>
  );
}

function workstreamIcon(segment: string) {
  const cls = 'flex-none text-muted';
  if (segment === 'prs') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <circle cx="6" cy="6" r="2.4" />
        <circle cx="18" cy="18" r="2.4" />
        <path d="M6 8.4v5.2a3 3 0 0 0 3 3h6.6M18 15.6v-5.2a3 3 0 0 0-3-3H9" />
      </svg>
    );
  }
  if (segment === 'issues') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true" className={cls}>
        <circle cx="12" cy="12" r="8.5" />
        <circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (segment === 'reviews') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    );
  }
  if (segment === 'mockups' || segment === 'docs') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z" />
      </svg>
    );
  }
  if (segment === 'ops') return <ServerRackIcon size={13} />;
  if (segment === 'chats') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <path d="M21 12a8 8 0 0 1-8 8H4l2.2-3.1A8 8 0 1 1 21 12Z" />
      </svg>
    );
  }
  return null;
}

function ScopeIcon({ scope }: { scope: Pick<ScopeFolder, 'id' | 'segment' | 'depth' | 'isUntagged' | 'isRepo'> }) {
  const size = scope.depth === 0 ? 14 : 13;
  const cls = 'flex-none text-muted';
  if (scope.isUntagged) {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <path d="M22 12h-6l-2 3h-4l-2-3H2M5 5h14l3 7v7H2v-7l3-7Z" />
      </svg>
    );
  }
  if (scope.segment === 'home-server') return <ServerRackIcon size={size} />;
  if (scope.depth === 0) {
    const extPath = extensionIconPath(scope.id);
    if (extPath) {
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d={extPath} />
        </svg>
      );
    }
  }
  if (scope.isRepo) return <RepoBranchIcon size={size} />;
  if (scope.depth >= 1) {
    const ws = workstreamIcon(scope.segment);
    if (ws) return ws;
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
    </svg>
  );
}

export function rowKindFor(r: Row, section: RowKind): RowKind {
  if (r.failures.length) return 'failed';
  if (r.pendingAsks > 0) return 'needs';
  if (r.state === 'running') return 'running';
  return section;
}

function Tile({ l, kind, wait }: { l: Look; kind: RowKind; wait?: Row['waiting'] }) {
  const queued = Boolean(wait);
  const tint = kind === 'failed'
    ? 'bg-danger-bg text-danger'
    : kind === 'needs'
      ? 'bg-warning-bg text-warning'
      : kind === 'running' || kind === 'pinned'
        ? 'bg-accent-soft text-accent-ink'
        : 'bg-soft text-muted';
  const reason = wait ? waitReason(wait) : undefined;
  return (
    <span className={`relative grid h-7 w-7 flex-none place-items-center rounded-[9px] ${tint}`}>
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={l.icon} /></svg>
      {kind === 'running' && queued && reason && (
        <span title={reason} className="absolute -top-0.5 -right-0.5 grid size-2.5 place-items-center rounded-full border-2 border-canvas bg-soft text-muted box-content">
          <svg aria-hidden="true" width="7" height="7" viewBox="7 5 10 14" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round"><path d="M9 6v12M15 6v12" /></svg>
          <span className="sr-only">{reason}</span>
        </span>
      )}
      {kind === 'running' && !queued && <span aria-hidden="true" className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full border-2 border-canvas bg-info" />}
    </span>
  );
}

function RowSubtitle({ l }: { l: Look }) {
  // Capacity-queue "Waiting…" is already shown on the Tile pause badge; "Chat" under Home and empty fallback lines add no information.
  if (l.wait && !l.wait.error) return null;
  if (!l.line || (l.tone === 'muted' && l.line === 'Chat')) return null;
  return (
    <span className={`flex min-w-0 items-center gap-1 truncate text-[12px] leading-[1.35] ${TONE[l.tone]}`}>
      <span className="min-w-0 truncate">
        {l.wait?.error ? <Waiting w={l.wait} /> : l.why ? <span title={l.why}><span aria-hidden="true">{l.line}</span><span className="sr-only">{l.why}</span></span> : l.line}
      </span>
    </span>
  );
}

function RowMenu({ r, title, current, actions }: { r: Row; title: string; current: boolean; actions: RowActions }) {
  return (
    <ActionMenu
      label={`Actions for ${title}`}
      buttonSize="xs"
      buttonClassName={`h-7 w-7 lg:h-6 lg:w-6 ${current ? 'opacity-100' : 'opacity-100 lg:opacity-0 lg:group-hover/row:opacity-100 lg:group-focus-within/row:opacity-100'}`}
    >
      <MenuItem onSelect={() => actions.onPin(r)}>{r.pinned ? 'Unpin' : 'Pin'}</MenuItem>
      <MenuItem onSelect={() => actions.onGroup(r)}>Move to group…</MenuItem>
      <MenuItem onSelect={() => actions.onTicket(r)}>Ticket & deliverables…</MenuItem>
      <MenuDivider />
      <MenuItem disabled={r.state === 'running'} onSelect={() => actions.onArchive(r)}>
        {r.state === 'archived' ? 'Unarchive' : 'Archive'}
      </MenuItem>
    </ActionMenu>
  );
}

function RowTrailing({ r, line, scopeId, title, current, actions }: {
  r: Row; line: string; scopeId?: string; title: string; current: boolean; actions: RowActions;
}) {
  const issue = issueLinkOf(r);
  const rawCue = rowCueOf(r, line, scopeId);
  const cue = issue && rawCue === `Issue #${issue.number}` ? undefined : rawCue;
  const isMonoCue = cue !== undefined && !cue.startsWith('+');
  return (
    <span className="col-start-3 row-start-2 flex items-center gap-1.5">
      <SessionChips sessionKey={r.key} />
      {issue && <IssueBadge issue={issue} />}
      {cue && (
        <span className={`whitespace-nowrap text-[11px] text-muted ${isMonoCue ? 'font-mono' : 'font-medium'}`}>
          {cue}
        </span>
      )}
      <SpendChip spend={r.spend} className="text-[11px] text-muted" />
      <RowMenu r={r} title={title} current={current} actions={actions} />
    </span>
  );
}

function RowLink({ r, kind, current, now, actions, folderPinned = false, scopeId }: {
  r: Row; kind: RowKind; current: boolean; now: number; actions: RowActions; folderPinned?: boolean; scopeId?: string;
}) {
  const l = look(r);
  const rowBg = kind === 'failed' ? 'bg-danger-bg/90' : kind === 'needs' ? 'bg-warm' : '';
  return (
    <div className={`row group/row relative mx-2 grid min-h-[46px] grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0 rounded-xl px-2.5 py-1.5 transition-colors hover:bg-soft/80 has-[[aria-expanded="true"]]:z-30 ${rowBg}`}>
      <a
        href={`#/s/${encodeURIComponent(r.key)}`}
        aria-current={current ? 'true' : undefined}
        title={`${l.full}\n${r.key}`}
        aria-description={`${l.full} (${r.key})`}
        className="col-span-3 col-start-1 row-span-2 row-start-1 grid grid-cols-subgrid grid-rows-subgrid items-center text-ink no-underline before:absolute before:inset-0"
      >
        <span className="row-span-2 self-center"><Tile l={l} kind={folderPinned ? 'pinned' : kind} wait={r.waiting} /></span>
        <span className="col-span-2 flex items-center gap-1.5">
          <span className={`min-w-0 flex-1 truncate text-[13.5px] leading-[1.3] ${kind === 'recent' && !folderPinned ? 'font-medium' : 'font-semibold'}`}>
            {l.repo && <><span className="text-[11px] font-normal text-muted">{l.repo}</span>{' '}</>}
            {l.num && <><span className="sr-only">{l.num}</span>{' '}</>}
            {l.title}
          </span>
          {folderPinned && (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-label="Pinned routine" className="flex-none text-accent-ink">
              <path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
            </svg>
          )}
          <time dateTime={r.lastActivity} title="Last activity" className="whitespace-nowrap font-mono text-[11px] tabular-nums text-muted">{age(r.lastActivity, now)}</time>
        </span>
        <RowSubtitle l={l} />
      </a>
      <RowTrailing r={r} line={l.line} scopeId={scopeId} title={l.title} current={current} actions={actions} />
    </div>
  );
}

export type RowListContext = { selected?: string; now: number; cap?: number; actions: RowActions };

export function CappedRows({ rows, kind, ctx, folderPinned = false, scopeId }: {
  rows: Row[]; kind: RowKind; ctx: RowListContext; folderPinned?: boolean; scopeId?: string;
}) {
  const { selected, now, cap, actions } = ctx;
  const [all, setAll] = useState(false);
  const hidden = cap !== undefined && !all ? Math.max(0, rows.length - cap) : 0;
  const visible = hidden ? rows.slice(0, cap) : rows;
  return (
    <>
      <div className="flex flex-col gap-0.5">
        {visible.map((r) => (
          <RowLink
            key={r.key}
            r={r}
            kind={rowKindFor(r, kind)}
            current={r.key === selected}
            now={now}
            actions={actions}
            folderPinned={folderPinned}
            scopeId={scopeId}
          />
        ))}
      </div>
      {cap !== undefined && rows.length > cap && (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="mx-2 mt-1 min-h-9 w-[calc(100%-1rem)] cursor-pointer rounded-xl border-0 bg-transparent px-2 text-left text-xs text-muted hover:bg-soft/70">
          {all ? 'Show fewer' : `Show ${hidden} more`}
        </button>
      )}
    </>
  );
}

const SECTION_DOT: Partial<Record<RowKind, string>> = {
  pinned: 'bg-accent',
  needs: 'bg-mark',
  running: 'live-dot bg-info',
};

export function BandSection({ name, rows, kind, ctx }: {
  name: string; rows: Row[]; kind: RowKind; ctx: RowListContext;
}) {
  if (!rows.length) return null;
  const dot = SECTION_DOT[kind];
  return (
    <section aria-label={name}>
      <p className="m-0 flex items-center gap-1.5 px-4 pt-3 pb-1 text-[11px] font-semibold tracking-[.08em] text-muted uppercase">
        {dot && <span aria-hidden="true" className={`h-2 w-2 flex-none rounded-full ${dot}`} />}
        <span>{name}</span>{' '}<span className="font-mono font-normal tabular-nums">{rows.length}</span>
      </p>
      <CappedRows rows={rows} kind={kind} ctx={ctx} />
    </section>
  );
}

function TopScopeHeader({ scope, open, onToggle, onArchiveScope }: {
  scope: ScopeFolder;
  open: boolean;
  onToggle: (id: string, currentlyOpen: boolean) => void;
  onArchiveScope: (scope: ScopeFolder, targets: Row[]) => void;
}) {
  const archivable = archivableInBranch(scope.allRows);
  return (
    <div className="mx-2 flex items-center gap-0.5 rounded-lg pr-1 hover:bg-soft/70 has-[[aria-expanded='true']]:relative has-[[aria-expanded='true']]:z-30">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(scope.id, open)}
        className="focus-ring flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-[13.5px] font-semibold text-ink"
      >
        <Chevron open={open} />
        <ScopeIcon scope={scope} />
        <span className="min-w-0 truncate">{scope.name}</span>{' '}
        <span className="font-mono text-[11.5px] font-normal tabular-nums text-muted">{scope.distinctCount}</span>
        {!open && scope.hasNeeds && (
          <span aria-label="Contains a session that needs you" className="h-2 w-2 flex-none rounded-full bg-mark" />
        )}
      </button>
      {archivable.length > 0 && (
        <ActionMenu
          label={`Group actions for ${scope.name}`}
          buttonSize="xs"
          buttonClassName="h-8 w-8 lg:h-7 lg:w-7 opacity-100 lg:opacity-0 lg:group-hover/scope:opacity-100 lg:group-focus-within/scope:opacity-100"
        >
          <MenuItem onSelect={() => onArchiveScope(scope, archivable)}>
            {`Archive finished (${archivable.length})`}
          </MenuItem>
        </ActionMenu>
      )}
    </div>
  );
}

function NestedScopeHeader({ scope, open, onToggle }: {
  scope: ScopeFolder;
  open: boolean;
  onToggle: (id: string, currentlyOpen: boolean) => void;
}) {
  const indent = scope.depth === 1 ? 'pl-5' : 'pl-8';
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => onToggle(scope.id, open)}
      className={`focus-ring mx-2 flex min-h-8 w-[calc(100%-1rem)] cursor-pointer items-center gap-1.5 rounded-lg border-0 bg-transparent py-1 pr-2 ${indent} text-left text-[12.5px] font-medium text-ink-2 transition hover:bg-soft/70 hover:text-ink`}
    >
      <Chevron open={open} size={12} />
      <ScopeIcon scope={scope} />
      <span className="min-w-0 truncate">{scope.name}</span>{' '}
      <span className="font-mono text-[11px] font-normal tabular-nums text-muted">{scope.distinctCount}</span>
      {!open && scope.hasNeeds && (
        <span aria-label="Contains a session that needs you" className="h-2 w-2 flex-none rounded-full bg-mark" />
      )}
    </button>
  );
}

export function ScopeSection({ scope, parentName, autoExpand = false, isOpen, onToggle, ctx, onArchiveScope }: {
  scope: ScopeFolder;
  parentName?: string;
  autoExpand?: boolean;
  isOpen: (id: string, defaultOpen?: boolean) => boolean;
  onToggle: (id: string, currentlyOpen: boolean) => void;
  ctx: RowListContext;
  onArchiveScope: (scope: ScopeFolder, targets: Row[]) => void;
}) {
  const open = isOpen(scope.id, autoExpand);
  const soloChild = scope.children.length === 1 && scope.pinnedRoutines.length === 0 && scope.directRows.length === 0;
  const rowIndent = scope.depth === 0 ? '' : scope.depth === 1 ? 'pl-2' : 'pl-4';
  const regionLabel = scope.depth > 0 && parentName ? `${scope.name} in ${parentName}` : scope.name;
  return (
    <section aria-label={regionLabel} className={scope.depth === 0 ? 'group/scope mt-0.5' : 'mt-0.5'}>
      {scope.depth === 0
        ? <TopScopeHeader scope={scope} open={open} onToggle={onToggle} onArchiveScope={onArchiveScope} />
        : <NestedScopeHeader scope={scope} open={open} onToggle={onToggle} />}
      {open && (
        <div className="mt-0.5 flex flex-col gap-0.5">
          {scope.pinnedRoutines.length > 0 && (
            <div className={rowIndent}>
              <CappedRows rows={scope.pinnedRoutines} kind="pinned" ctx={{ ...ctx, cap: undefined }} folderPinned scopeId={scope.id} />
            </div>
          )}
          {scope.directRows.length > 0 && (
            <div className={rowIndent}>
              <CappedRows rows={scope.directRows} kind="recent" ctx={ctx} scopeId={scope.id} />
            </div>
          )}
          {scope.children.map((child) => (
            <ScopeSection
              key={child.id}
              scope={child}
              parentName={scope.name}
              autoExpand={soloChild}
              isOpen={isOpen}
              onToggle={onToggle}
              ctx={ctx}
              onArchiveScope={onArchiveScope}
            />
          ))}
        </div>
      )}
    </section>
  );
}

const blockClick = (e: MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
};

export function SortScopeMenu({ sort, onSort, onExpandAll, onCollapseAll }: {
  sort: SortMode;
  onSort: (mode: SortMode) => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
}) {
  const menu = useMenu();
  const pick = (mode: SortMode) => { menu.close(false); onSort(mode); };
  const closeBackdrop = (e: MouseEvent) => { blockClick(e); menu.close(false); };
  const itemCls = 'flex min-h-9 w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-3 text-left text-[13px] text-ink hover:bg-soft focus-visible:bg-soft focus-visible:outline-none';
  return (
    <div ref={menu.root} onKeyDown={menu.keys} className="relative flex-none">
      <button
        ref={menu.button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={menu.open}
        aria-label={`Sort: ${SORT_LABELS[sort]}`}
        onClick={menu.toggle}
        className="focus-ring inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border-0 bg-transparent px-2 text-[12.5px] font-medium text-ink-2 transition hover:bg-soft hover:text-ink"
      >
        <span>{SORT_LABELS[sort]}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {menu.open && (
        <>
          <div data-testid="sort-menu-backdrop" aria-hidden="true" className="fixed inset-0 z-10" onPointerDown={blockClick} onMouseDown={blockClick} onClick={closeBackdrop} />
          <div role="menu" aria-label="Sort and scope controls" className="absolute right-0 z-20 mt-1 min-w-48 rounded-xl border border-line-strong bg-surface py-1 shadow-float">
            <p className="m-0 px-3 pt-1.5 pb-1 text-[10.5px] font-semibold tracking-[.06em] text-muted uppercase">Sort</p>
            {(['activity', 'needs', 'title'] as const).map((mode) => (
              <button key={mode} type="button" role="menuitemradio" aria-checked={sort === mode} onClick={() => pick(mode)} className={itemCls}>
                <span aria-hidden="true" className="w-3.5 font-bold text-accent-ink">{sort === mode ? '✓' : ''}</span>
                <span>{SORT_LABELS[mode]}</span>
              </button>
            ))}
            <div role="separator" className="my-1 border-t border-line" />
            <button type="button" role="menuitem" onClick={() => { menu.close(false); onExpandAll(); }} className={itemCls}>
              Expand all scopes
            </button>
            <button type="button" role="menuitem" onClick={() => { menu.close(false); onCollapseAll(); }} className={itemCls}>
              Collapse all scopes
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function TriageBanner({ count, onReview, onDismiss }: {
  count: number; onReview: () => void; onDismiss: () => void;
}) {
  return (
    <div className="mt-2.5 flex items-center gap-2 rounded-full bg-accent-soft px-3 py-1.5 text-xs font-medium text-accent-ink">
      <span aria-hidden="true" className="flex-none text-[11px]">✦</span>
      <span className="min-w-0 flex-1 truncate">{count} {count === 1 ? 'session' : 'sessions'} to organize</span>
      <button
        type="button"
        onClick={onReview}
        className="focus-ring cursor-pointer rounded-full border-0 bg-transparent px-2 py-0.5 text-xs font-semibold text-accent-ink hover:bg-surface/60"
      >
        Review
      </button>
      <button
        type="button"
        aria-label="Dismiss organize reminder"
        onClick={onDismiss}
        className="focus-ring grid h-5 w-5 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-sm leading-none text-accent-ink hover:bg-surface/60"
      >
        ×
      </button>
    </div>
  );
}
