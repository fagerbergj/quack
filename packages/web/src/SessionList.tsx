import { useCallback, useEffect, useState } from 'react';
import { archiveSession, updateSessionMetadata } from './api.ts';
import { errMsg } from './format.ts';
import { look, titleOf, type Look, type Tone } from './kinds.ts';
import { SearchFilter, type FilterField, type FilterValues } from './SearchFilter.tsx';
import { GroupDialog, OrganizeDialog, TicketDeliverablesDialog } from './SessionOrgDialogs.tsx';
import { age, group, SESSION_FILTER_KEYS, sessionQuery, startOf, type Row } from './sessions.ts';
import { useUrlFilters } from './urlFilters.ts';
import {
  archivableInBranch,
  buildSessionTree,
  customGroupsOf,
  isRepoRoutineKey,
  staleOrganizableRows,
  type BranchKind,
  type TreeBranch,
} from './sessionTree.ts';
import { ListNotices, SessionChips } from './slots.tsx';
import { SpendChip } from './SpendChip.tsx';
import { ActionMenu, MenuDivider, MenuItem, UndoBanner } from './ui/index.ts';
import { useLoad } from './useLoad.ts';
import { Waiting } from './Waiting.tsx';
import { loadRows } from './Workspace.tsx';

const TONE: Record<Tone, string> = { muted: 'text-muted', warn: 'text-warning', bad: 'text-danger' };
type Kind = 'pinned' | 'needs' | 'running' | 'recent' | 'failed';
type UndoEntry = { id: number; message: string; revert: () => Promise<unknown> };
type OrgDialog = { kind: 'group' | 'ticket'; row: Row } | { kind: 'organize' } | null;

const DEFAULT_Q = sessionQuery('', {});
const COLLAPSED_KEY = 'quack:session-tree-collapsed';
const ORGANIZE_THRESHOLD = 5;
const UNDO_MS = 5_000;

// The Recent list is every session, so a plain view renders the newest few and expands in place; a search result is already narrowed.
export const RECENT_CAP = 50;

function readCollapsed(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function writeCollapsed(ids: Set<string>) {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...ids]));
  } catch {
    // Storage may be unavailable in private browsing or constrained environments.
  }
}

const isEditableTarget = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

const BRANCH_ICON: Record<BranchKind, string> = {
  custom: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  repo: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  standing: 'M12 7v5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  chats: 'M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z',
};

function BranchIcon({ kind }: { kind: BranchKind }) {
  const tone = kind === 'custom' ? 'text-accent-ink' : 'text-muted';
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`flex-none ${tone}`}>
      <path d={BRANCH_ICON[kind]} />
    </svg>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`flex-none text-muted transition-transform ${open ? 'rotate-90' : ''}`}>
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

function rowKindFor(r: Row, section: Kind): Kind {
  if (r.failures.length) return 'failed';
  if (r.pendingAsks > 0) return 'needs';
  if (r.state === 'running') return 'running';
  return section;
}

