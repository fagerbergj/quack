import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Row } from '../../sessions.ts';
import { Badge, Button, EmptyState, IconButton, ListCard, PageHeader, TabBar, type BadgeTone } from '../../ui/index.ts';
import { documentTree, ingest, notebooks, stateCounts, type Entry, type State } from './api.ts';

type ViewMode = 'folders' | 'attention';
type AttentionItem = { entry: Entry; folderPath: string };

const STATE_BADGE: Partial<Record<State, { label: string; tone: BadgeTone }>> = {
  changed: { label: 'Changed', tone: 'warning' },
  new: { label: 'New', tone: 'success' },
  failed: { label: 'Ingest failed', tone: 'danger' },
  ingesting: { label: 'Ingesting', tone: 'info' },
};

const ATTENTION_RANK: Partial<Record<State, number>> = { failed: 0, changed: 1, ingesting: 2 };

const day = (iso: string) => (iso ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(iso)) : '');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const walk = (tree: Entry[], path: Entry[]): Entry[] => (path.length ? (path[path.length - 1]!.children ?? []) : tree);

function resolvePath(tree: Entry[], ids: string[]): Entry[] {
  const resolved: Entry[] = [];
  let level = tree;
  for (const id of ids) {
    const hit = level.find((e) => e.folder && e.id === id);
    if (!hit) break;
    resolved.push(hit);
    level = hit.children ?? [];
  }
  return resolved;
}

function severityDotClass(entries: Entry[]): { cls: string; label: string } | undefined {
  const { failed, changed, ingesting } = stateCounts(entries);
  if (failed > 0) return { cls: 'bg-danger', label: `${failed} failed` };
  if (changed > 0) return { cls: 'bg-warning', label: `${changed} changed` };
  if (ingesting > 0) return { cls: 'bg-info', label: `${ingesting} ingesting` };
  return undefined;
}

function FolderTreeNode({ entry, ancestors, depth, activeId, onSelect }: {
  entry: Entry;
  ancestors: string[];
  depth: number;
  activeId: string | null;
  onSelect: (ids: string[]) => void;
}) {
  const children = entry.children ?? [];
  const nextPath = [...ancestors, entry.id];
  const active = activeId === entry.id;
  const count = notebooks(children).length;
  const dot = severityDotClass(children);
  const childFolders = children.filter((c) => c.folder);
  return (
    <li>
      <button
        type="button"
        aria-current={active ? 'page' : undefined}
        onClick={() => onSelect(nextPath)}
        style={{ paddingLeft: `${depth * 14 + 10}px` }}
        className={`focus-ring flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg border-0 py-1.5 pr-2.5 text-left text-[13px] transition ${active ? 'bg-soft font-semibold text-ink' : 'bg-transparent font-medium text-ink-2 hover:bg-soft/60 hover:text-ink'}`}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-muted">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
        </svg>
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        {dot && <span title={dot.label} aria-label={dot.label} className={`size-2 flex-none rounded-full ${dot.cls}`} />}
        <span className="flex-none text-[11.5px] font-normal tabular-nums text-muted">{count}</span>
      </button>
      {childFolders.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {childFolders.map((child) => (
            <FolderTreeNode key={child.id} entry={child} ancestors={nextPath} depth={depth + 1} activeId={activeId} onSelect={onSelect} />
          ))}
        </ul>
      )}
    </li>
  );
}

function FolderTreeSidebar({ tree, activeId, onSelect }: {
  tree: Entry[];
  activeId: string | null;
  onSelect: (ids: string[]) => void;
}) {
  const totalCount = notebooks(tree).length;
  const rootDot = severityDotClass(tree);
  const topFolders = tree.filter((e) => e.folder);
  const rootActive = activeId === null;
  return (
    <nav aria-label="Notebook folders" className="rounded-[22px] border border-line bg-surface p-2 shadow-card">
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        <li>
          <button
            type="button"
            aria-current={rootActive ? 'page' : undefined}
            onClick={() => onSelect([])}
            className={`focus-ring flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg border-0 px-2.5 py-1.5 text-left text-[13px] transition ${rootActive ? 'bg-soft font-semibold text-ink' : 'bg-transparent font-medium text-ink-2 hover:bg-soft/60 hover:text-ink'}`}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-muted">
              <path d="M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5zM8 8h8M8 12h8M8 16h5" />
            </svg>
            <span className="min-w-0 flex-1 truncate">All notebooks</span>
            {rootDot && <span title={rootDot.label} aria-label={rootDot.label} className={`size-2 flex-none rounded-full ${rootDot.cls}`} />}
            <span className="flex-none text-[11.5px] font-normal tabular-nums text-muted">{totalCount}</span>
          </button>
        </li>
        {topFolders.map((folder) => (
          <FolderTreeNode key={folder.id} entry={folder} ancestors={[]} depth={1} activeId={activeId} onSelect={onSelect} />
        ))}
      </ul>
    </nav>
  );
}

