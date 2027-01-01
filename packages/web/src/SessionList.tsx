import { useCallback, useEffect, useState } from 'react';
import { archiveSession, updateSessionMetadata } from './api.ts';
import { errMsg } from './format.ts';
import { titleOf } from './kinds.ts';
import { SearchFilter, type FilterField, type FilterValues } from './SearchFilter.tsx';
import {
  BandSection,
  ScopeSection,
  SortScopeMenu,
  TriageBanner,
  type RowActions,
  type RowListContext,
} from './SessionListParts.tsx';
import { GroupDialog, TicketDeliverablesDialog, TriageDialog } from './SessionOrgDialogs.tsx';
import { group, SESSION_FILTER_KEYS, sessionQuery, startOf, type Row } from './sessions.ts';
import {
  archivableInBranch,
  buildSessionTree,
  customGroupsOf,
  sortRows,
  sortRunningRows,
  staleOrganizableRows,
  storedLabelsOf,
  untaggedRowsOf,
  type ScopeFolder,
  type SessionTree,
  type SortMode,
} from './sessionTree.ts';
import { ListNotices } from './slots.tsx';
import { UndoBanner } from './ui/index.ts';
import { useUrlFilters } from './urlFilters.ts';
import { useLoad } from './useLoad.ts';
import { loadRows } from './Workspace.tsx';

type UndoEntry = { id: number; message: string; revert: () => Promise<unknown> };
type OrgDialog = { kind: 'group' | 'ticket'; row: Row } | { kind: 'triage' } | null;

const DEFAULT_Q = sessionQuery('', {});
const EXPANDED_KEY = 'quack.inbox.expanded.v1';
const UNDO_MS = 5_000;

// The Recent list is every session, so a plain view renders the newest few and expands in place; a search result is already narrowed.
export const RECENT_CAP = 50;

function readExpanded(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function writeExpanded(ids: Set<string>) {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...ids]));
  } catch {
    // Storage may be unavailable in private browsing or constrained environments.
  }
}

const isEditableTarget = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

const parseSort = (raw: string | undefined): SortMode =>
  raw === 'needs' || raw === 'title' ? raw : 'activity';