// A running session queued for a model slot shows a pause mark where the running dot would pulse; the row's line says it in words.
function Tile({ l, kind, queued }: { l: Look; kind: Kind; queued: boolean }) {
  const tint = kind === 'failed'
    ? 'bg-danger-bg text-danger'
    : kind === 'needs'
      ? 'bg-warning-bg text-warning'
      : kind === 'running' || kind === 'pinned'
        ? 'bg-accent-soft text-accent-ink'
        : 'bg-soft text-muted';
  return (
    <span aria-hidden="true" className={`relative grid h-[34px] w-[34px] flex-none place-items-center rounded-[10px] lg:h-8 lg:w-8 lg:rounded-[9px] ${tint}`}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={l.icon} /></svg>
      {kind === 'running' && queued && <span className="absolute -right-0.5 -bottom-0.5 grid size-3 place-items-center rounded-full border-2 border-canvas bg-soft text-muted box-content"><svg width="8" height="8" viewBox="7 5 10 14" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round"><path d="M9 6v12M15 6v12" /></svg></span>}
      {kind === 'running' && !queued && <span className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full border-2 border-canvas bg-accent-ink" />}
    </span>
  );
}

function subtitleDot(kind: Kind, queued: boolean, line: string): string | undefined {
  if (kind === 'failed') return 'bg-danger';
  if (kind === 'needs') return 'bg-warning';
  if (kind === 'running' && !queued) return 'bg-accent-ink';
  if (line === 'All delivered') return 'bg-success';
  return undefined;
}

type RowActions = {
  onPin: (r: Row) => void;
  onGroup: (r: Row) => void;
  onTicket: (r: Row) => void;
  onArchive: (r: Row) => void;
};

function RowSubtitle({ l, dot }: { l: Look; dot?: string }) {
  return (
    <span className={`flex min-w-0 items-center gap-1.5 truncate text-[13px] lg:text-xs ${TONE[l.tone]}`}>
      {dot && <span aria-hidden="true" className={`h-1.5 w-1.5 flex-none rounded-full ${dot}`} />}
      <span className="min-w-0 truncate">
        {l.wait ? <Waiting w={l.wait} /> : l.why ? <span title={l.why}><span aria-hidden="true">{l.line}</span><span className="sr-only">{l.why}</span></span> : l.line}
      </span>
    </span>
  );
}

function RowMenu({ r, title, current, actions }: { r: Row; title: string; current: boolean; actions: RowActions }) {
  return (
    <ActionMenu
      label={`Actions for ${title}`}
      buttonSize="xs"
      buttonClassName={`h-9 w-9 lg:h-7 lg:w-7 ${current ? 'opacity-100' : 'opacity-100 lg:opacity-0 lg:group-hover/row:opacity-100 lg:group-focus-within/row:opacity-100'}`}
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

function RowLink({ r, kind, current, now, actions, folderPinned = false }: {
  r: Row; kind: Kind; current: boolean; now: number; actions: RowActions; folderPinned?: boolean;
}) {
  const l = look(r);
  const rowBg = kind === 'failed' ? 'bg-danger-bg/90' : kind === 'needs' ? 'bg-warm' : '';
  const dot = subtitleDot(kind, Boolean(r.waiting), l.line);
  return (
    // The chips and row menu cannot nest in the row's link: a subgrid lays them beside it, both placed explicitly so they may overlap,
    // and its before: box stretches the row's target under them.
    <div className={`row group/row relative mx-2 grid min-h-11 grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 rounded-2xl px-2.5 py-2.5 transition-colors hover:bg-soft/80 has-[[aria-expanded="true"]]:z-30 lg:gap-x-2.5 lg:rounded-xl lg:py-2 ${rowBg}`}>
      <a
        href={`#/s/${encodeURIComponent(r.key)}`}
        aria-current={current ? 'true' : undefined}
        title={`${l.full}\n${r.key}`}
        aria-description={`${l.full} (${r.key})`}
        className="col-span-3 col-start-1 row-span-2 row-start-1 grid grid-cols-subgrid grid-rows-subgrid text-ink no-underline before:absolute before:inset-0"
      >
        <span className="row-span-2 self-start"><Tile l={l} kind={folderPinned ? 'pinned' : kind} queued={Boolean(r.waiting)} /></span>
        <span className="col-span-2 flex items-center gap-1.5">
          <span className={`min-w-0 flex-1 truncate text-[15px] lg:text-[13.5px] ${kind === 'recent' && !folderPinned ? 'font-medium' : 'font-semibold'}`}>
            {l.repo && <><span className="text-[11px] font-normal text-muted">{l.repo}</span>{' '}</>}
            {l.num && <><span className="sr-only">{l.num}</span>{' '}</>}
            {l.title}
          </span>
          {folderPinned && (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-label="Pinned routine" className="flex-none text-accent-ink">
              <path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
            </svg>
          )}
          <time dateTime={r.lastActivity} title="Last activity" className="whitespace-nowrap text-xs tabular-nums text-muted">{age(r.lastActivity, now)}</time>
        </span>
        <RowSubtitle l={l} dot={dot} />
      </a>
      <span className="col-start-3 row-start-2 flex items-center gap-1.5">
        <SessionChips sessionKey={r.key} />
        <SpendChip spend={r.spend} className="text-xs text-muted" />
        <RowMenu r={r} title={l.title} current={current} actions={actions} />
      </span>
    </div>
  );
}

function CappedRows({ rows, kind, selected, now, cap, actions, repoBranch = false }: {
  rows: Row[]; kind: Kind; selected?: string; now: number; cap?: number; actions: RowActions; repoBranch?: boolean;
}) {
  const [all, setAll] = useState(false);
  const hidden = cap !== undefined && !all ? Math.max(0, rows.length - cap) : 0;
  const visible = hidden ? rows.slice(0, cap) : rows;
  return (
    <>
      <div className="flex flex-col gap-px">
        {visible.map((r) => (
          <RowLink key={r.key} r={r} kind={rowKindFor(r, kind)} current={r.key === selected} now={now} actions={actions} folderPinned={repoBranch && isRepoRoutineKey(r.key)} />
        ))}
      </div>
      {cap !== undefined && rows.length > cap && (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="mx-2 mt-1 min-h-11 w-[calc(100%-1rem)] cursor-pointer rounded-xl border-0 bg-transparent px-2 text-left text-[13px] text-muted hover:bg-soft/70">
          {all ? 'Show fewer' : `Show ${hidden} more`}
        </button>
      )}
    </>
  );
}

const SECTION_DOT: Partial<Record<Kind, string>> = {
  pinned: 'bg-accent-ink',
  needs: 'bg-danger',
  running: 'live-dot bg-accent-ink',
};

function Section({ name, rows, kind, selected, now, cap, actions }: {
  name: string; rows: Row[]; kind: Kind; selected?: string; now: number; cap?: number; actions: RowActions;
}) {
  if (!rows.length) return null;
  const dot = SECTION_DOT[kind];
  return (
    <section aria-label={name}>
      <p className="m-0 flex items-center gap-1.5 px-4 pt-[18px] pb-1.5 text-xs font-semibold tracking-[.06em] text-muted uppercase lg:px-4 lg:pt-3.5 lg:pb-1 lg:text-[11px]">
        {dot && <span aria-hidden="true" className={`h-1.5 w-1.5 flex-none rounded-full ${dot}`} />}
        <span>{name}</span>{' '}<span className="font-normal tabular-nums">{rows.length}</span>
      </p>
      <div className="flex flex-col gap-1">
        <CappedRows rows={rows} kind={kind} selected={selected} now={now} cap={cap} actions={actions} />
      </div>
    </section>
  );
}

function BranchSection({ branch, open, onToggle, selected, now, cap, actions, onArchiveBranch }: {
  branch: TreeBranch;
  open: boolean;
  onToggle: (id: string) => void;
  selected?: string;
  now: number;
  cap?: number;
  actions: RowActions;
  onArchiveBranch: (branch: TreeBranch, targets: Row[]) => void;
}) {
  const archivable = archivableInBranch(branch.rows);
  return (
    <section aria-label={branch.name} className="group/branch mt-1">
      <div className="mx-2 flex items-center gap-0.5 rounded-lg pr-1 hover:bg-soft/70 has-[[aria-expanded='true']]:relative has-[[aria-expanded='true']]:z-30">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => onToggle(branch.id)}
          className="focus-ring flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-[13px] font-semibold text-ink"
        >
          <Chevron open={open} />
          <BranchIcon kind={branch.kind} />
          <span className="min-w-0 flex-1 truncate">{branch.name}</span>{' '}
          <span className="text-xs font-normal tabular-nums text-muted">{branch.rows.length}</span>
        </button>
        {archivable.length > 0 && (
          <ActionMenu
            label={`Group actions for ${branch.name}`}
            buttonSize="xs"
            buttonClassName="h-9 w-9 lg:h-7 lg:w-7 opacity-100 lg:opacity-0 lg:group-hover/branch:opacity-100 lg:group-focus-within/branch:opacity-100"
          >
            <MenuItem onSelect={() => onArchiveBranch(branch, archivable)}>
              {`Archive finished (${archivable.length})`}
            </MenuItem>
          </ActionMenu>
        )}
      </div>
      {open && (
        <div className="ml-[18px] border-l border-line pl-0.5">
          <CappedRows rows={branch.rows} kind="recent" selected={selected} now={now} cap={cap} actions={actions} repoBranch={branch.kind === 'repo'} />
        </div>
      )}
    </section>
  );
}

function OrganizeBanner({ count, busy, onReview, onDismiss }: {
  count: number; busy: boolean; onReview: () => void; onDismiss: () => void;
}) {
  return (
    <div className="mt-2.5 flex items-center gap-2 rounded-2xl border border-accent/20 bg-accent-soft px-2 py-1.5 text-xs text-ink">
      <span aria-hidden="true" className="grid h-6 w-6 flex-none place-items-center rounded-lg bg-surface text-accent-ink shadow-card">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7z" />
        </svg>
      </span>
      <span className="min-w-0 flex-1 truncate font-semibold">{count} threads to organize</span>
      <button
        type="button"
        disabled={busy}
        onClick={onReview}
        className="focus-ring cursor-pointer rounded-full border-0 bg-transparent px-2 py-0.5 text-xs font-semibold text-accent-ink hover:bg-surface/80 disabled:opacity-50"
      >
        Review
      </button>
      <button
        type="button"
        aria-label="Dismiss organize suggestion"
        onClick={onDismiss}
        className="focus-ring grid h-6 w-6 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-surface/80 hover:text-ink"
      >
        ×
      </button>
    </div>
  );
}

// The filters' choices come from every session, so picking one never hides the others from the menu.
function fieldsOf(rows: Row[]): FilterField[] {
  const option = (value: string, label = value) => ({ value, label });
  const groups = customGroupsOf(rows);
  return [
    { id: 'layout', label: 'View', any: 'Tree', options: [option('recent', 'Recent')] },
    { id: 'view', label: 'Show', any: 'Active', options: [option('archived', 'Archived')] },
    ...(groups.length ? [{ id: 'group', label: 'Group', any: 'All groups', options: groups.map((g) => option(g)) }] : []),
    { id: 'agent', label: 'Agent', any: 'All agents', options: [...new Set(rows.map((r) => r.agent))].sort().map((a) => option(a)) },
    { id: 'start', label: 'Started by', any: 'Any start', options: [...new Set(rows.map((r) => r.key.split(':')[0]!))].sort().map((p) => option(p, startOf(`${p}:`))) },
  ];
}

function useUndoShortcut(active: boolean, runUndo: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
      if (isEditableTarget(e.target)) return;
      e.preventDefault();
      runUndo();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [active, runUndo]);
}

function PrioritySections({ pinned, needs, running, selected, now, actions }: {
  pinned: Row[]; needs: Row[]; running: Row[]; selected?: string; now: number; actions: RowActions;
}) {
  return (
    <>
      <Section name="Pinned" rows={pinned} kind="pinned" selected={selected} now={now} actions={actions} />
      <Section name="Needs you" rows={needs} kind="needs" selected={selected} now={now} actions={actions} />
      <Section name="Running" rows={running} kind="running" selected={selected} now={now} actions={actions} />
    </>
  );
}

function FlatSections({ shown, archivedView, selected, now, cap, actions }: {
  shown: Row[]; archivedView: boolean; selected?: string; now: number; cap?: number; actions: RowActions;
}) {
  if (archivedView) {
    return <Section name="Archived" rows={shown} kind="recent" selected={selected} now={now} actions={actions} />;
  }
  const pinned = shown.filter((r) => r.pinned);
  const g = group(shown.filter((r) => !r.pinned));
  return (
    <>
      <PrioritySections pinned={pinned} needs={g.needs} running={g.running} selected={selected} now={now} actions={actions} />
      <Section name="Recent" rows={g.recent} kind="recent" selected={selected} now={now} cap={cap} actions={actions} />
    </>
  );
}

function TreeSections({ shown, collapsed, onToggle, selected, now, cap, actions, onArchiveBranch }: {
  shown: Row[]; collapsed: Set<string>; onToggle: (id: string) => void; selected?: string; now: number; cap?: number;
  actions: RowActions; onArchiveBranch: (branch: TreeBranch, targets: Row[]) => void;
}) {
  const tree = buildSessionTree(shown);
  return (
    <>
      <PrioritySections pinned={tree.pinned} needs={tree.needs} running={tree.running} selected={selected} now={now} actions={actions} />
      {tree.branches.map((b) => (
        <BranchSection
          key={b.id}
          branch={b}
          open={!collapsed.has(b.id)}
          onToggle={onToggle}
          selected={selected}
          now={now}
          cap={cap}
          actions={actions}
          onArchiveBranch={onArchiveBranch}
        />
      ))}
    </>
  );
}

function OrgDialogs({ dialog, staleRows, now, existingGroups, onClose, onGroupSave, onTicketSave, onOrganizeApply }: {
  dialog: OrgDialog;
  staleRows: Row[];
  now: number;
  existingGroups: string[];
  onClose: () => void;
  onGroupSave: (row: Row, nextGroup: string | null) => Promise<void>;
  onTicketSave: (row: Row, patch: Parameters<typeof updateSessionMetadata>[1]) => Promise<void>;
  onOrganizeApply: (keys: string[]) => Promise<void>;
}) {
  if (!dialog) return null;
  if (dialog.kind === 'organize') {
    return <OrganizeDialog rows={staleRows} now={now} onApply={onOrganizeApply} onClose={onClose} />;
  }
  if (dialog.kind === 'group') {
    return (
      <GroupDialog
        current={dialog.row.group}
        existing={existingGroups}
        onClose={onClose}
        save={(nextGroup) => onGroupSave(dialog.row, nextGroup)}
      />
    );
  }
  return (
    <TicketDeliverablesDialog
      ticket={dialog.row.ticket}
      expectedDeliverables={dialog.row.expectedDeliverables}
      onClose={onClose}
      save={(patch) => onTicketSave(dialog.row, patch)}
    />
  );
}

function useSessionListActions(onChanged?: () => void) {
  const [actionError, setActionError] = useState('');
  const [dialog, setDialog] = useState<OrgDialog>(null);
  const [undo, setUndo] = useState<UndoEntry | null>(null);

  const pushUndo = useCallback((message: string, revert: () => Promise<unknown>) => {
    setUndo({ id: Date.now() + Math.random(), message, revert });
  }, []);

  const runUndo = useCallback(() => {
    if (!undo) return;
    const entry = undo;
    setUndo(null);
    void entry.revert().then(() => { setActionError(''); onChanged?.(); }, (e) => setActionError(errMsg(e)));
  }, [undo, onChanged]);

  useUndoShortcut(Boolean(undo), runUndo);

  const runMutation = (work: Promise<unknown>, message: string, revert: () => Promise<unknown>) => {
    void work.then(() => { setActionError(''); onChanged?.(); pushUndo(message, revert); }, (e) => setActionError(errMsg(e)));
  };

  const handlePin = (r: Row) => {
    const nextPinned = !r.pinned;
    runMutation(
      updateSessionMetadata(r.key, { pinned: nextPinned }),
      `${nextPinned ? 'Pinned' : 'Unpinned'} ${titleOf(r)}`,
      () => updateSessionMetadata(r.key, { pinned: !nextPinned }),
    );
  };

  const handleArchive = (r: Row) => {
    const nextArchived = r.state !== 'archived';
    runMutation(
      archiveSession(r.key, nextArchived),
      `${nextArchived ? 'Archived' : 'Restored'} ${titleOf(r)}`,
      () => archiveSession(r.key, !nextArchived),
    );
  };

  const archiveBatch = (keys: string[], label: (count: number) => string) =>
    Promise.allSettled(keys.map((k) => archiveSession(k, true))).then((results) => {
      const archived = keys.filter((_, i) => results[i]?.status === 'fulfilled');
      const firstErr = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (archived.length) {
        onChanged?.();
        pushUndo(label(archived.length), () => Promise.allSettled(archived.map((k) => archiveSession(k, false))));
      }
      setActionError(firstErr ? errMsg(firstErr.reason) : '');
    });

  const handleArchiveBranch = (branch: TreeBranch, targets: Row[]) => {
    void archiveBatch(targets.map((r) => r.key), (n) => `Archived ${n} in ${branch.name}`);
  };

  const handleOrganizeApply = (keys: string[]) =>
    archiveBatch(keys, (n) => `Archived ${n} ${n === 1 ? 'thread' : 'threads'}`);

  const handleGroupSave = (row: Row, nextGroup: string | null) => {
    const prev = row.group ?? null;
    const label = titleOf(row);
    return updateSessionMetadata(row.key, { group: nextGroup }).then(() => {
      setActionError('');
      onChanged?.();
      pushUndo(nextGroup ? `Moved ${label} to ${nextGroup}` : `Removed ${label} from group`, () => updateSessionMetadata(row.key, { group: prev }));
    });
  };

  const handleTicketSave = (row: Row, patch: Parameters<typeof updateSessionMetadata>[1]) =>
    updateSessionMetadata(row.key, patch).then(() => { setActionError(''); onChanged?.(); });

  const handleOrganize = () => setDialog({ kind: 'organize' });

  const actions: RowActions = {
    onPin: handlePin,
    onGroup: (r) => setDialog({ kind: 'group', row: r }),
    onTicket: (r) => setDialog({ kind: 'ticket', row: r }),
    onArchive: handleArchive,
  };

  return { actionError, dialog, setDialog, undo, setUndo, runUndo, actions, handleArchiveBranch, handleGroupSave, handleTicketSave, handleOrganize, handleOrganizeApply };
}

function EmptyHint({ rows, shown }: { rows: Row[] | undefined; shown: Row[] | undefined }) {
  if (rows?.length === 0) return <p className="px-4 pt-3 text-[13px] text-muted">No sessions yet.</p>;
  if (rows && rows.length > 0 && shown?.length === 0) return <p className="px-4 pt-3 text-[13px] text-muted">No sessions match.</p>;
  return null;
}

function useCollapsedBranches() {
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const toggleBranch = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writeCollapsed(next);
      return next;
    });
  };
  return { collapsed, toggleBranch };
}