function collectAttention(entries: Entry[], trail: string[] = []): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const entry of entries) {
    if (entry.folder) {
      items.push(...collectAttention(entry.children ?? [], [...trail, entry.name]));
    } else if (entry.state && ATTENTION_RANK[entry.state] !== undefined) {
      items.push({ entry, folderPath: trail.join(' / ') });
    }
  }
  return trail.length === 0
    ? items.sort((a, b) => (ATTENTION_RANK[a.entry.state!] ?? 9) - (ATTENTION_RANK[b.entry.state!] ?? 9))
    : items;
}

function TriStateCheckbox({ checked, mixed, disabled, label, onChange }: {
  checked: boolean;
  mixed: boolean;
  disabled?: boolean;
  label: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  // Set synchronously in commit so the DOM never paints unchecked before indeterminate or races MutationObserver.
  useLayoutEffect(() => {
    if (ref.current) ref.current.indeterminate = mixed;
  }, [mixed]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={mixed ? false : checked}
      aria-checked={mixed ? 'mixed' : undefined}
      disabled={disabled}
      onChange={onChange}
      aria-label={label}
      className="size-4 flex-none cursor-pointer accent-accent disabled:cursor-default disabled:opacity-40"
    />
  );
}

function FolderRow({ entry, picked, open, onToggleIds }: {
  entry: Entry;
  picked: ReadonlySet<string>;
  open: () => void;
  onToggleIds: (ids: string[], allSelected: boolean) => void;
}) {
  const children = entry.children ?? [];
  const allNotebooks = notebooks(children);
  const n = allNotebooks.length;
  const selectedCount = allNotebooks.filter((nb) => picked.has(nb.id)).length;
  const allSelected = n > 0 && selectedCount === n;
  const partial = selectedCount > 0 && selectedCount < n;
  const { failed, changed, ingesting } = stateCounts(children);
  return (
    <li className={`flex items-center transition-colors ${allSelected || partial ? 'bg-soft/40' : ''}`}>
      <div className="flex items-center pl-3.5 sm:pl-4">
        <TriStateCheckbox
          checked={allSelected}
          mixed={partial}
          disabled={n === 0}
          label={`Select folder ${entry.name}`}
          onChange={() => onToggleIds(allNotebooks.map((nb) => nb.id), allSelected)}
        />
      </div>
      <button
        type="button"
        onClick={open}
        className="focus-ring flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent py-2.5 pr-3.5 pl-3 text-left text-ink hover:bg-soft sm:pr-4"
      >
        <span aria-hidden="true" className="grid size-8 flex-none place-items-center rounded-lg bg-soft text-ink-2">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
          </svg>
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold text-ink">{entry.name}</span>
            {failed > 0 && <Badge tone="danger" className="tabular-nums">{failed} failed</Badge>}
            {changed > 0 && <Badge tone="warning" className="tabular-nums">{changed} changed</Badge>}
            {ingesting > 0 && <Badge tone="info" className="tabular-nums">{ingesting} ingesting</Badge>}
          </span>
          <span className="block text-xs text-muted tabular-nums">Folder · {plural(n, 'notebook')}</span>
        </span>
        <span aria-hidden="true" className="text-muted">›</span>
      </button>
    </li>
  );
}

function NotebookRow({ entry, folderPath, on, busy, retrying, toggle, onRetry }: {
  entry: Entry; folderPath?: string; on: boolean; busy: boolean; retrying: boolean; toggle: () => void; onRetry: () => void;
}) {
  const badge = STATE_BADGE[entry.state ?? 'current'];
  const modified = day(entry.modified);
  const subtitle = [folderPath, modified].filter(Boolean).join(' · ');
  const linkLabel = entry.state === 'failed' || entry.state === 'ingesting' ? 'View session' : 'View transcript';
  return (
    <li className={`px-3.5 py-2.5 transition-colors sm:px-4 ${on ? 'bg-soft/60' : ''}`}>
      <div className="flex items-center gap-3">
        <label className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-3">
          <input
            type="checkbox"
            checked={on}
            onChange={toggle}
            aria-label={`Select ${entry.name}`}
            className="size-4 flex-none cursor-pointer accent-accent"
          />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2">
              <span className="truncate text-[14px] font-medium text-ink">{entry.name}</span>
              {badge && <Badge tone={badge.tone}>{badge.label}</Badge>}
            </span>
            {subtitle && <span className="block text-xs text-muted tabular-nums">{subtitle}</span>}
          </span>
        </label>
        {entry.state !== 'new' && (
          <a
            href={`#/s/${encodeURIComponent(`remarkable:${entry.id}`)}`}
            className="focus-ring inline-flex min-h-8 flex-none items-center rounded-md px-2.5 text-xs font-medium text-link no-underline hover:bg-soft hover:underline"
          >
            {linkLabel}
          </a>
        )}
      </div>
      {entry.state === 'failed' && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-danger-bg px-3 py-2 sm:ml-7">
          <p className="m-0 min-w-0 flex-1 text-xs break-words text-danger">
            {entry.error || 'Ingest failed.'}
          </p>
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            aria-label={retrying ? `Retrying ${entry.name}` : `Retry ${entry.name}`}
            onClick={onRetry}
            className="flex-none"
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </Button>
        </div>
      )}
    </li>
  );
}