// The filters' choices come from every session, so picking one never hides the others from the menu.
function fieldsOf(rows: Row[], activeLabel?: string): FilterField[] {
  const option = (value: string, label = value) => ({ value, label });
  const labels = storedLabelsOf(rows);
  if (activeLabel && !labels.includes(activeLabel)) labels.push(activeLabel);
  labels.sort((a, b) => a.localeCompare(b));
  const groups = customGroupsOf(rows);
  return [
    { id: 'layout', label: 'View', any: 'Tree', options: [option('recent', 'Recent')] },
    { id: 'view', label: 'Show', any: 'Active', options: [option('archived', 'Archived')] },
    ...(labels.length ? [{ id: 'label', label: 'Label', any: 'All labels', options: labels.map((l) => option(l)) }] : []),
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

function PriorityBands({ pinned, needs, running, ctx }: {
  pinned: Row[]; needs: Row[]; running: Row[]; ctx: RowListContext;
}) {
  const bandCtx = { ...ctx, cap: undefined };
  return (
    <>
      <BandSection name="Pinned" rows={pinned} kind="pinned" ctx={bandCtx} />
      <BandSection name="Needs you" rows={needs} kind="needs" ctx={bandCtx} />
      <BandSection name="Running" rows={running} kind="running" ctx={bandCtx} />
    </>
  );
}

function FlatSections({ shown, archivedView, sortMode, ctx }: {
  shown: Row[]; archivedView: boolean; sortMode: SortMode; ctx: RowListContext;
}) {
  if (archivedView) {
    return <BandSection name="Archived" rows={sortRows(shown, sortMode, titleOf)} kind="recent" ctx={{ ...ctx, cap: undefined }} />;
  }
  const pinned = sortRows(shown.filter((r) => r.pinned), sortMode, titleOf, () => true);
  const g = group(shown.filter((r) => !r.pinned));
  return (
    <>
      <PriorityBands
        pinned={pinned}
        needs={sortRows(g.needs, sortMode, titleOf, () => false)}
        running={sortRunningRows(g.running, sortMode, titleOf)}
        ctx={ctx}
      />
      <BandSection name="Recent" rows={sortRows(g.recent, sortMode, titleOf, () => false)} kind="recent" ctx={ctx} />
    </>
  );
}

function TreeSections({ tree, isOpen, onToggle, ctx, onArchiveScope }: {
  tree: SessionTree;
  isOpen: (id: string, defaultOpen?: boolean) => boolean;
  onToggle: (id: string, currentlyOpen: boolean) => void;
  ctx: RowListContext;
  onArchiveScope: (scope: ScopeFolder, targets: Row[]) => void;
}) {
  const soloScope = tree.scopes.length === 1;
  return (
    <>
      <PriorityBands pinned={tree.pinned} needs={tree.needs} running={tree.running} ctx={ctx} />
      {tree.scopes.map((scope) => (
        <ScopeSection
          key={scope.id}
          scope={scope}
          autoExpand={soloScope}
          isOpen={isOpen}
          onToggle={onToggle}
          ctx={ctx}
          onArchiveScope={onArchiveScope}
        />
      ))}
    </>
  );
}

function OrgDialogs({ dialog, triageRows, now, aiTriage, onAiTriageChange, existingGroups, onClose, onGroupSave, onTicketSave, onOrganizeApply }: {
  dialog: OrgDialog;
  triageRows: Row[];
  now: number;
  aiTriage: boolean;
  onAiTriageChange: (enabled: boolean) => void;
  existingGroups: string[];
  onClose: () => void;
  onGroupSave: (row: Row, nextGroup: string | null) => Promise<void>;
  onTicketSave: (row: Row, patch: Parameters<typeof updateSessionMetadata>[1]) => Promise<void>;
  onOrganizeApply: (keys: string[]) => Promise<void>;
}) {
  if (!dialog) return null;
  if (dialog.kind === 'triage') {
    return (
      <TriageDialog
        rows={triageRows}
        now={now}
        aiTriage={aiTriage}
        onAiTriageChange={onAiTriageChange}
        onApply={onOrganizeApply}
        onClose={onClose}
      />
    );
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

  const handleArchiveScope = (scope: ScopeFolder, targets: Row[]) => {
    void archiveBatch(targets.map((r) => r.key), (n) => `Archived ${n} in ${scope.name}`);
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

  const openTriage = () => setDialog({ kind: 'triage' });

  const actions: RowActions = {
    onPin: handlePin,
    onGroup: (r) => setDialog({ kind: 'group', row: r }),
    onTicket: (r) => setDialog({ kind: 'ticket', row: r }),
    onArchive: handleArchive,
  };

  return { actionError, dialog, setDialog, undo, setUndo, runUndo, actions, handleArchiveScope, handleGroupSave, handleTicketSave, openTriage, handleOrganizeApply };
}

function EmptyHint({ rows, shown }: { rows: Row[] | undefined; shown: Row[] | undefined }) {
  if (rows?.length === 0) return <p className="px-4 pt-3 text-[13px] text-muted">No sessions yet.</p>;
  if (rows && rows.length > 0 && shown?.length === 0) return <p className="px-4 pt-3 text-[13px] text-muted">No sessions match.</p>;
  return null;
}

function useExpandedScopes() {
  const [expanded, setExpanded] = useState<Set<string>>(readExpanded);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const isOpen = useCallback((id: string, defaultOpen = false) => (defaultOpen ? !collapsed.has(id) : expanded.has(id)), [expanded, collapsed]);
  const toggle = useCallback((id: string, currentlyOpen: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (currentlyOpen) next.delete(id);
      else next.add(id);
      writeExpanded(next);
      return next;
    });
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (currentlyOpen) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const expandAll = useCallback((ids: string[]) => {
    const next = new Set(ids);
    writeExpanded(next);
    setExpanded(next);
    setCollapsed(new Set());
  }, []);
  const collapseAll = useCallback((ids: string[]) => {
    const empty = new Set<string>();
    writeExpanded(empty);
    setExpanded(empty);
    setCollapsed(new Set(ids));
  }, []);
  return { isOpen, toggle, expandAll, collapseAll };
}

function unionByKey(first: readonly Row[], second: readonly Row[]): Row[] {
  const seen = new Set<string>();
  const out: Row[] = [];
  for (const r of [...first, ...second]) {
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    out.push(r);
  }
  return out;
}

function useSessionView(rows: Row[] | undefined, text: string, values: FilterValues, now: number) {
  const q = sessionQuery(text, values);
  // The default view is the workspace's own rows; a search or server filter asks the server again on each workspace refresh.
  const plain = q === DEFAULT_Q;
  const { data: found, error: listError } = useLoad(() => (plain ? Promise.resolve(undefined) : loadRows(q)), [q, rows], undefined);
  const activeRows = rows?.filter((r) => r.state !== 'archived');
  const shown = plain ? activeRows : found;
  const archivedView = values.view === 'archived';
  const sortMode = parseSort(values.sort);
  const hasFilter = Boolean(text.trim() || values.group || values.label || values.agent || values.start);
  const treeMode = values.layout !== 'recent' && !archivedView && !hasFilter;
  const shownRows = shown ?? [];
  const tree = buildSessionTree(shownRows, sortMode, titleOf);
  const untagged = !archivedView && activeRows ? untaggedRowsOf(activeRows) : [];
  const stale = !archivedView && activeRows ? staleOrganizableRows(activeRows, now) : [];
  const triageCandidates = archivableInBranch(unionByKey(stale, untagged));
  return {
    listError, activeRows, shown, shownRows, archivedView, sortMode, treeMode, tree,
    untaggedCount: untagged.length, triageCandidates, listCap: plain ? RECENT_CAP : undefined,
  };
}

function SessionsHeader({ activeCount, standalone, aiTriage, sort, onSort, onExpandAll, onCollapseAll, onOpenTriage }: {
  activeCount: number | undefined;
  standalone: boolean;
  aiTriage: boolean;
  sort: SortMode;
  onSort: (mode: SortMode) => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onOpenTriage: () => void;
}) {
  return (
    <div className={`mb-2.5 flex items-center gap-2 ${standalone ? 'pt-0 lg:pt-3' : ''}`}>
      <p className={`wordmark m-0 leading-tight text-ink ${standalone ? 'hidden text-[22px] lg:block' : 'text-[18px]'}`}>Sessions</p>
      {activeCount !== undefined && (
        <span className="text-xs font-medium tabular-nums text-muted">{activeCount} active</span>
      )}
      {aiTriage && (
        <span className="rounded-md bg-accent-soft px-1.5 py-0.5 text-[11px] font-semibold text-accent-ink">AI triage on</span>
      )}
      <div className="ml-auto flex items-center gap-1">
        <SortScopeMenu sort={sort} onSort={onSort} onExpandAll={onExpandAll} onCollapseAll={onCollapseAll} />
        <button
          type="button"
          aria-label="Organize and triage"
          title="Triage"
          onClick={onOpenTriage}
          className="focus-ring grid h-8 w-8 flex-none cursor-pointer place-items-center rounded-lg border-0 bg-transparent text-ink-2 transition hover:bg-soft hover:text-ink"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="M4 7h9M19 7h1M4 17h3M13 17h7" />
            <circle cx="16" cy="7" r="2.2" />
            <circle cx="10" cy="17" r="2.2" />
          </svg>
        </button>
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
    </div>
  );
}

function collectScopeIds(folders: readonly ScopeFolder[], out: string[]) {
  for (const f of folders) {
    out.push(f.id);
    if (f.children.length > 0) collectScopeIds(f.children, out);
  }
}

function allScopeIdsOf(tree: SessionTree): string[] {
  const ids: string[] = [];
  collectScopeIds(tree.scopes, ids);
  return ids;
}

export function SessionList({ rows, selected, error, now, onChanged, standalone = false }: {
  rows: Row[] | undefined; selected?: string; error: string; now: number; onChanged?: () => void; standalone?: boolean;
}) {
  const { text, setText, values, setValues } = useUrlFilters('sessions', SESSION_FILTER_KEYS);
  const [organizeDismissed, setOrganizeDismissed] = useState(false);
  const [aiTriage, setAiTriage] = useState(false);
  const { isOpen, toggle, expandAll, collapseAll } = useExpandedScopes();
  const view = useSessionView(rows, text, values, now);
  const org = useSessionListActions(onChanged);

  const setSort = (mode: SortMode) => {
    const next = { ...values };
    if (mode === 'activity') delete next.sort;
    else next.sort = mode;
    setValues(next);
  };

  const alertText = error || view.listError || org.actionError;
  const container = standalone ? 'mx-auto w-full max-w-[760px]' : 'w-full';

  return (
    <section aria-label="Sessions" className="flex min-h-0 flex-1 flex-col">
      <div className={`px-4 pt-3 pb-2.5 lg:py-3 ${standalone ? '' : 'lg:border-b lg:border-line'}`}>
        <div className={container}>
          <SessionsHeader
            activeCount={view.activeRows?.length}
            standalone={standalone}
            aiTriage={aiTriage}
            sort={view.sortMode}
            onSort={setSort}
            onExpandAll={() => expandAll(allScopeIdsOf(view.tree))}
            onCollapseAll={() => collapseAll(allScopeIdsOf(view.tree))}
            onOpenTriage={org.openTriage}
          />
          <SearchFilter label="Search sessions" text={text} onText={setText} fields={fieldsOf(rows ?? [], values.label)} values={values} onValues={setValues} />
          {!organizeDismissed && view.untaggedCount > 0 && (
            <TriageBanner count={view.untaggedCount} onReview={org.openTriage} onDismiss={() => setOrganizeDismissed(true)} />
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
              tree={view.tree}
              isOpen={isOpen}
              onToggle={toggle}
              ctx={{ selected, now, cap: view.listCap, actions: org.actions }}
              onArchiveScope={org.handleArchiveScope}
            />
          ) : (
            <FlatSections
              shown={view.shownRows}
              archivedView={view.archivedView}
              sortMode={view.sortMode}
              ctx={{ selected, now, cap: view.listCap, actions: org.actions }}
            />
          )}
        </div>
      </div>
      <OrgDialogs
        dialog={org.dialog}
        triageRows={view.triageCandidates}
        now={now}
        aiTriage={aiTriage}
        onAiTriageChange={setAiTriage}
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