function useSessionView(rows: Row[] | undefined, text: string, values: FilterValues, now: number, organizeDismissed: boolean) {
  const q = sessionQuery(text, values);
  // The default view is the workspace's own rows; a search or server filter asks the server again on each workspace refresh.
  const plain = q === DEFAULT_Q;
  const { data: found, error: listError } = useLoad(() => (plain ? Promise.resolve(undefined) : loadRows(q)), [q, rows], undefined);
  const activeRows = rows?.filter((r) => r.state !== 'archived');
  const shown = plain ? activeRows : found;
  const archivedView = values.view === 'archived';
  const treeMode = values.layout !== 'recent' && !archivedView && !text.trim() && !values.group;
  const staleRows = !archivedView && !organizeDismissed && activeRows ? staleOrganizableRows(activeRows, now) : [];
  return { plain, listError, activeRows, shown, shownRows: shown ?? [], archivedView, treeMode, staleRows, listCap: plain ? RECENT_CAP : undefined };
}

function SessionsHeader({ activeCount, standalone }: { activeCount: number | undefined; standalone: boolean }) {
  return (
    <div className={`mb-2.5 items-center gap-2 ${standalone ? 'hidden pt-1 lg:flex lg:pt-3' : 'flex'}`}>
      <p className={`wordmark m-0 leading-tight text-ink ${standalone ? 'text-[22px]' : 'text-[18px]'}`}>Sessions</p>
      {activeCount !== undefined && (
        <span className="mr-auto text-xs tabular-nums text-muted">{activeCount} active</span>
      )}
      <a
        href="#/"
        aria-label="New thread"
        title="New thread"
        className="focus-ring grid h-8 w-8 flex-none place-items-center rounded-full bg-soft text-ink-2 no-underline transition hover:bg-accent-soft hover:text-accent-ink"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
          <path d="M12 5v14M5 12h14" />
        </svg>
      </a>
    </div>
  );
}