function Crumbs({ path, go, hasNotebooks, allSelected, onToggleAll }: {
  path: Entry[]; go: (depth: number) => void; hasNotebooks: boolean; allSelected: boolean; onToggleAll: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-1">
      <nav aria-label="Folder" className="flex flex-wrap items-center gap-x-1 text-[13px]">
        {[{ id: '', name: 'My files' }, ...path].map((e, i, all) => (
          <span key={e.id} className="flex items-center gap-1">
            {i > 0 && <span aria-hidden="true" className="text-muted">/</span>}
            {i === all.length - 1 ? (
              <span aria-current="page" className="inline-flex min-h-8 items-center px-1 font-semibold text-ink">{e.name}</span>
            ) : (
              <button
                type="button"
                onClick={() => go(i)}
                className="focus-ring inline-flex min-h-8 min-w-8 cursor-pointer items-center rounded-md border-0 bg-transparent px-2 py-1 text-ink-2 hover:bg-soft hover:text-ink"
              >
                {e.name}
              </button>
            )}
          </span>
        ))}
      </nav>
      {hasNotebooks && (
        <Button size="sm" variant="ghost" onClick={onToggleAll}>
          {allSelected ? 'Clear folder' : 'Select folder'}
        </Button>
      )}
    </div>
  );
}

function AttentionList({ items, picked, busy, retryingId, onToggle, onToggleIds, onRetry }: {
  items: AttentionItem[];
  picked: ReadonlySet<string>;
  busy: boolean;
  retryingId: string | null;
  onToggle: (id: string) => void;
  onToggleIds: (ids: string[], allSelected: boolean) => void;
  onRetry: (id: string) => void;
}) {
  if (items.length === 0) {
    return (
      <EmptyState
        title="Everything is up to date"
        detail="No failed, changed, or ingesting notebooks across your folders."
      />
    );
  }
  const ids = items.map((i) => i.entry.id);
  const allSelected = ids.every((id) => picked.has(id));
  return (
    <>
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="text-[13px] text-muted tabular-nums">
          {`${plural(items.length, 'notebook')} across all folders`}
        </span>
        <Button size="sm" variant="ghost" onClick={() => onToggleIds(ids, allSelected)}>
          {allSelected ? 'Clear attention items' : 'Select all needing attention'}
        </Button>
      </div>
      <ListCard>
        {items.map(({ entry, folderPath }) => (
          <NotebookRow
            key={entry.id}
            entry={entry}
            folderPath={folderPath}
            on={picked.has(entry.id)}
            busy={busy}
            retrying={retryingId === entry.id}
            toggle={() => onToggle(entry.id)}
            onRetry={() => onRetry(entry.id)}
          />
        ))}
      </ListCard>
    </>
  );
}

const treeError = (e: unknown) => ((e as Error).message === 'no such app' ? 'reMarkable is not connected.' : (e as Error).message);

