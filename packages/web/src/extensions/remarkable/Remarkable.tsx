import { useCallback, useEffect, useState } from 'react';
import type { Row } from '../../sessions.ts';
import { Badge, Button, EmptyState, IconButton, ListCard, PageHeader, type BadgeTone } from '../../ui/index.ts';
import { documentTree, ingest, notebooks, stateCounts, type Entry, type State } from './api.ts';

const STATE_BADGE: Partial<Record<State, { label: string; tone: BadgeTone }>> = {
  changed: { label: 'Changed', tone: 'warning' },
  new: { label: 'New', tone: 'success' },
  failed: { label: 'Ingest failed', tone: 'danger' },
  ingesting: { label: 'Ingesting', tone: 'info' },
};

const day = (iso: string) => (iso ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(iso)) : '');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const walk = (tree: Entry[], path: Entry[]): Entry[] => (path.length ? (path[path.length - 1]!.children ?? []) : tree);

function FolderRow({ entry, open }: { entry: Entry; open: () => void }) {
  const children = entry.children ?? [];
  const n = notebooks(children).length;
  const { failed, changed, ingesting } = stateCounts(children);
  return (
    <li>
      <button
        type="button"
        onClick={open}
        className="focus-ring flex min-h-12 w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-3.5 py-2.5 text-left text-ink hover:bg-soft sm:px-4"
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

function NotebookRow({ entry, on, busy, retrying, toggle, onRetry }: {
  entry: Entry; on: boolean; busy: boolean; retrying: boolean; toggle: () => void; onRetry: () => void;
}) {
  const badge = STATE_BADGE[entry.state ?? 'current'];
  const modified = day(entry.modified);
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
            {modified && <span className="block text-xs text-muted tabular-nums">{modified}</span>}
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

export function Remarkable(_props: { rows: Row[] | undefined }) {
  const { tree, error, picked, setPicked, reload } = useTree();
  const [path, setPath] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [failure, setFailure] = useState('');
  const here = tree ? walk(tree, path) : [];
  const hereNotebooks = notebooks(here);
  const allHereSelected = hereNotebooks.length > 0 && hereNotebooks.every((e) => picked.has(e.id));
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

  const toggleFolder = () => setPicked((s) => {
    const next = new Set(s);
    for (const n of hereNotebooks) {
      if (allHereSelected) next.delete(n.id);
      else next.add(n.id);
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
    <div className="mx-auto flex max-w-3xl flex-col gap-4 px-3 pt-3 pb-28 sm:px-4 lg:pt-8">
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
        <>
          <Crumbs
            path={path}
            go={(depth) => setPath(path.slice(0, depth))}
            hasNotebooks={hereNotebooks.length > 0}
            allSelected={allHereSelected}
            onToggleAll={toggleFolder}
          />
          {here.length === 0 ? (
            <EmptyState title="Nothing in this folder." />
          ) : (
            <ListCard>
              {[...here]
                .sort((a, b) => Number(b.folder) - Number(a.folder))
                .map((e) => (e.folder
                  ? <FolderRow key={e.id} entry={e} open={() => setPath([...path, e])} />
                  : (
                    <NotebookRow
                      key={e.id}
                      entry={e}
                      on={picked.has(e.id)}
                      busy={busy}
                      retrying={retryingId === e.id}
                      toggle={() => toggle(e.id)}
                      onRetry={() => void retry(e.id)}
                    />
                  )))}
            </ListCard>
          )}
        </>
      )}
      {picked.size > 0 && (
        <div className="fixed inset-x-3 bottom-[calc(64px+var(--safe-b))] z-20 mx-auto flex max-w-3xl items-center gap-2 rounded-xl border border-line-strong bg-surface py-2 pr-2.5 pl-4 shadow-float lg:right-3 lg:bottom-4 lg:left-[calc(18rem+0.75rem)]">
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