export function SessionList({ rows, selected, error, now, onChanged, standalone = false }: {
  rows: Row[] | undefined; selected?: string; error: string; now: number; onChanged?: () => void; standalone?: boolean;
}) {
  const { text, setText, values, setValues } = useUrlFilters('sessions', SESSION_FILTER_KEYS);
  const [organizeDismissed, setOrganizeDismissed] = useState(false);
  const { collapsed, toggleBranch } = useCollapsedBranches();
  const view = useSessionView(rows, text, values, now, organizeDismissed);
  const org = useSessionListActions(onChanged);

  const alertText = error || view.listError || org.actionError;
  const container = standalone ? 'mx-auto w-full max-w-[760px]' : 'w-full';

  return (
    <section aria-label="Sessions" className="flex min-h-0 flex-1 flex-col">
      <div className={`px-4 pt-3 pb-2.5 lg:py-3 ${standalone ? '' : 'lg:border-b lg:border-line'}`}>
        <div className={container}>
          <SessionsHeader activeCount={view.activeRows?.length} standalone={standalone} />
          <SearchFilter label="Search sessions" text={text} onText={setText} fields={fieldsOf(rows ?? [])} values={values} onValues={setValues} />
          {view.staleRows.length >= ORGANIZE_THRESHOLD && (
            <OrganizeBanner count={view.staleRows.length} busy={false} onReview={org.handleOrganize} onDismiss={() => setOrganizeDismissed(true)} />
          )}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto pb-6">
        <div className={container}>
          {alertText && <p role="alert" className="px-4 pt-3 text-[13px] text-danger">{alertText}</p>}
          <ListNotices />
          <EmptyHint rows={rows} shown={view.shown} />
          {view.treeMode ? (
            <TreeSections
              shown={view.shownRows}
              collapsed={collapsed}
              onToggle={toggleBranch}
              selected={selected}
              now={now}
              cap={view.listCap}
              actions={org.actions}
              onArchiveBranch={org.handleArchiveBranch}
            />
          ) : (
            <FlatSections shown={view.shownRows} archivedView={view.archivedView} selected={selected} now={now} cap={view.listCap} actions={org.actions} />
          )}
        </div>
      </div>
      <OrgDialogs
        dialog={org.dialog}
        staleRows={view.staleRows}
        now={now}
        existingGroups={customGroupsOf(rows ?? [])}
        onClose={() => org.setDialog(null)}
        onGroupSave={org.handleGroupSave}
        onTicketSave={org.handleTicketSave}
        onOrganizeApply={org.handleOrganizeApply}
      />
      {org.undo && (
        <UndoBanner
          key={org.undo.id}
          message={org.undo.message}
          autoDismissMs={UNDO_MS}
          autoFocus={false}
          onUndo={org.runUndo}
          onDismiss={() => org.setUndo(null)}
        />
      )}
    </section>
  );
}