function useTree() {
  const [tree, setTree] = useState<Entry[]>();
  const [error, setError] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const apply = useCallback((t: Entry[], preselect: boolean) => {
    setTree(t);
    setError('');
    if (preselect) setPicked(new Set(notebooks(t).filter((n) => n.state === 'changed').map((n) => n.id)));
  }, []);
  useEffect(() => {
    let live = true;
    void documentTree().then(
      (t) => live && apply(t, true),
      (e: unknown) => live && setError(treeError(e)),
    );
    return () => {
      live = false;
    };
  }, [apply]);
  const reload = useCallback(async () => {
    try {
      apply(await documentTree(), false);
    } catch (e) {
      setError(treeError(e));
    }
  }, [apply]);
  return { tree, error, picked, setPicked, reload };
}

function subtitleOf(tree: Entry[]): string {
  const { changed, failed, ingesting, fresh } = stateCounts(tree);
  const parts = [
    failed && `${failed} failed`,
    changed && `${changed} changed`,
    ingesting && `${ingesting} ingesting`,
    fresh && `${fresh} new`,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Everything is up to date';
}

function attentionBadgeTone(tree: Entry[]): BadgeTone {
  const { failed, changed } = stateCounts(tree);
  if (failed > 0) return 'danger';
  if (changed > 0) return 'warning';
  return 'info';
}

function FolderBrowser({ here, path, picked, busy, retryingId, onGo, onOpenFolder, onToggle, onToggleIds, onRetry }: {
  here: Entry[];
  path: Entry[];
  picked: ReadonlySet<string>;
  busy: boolean;
  retryingId: string | null;
  onGo: (depth: number) => void;
  onOpenFolder: (entry: Entry) => void;
  onToggle: (id: string) => void;
  onToggleIds: (ids: string[], allSelected: boolean) => void;
  onRetry: (id: string) => void;
}) {
  const hereNotebooks = notebooks(here);
  const allHereSelected = hereNotebooks.length > 0 && hereNotebooks.every((e) => picked.has(e.id));
  return (
    <>
      <Crumbs
        path={path}
        go={onGo}
        hasNotebooks={hereNotebooks.length > 0}
        allSelected={allHereSelected}
        onToggleAll={() => onToggleIds(hereNotebooks.map((n) => n.id), allHereSelected)}
      />
      {here.length === 0 ? (
        <EmptyState title="Nothing in this folder." />
      ) : (
        <ListCard>
          {[...here]
            .sort((a, b) => Number(b.folder) - Number(a.folder))
            .map((e) => (e.folder
              ? <FolderRow key={e.id} entry={e} picked={picked} open={() => onOpenFolder(e)} onToggleIds={onToggleIds} />
              : (
                <NotebookRow
                  key={e.id}
                  entry={e}
                  on={picked.has(e.id)}
                  busy={busy}
                  retrying={retryingId === e.id}
                  toggle={() => onToggle(e.id)}
                  onRetry={() => onRetry(e.id)}
                />
              )))}
        </ListCard>
      )}
    </>
  );
}

function RemarkableContent({
  tree,
  view,
  path,
  here,
  attentionItems,
  picked,
  busy,
  retryingId,
  onView,
  onSetPathIds,
  onToggle,
  onToggleIds,
  onRetry,
}: {
  tree: Entry[];
  view: ViewMode;
  path: Entry[];
  here: Entry[];
  attentionItems: AttentionItem[];
  picked: ReadonlySet<string>;
  busy: boolean;
  retryingId: string | null;
  onView: (v: ViewMode) => void;
  onSetPathIds: (fn: string[] | ((prev: string[]) => string[])) => void;
  onToggle: (id: string) => void;
  onToggleIds: (ids: string[], allSelected: boolean) => void;
  onRetry: (id: string) => void;
}) {
  return (
    <>
      <TabBar
        label="reMarkable views"
        value={view}
        onChange={onView}
        options={[
          ['folders', 'All folders'],
          [
            'attention',
            <>
              <span>Needs attention</span>
              {attentionItems.length > 0 && (
                <Badge tone={attentionBadgeTone(tree)} className="tabular-nums">{attentionItems.length}</Badge>
              )}
            </>,
          ],
        ]}
      />
      {view === 'attention' ? (
        <AttentionList
          items={attentionItems}
          picked={picked}
          busy={busy}
          retryingId={retryingId}
          onToggle={onToggle}
          onToggleIds={onToggleIds}
          onRetry={onRetry}
        />
      ) : (
        <div className="flex flex-col gap-3 lg:grid lg:grid-cols-[240px_minmax(0,1fr)] lg:items-start lg:gap-5">
          <aside className="hidden lg:sticky lg:top-6 lg:block">
            <FolderTreeSidebar tree={tree} activeId={path.at(-1)?.id ?? null} onSelect={(ids) => onSetPathIds(ids)} />
          </aside>
          <section aria-label="Folder contents" className="flex min-w-0 flex-col gap-3">
            <FolderBrowser
              here={here}
              path={path}
              picked={picked}
              busy={busy}
              retryingId={retryingId}
              onGo={(depth) => onSetPathIds((prev) => prev.slice(0, depth))}
              onOpenFolder={(entry) => onSetPathIds((prev) => [...prev, entry.id])}
              onToggle={onToggle}
              onToggleIds={onToggleIds}
              onRetry={onRetry}
            />
          </section>
        </div>
      )}
    </>
  );
}

export function Remarkable(_props: { rows: Row[] | undefined }) {
  const { tree, error, picked, setPicked, reload } = useTree();
  const [view, setView] = useState<ViewMode>('folders');
  const [pathIds, setPathIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [failure, setFailure] = useState('');
  const path = tree ? resolvePath(tree, pathIds) : [];
  const here = tree ? walk(tree, path) : [];
  const attentionItems = tree ? collectAttention(tree) : [];
  const ingesting = tree ? stateCounts(tree).ingesting > 0 : false;

  useEffect(() => {
    if (!ingesting) return;
    const t = setInterval(() => void reload(), 4000);
    return () => clearInterval(t);
  }, [ingesting, reload]);

  const toggle = (id: string) => setPicked((s) => {
    const next = new Set(s);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const toggleIds = (ids: string[], allSelected: boolean) => setPicked((s) => {
    const next = new Set(s);
    for (const id of ids) {
      if (allSelected) next.delete(id);
      else next.add(id);
    }
    return next;
  });

  const runIngest = async (ids: string[], onSuccess: () => void, retryId: string | null = null) => {
    setBusy(true);
    setRetryingId(retryId);
    setFailure('');
    try {
      await ingest(ids);
      onSuccess();
      await reload();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setRetryingId(null);
    }
  };

  const start = () => runIngest([...picked], () => setPicked(new Set()));
  const retry = (id: string) =>
    runIngest([id], () => setPicked((s) => {
      const next = new Set(s);
      next.delete(id);
      return next;
    }), id);

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 px-3 pt-3 pb-28 sm:px-4 lg:max-w-5xl lg:pt-8">
      <PageHeader
        title="reMarkable"
        lead={tree ? <span className="tabular-nums">{subtitleOf(tree)}</span> : 'Notebooks'}
        actions={
          <IconButton label="Refresh" title="Refresh" size="sm" onClick={() => void reload()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5" />
            </svg>
          </IconButton>
        }
      />
      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">{error}</p>}
      {failure && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">Ingest failed: {failure}</p>}
      {!tree && !error && <p className="m-0 px-1 text-sm text-muted">Loading notebooks…</p>}
      {tree && (
        <RemarkableContent
          tree={tree}
          view={view}
          path={path}
          here={here}
          attentionItems={attentionItems}
          picked={picked}
          busy={busy}
          retryingId={retryingId}
          onView={setView}
          onSetPathIds={setPathIds}
          onToggle={toggle}
          onToggleIds={toggleIds}
          onRetry={(id) => void retry(id)}
        />
      )}
      {picked.size > 0 && (
        <div className="fixed inset-x-3 bottom-[calc(64px+var(--safe-b))] z-20 mx-auto flex max-w-3xl items-center gap-2 rounded-xl border border-line-strong bg-surface py-2 pr-2.5 pl-4 shadow-float lg:right-3 lg:bottom-4 lg:left-[calc(18rem+0.75rem)] lg:max-w-5xl">
          <span className="text-[13.5px] font-medium tabular-nums text-ink">{picked.size} selected</span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPicked(new Set())} className="ml-auto">
            Clear
          </Button>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void start()}>
            {busy ? 'Ingesting…' : `Ingest ${plural(picked.size, 'notebook')}`}
          </Button>
        </div>
      )}
    </div>
  );
}
