import { useCallback, useEffect, useMemo, useState, type SubmitEvent } from 'react';
import { Dialog } from '../Dialog.tsx';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  FilterButton,
  IconButton,
  ListCard,
  PageHeader,
  Section,
  Segmented,
  type BadgeTone,
} from '../ui/index.ts';
import {
  getExtensionsGraph,
  installExtension,
  loadExtension,
  removeExtension,
  unloadExtension,
  type ExtensionGraphResponse,
  type ExtensionNode,
} from './api.ts';
import { ExtensionGraph } from './ExtensionGraph.tsx';

type Filter = 'all' | 'loaded' | 'unloaded' | 'downloaded';

const FILTER_OPTIONS: ReadonlyArray<readonly [Filter, string]> = [
  ['all', 'All'],
  ['loaded', 'Loaded'],
  ['unloaded', 'Unloaded'],
  ['downloaded', 'Downloaded'],
];

const STATE_TONE: Record<ExtensionNode['state'], BadgeTone> = {
  loaded: 'success',
  unloaded: 'neutral',
  error: 'danger',
};

const DOT_CLS: Record<ExtensionNode['state'], string> = {
  loaded: 'bg-success',
  unloaded: 'bg-muted/50',
  error: 'bg-danger',
};

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const EMPTY_NODES: ExtensionNode[] = [];

function formatCapabilities(node: ExtensionNode): string {
  const caps = [node.hasApp && 'app', node.hasSession && 'session', node.hasWorkflows && 'workflows', node.deployment && 'deployment'].filter(Boolean);
  return caps.length ? caps.join(', ') : 'none';
}

const hardDeps = (node: ExtensionNode): string[] => [...new Set([...node.requires, ...node.peers])];

function DepChips({ node, onSelect }: { node: ExtensionNode; onSelect: (name: string) => void }) {
  const hard = hardDeps(node);
  if (!hard.length && !node.optional.length && !node.dependents.length) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      {hard.map((dep) => (
        <button
          key={`req-${dep}`}
          type="button"
          title={`Requires ${dep}`}
          onClick={() => onSelect(dep)}
          className="focus-ring cursor-pointer rounded border border-line bg-soft px-1.5 py-0.5 font-mono text-[11px] leading-tight text-ink-2 hover:border-line-strong hover:text-ink"
        >
          → {dep}
        </button>
      ))}
      {node.optional.map((dep) => (
        <button
          key={`opt-${dep}`}
          type="button"
          title={`Optional: ${dep}`}
          onClick={() => onSelect(dep)}
          className="focus-ring cursor-pointer rounded border border-dashed border-line bg-transparent px-1.5 py-0.5 font-mono text-[11px] leading-tight text-muted hover:border-line-strong hover:text-ink"
        >
          ┄ {dep}
        </button>
      ))}
      {node.dependents.map((dep) => (
        <button
          key={`by-${dep}`}
          type="button"
          title={`Used by ${dep}`}
          onClick={() => onSelect(dep)}
          className="focus-ring cursor-pointer rounded border border-transparent bg-soft/70 px-1.5 py-0.5 font-mono text-[11px] leading-tight text-muted hover:text-ink"
        >
          ← {dep}
        </button>
      ))}
    </div>
  );
}

function UnloadConfirmDialog({
  node,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  node: ExtensionNode;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const count = node.blockedBy.length;
  const total = count + 1;
  return (
    <Dialog
      labelledBy="unload-dialog-title"
      onClose={() => { if (!busy) onCancel(); }}
      className="fixed top-1/2 left-1/2 z-50 flex w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-float"
    >
      <h3 id="unload-dialog-title" className="m-0 text-[15px] font-semibold text-ink">
        Unload “{node.name}”?
      </h3>
      <p className="m-0 text-[13px] leading-relaxed text-ink-2">
        {count} loaded {count === 1 ? 'extension requires' : 'extensions require'} it:{' '}
        <span className="font-mono text-ink">{node.blockedBy.join(', ')}</span>. Unloading stops{' '}
        {count === 1 ? 'both' : `all ${total}`}. Settings are kept.
      </p>
      {error && <p role="alert" className="m-0 rounded-lg bg-danger-bg px-3 py-2 text-xs text-danger">{error}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <Button size="sm" data-autofocus disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button size="sm" variant="danger" disabled={busy} onClick={onConfirm}>
          {busy ? 'Unloading…' : `Unload ${total} extensions`}
        </Button>
      </div>
    </Dialog>
  );
}

function RowActions({
  node,
  busy,
  onLoad,
  onRequestUnload,
  onRemove,
}: {
  node: ExtensionNode;
  busy: boolean;
  onLoad: (name: string) => void;
  onRequestUnload: (node: ExtensionNode) => void;
  onRemove: (name: string) => void;
}) {
  return (
    <div className="flex flex-none items-center gap-1">
      {node.hasApp && node.state !== 'loaded' && (
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => onLoad(node.name)} className="min-h-8 px-2.5 text-xs">
          {node.missingDeps.length ? `Load (+${node.missingDeps.length})` : 'Load'}
        </Button>
      )}
      {node.hasApp && node.state === 'loaded' && (
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => onRequestUnload(node)}
          className="min-h-8 px-2 text-xs text-muted hover:text-ink"
        >
          Unload
        </Button>
      )}
      {node.source === 'downloaded' && (
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => onRemove(node.name)}
          className="min-h-8 px-2 text-xs text-muted hover:text-danger"
        >
          Remove
        </Button>
      )}
    </div>
  );
}

function DepRow({ label, items, onSelect }: { label: string; items: readonly string[]; onSelect: (name: string) => void }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="font-medium text-muted">{label}:</span>
      {items.map((dep) => (
        <button
          key={dep}
          type="button"
          onClick={() => onSelect(dep)}
          className="cursor-pointer rounded border-0 bg-soft px-1.5 py-0.5 font-mono text-[11px] text-link hover:underline"
        >
          {dep}
        </button>
      ))}
    </div>
  );
}

function ExtensionInspector({
  node,
  busy,
  onLoad,
  onRequestUnload,
  onRemove,
  onSelect,
  onClose,
}: {
  node: ExtensionNode;
  busy: boolean;
  onLoad: (name: string) => void;
  onRequestUnload: (node: ExtensionNode) => void;
  onRemove: (name: string) => void;
  onSelect: (name: string) => void;
  onClose: () => void;
}) {
  const hard = hardDeps(node);
  return (
    <Card className="flex flex-col gap-2.5 p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 font-mono text-[15px] font-semibold text-ink">{node.name}</h3>
            <Badge tone={STATE_TONE[node.state]}>{node.state}</Badge>
            {node.source === 'downloaded' && <Badge tone="neutral">downloaded</Badge>}
            {node.version && <span className="font-mono text-xs text-muted">v{node.version}</span>}
            {node.trust && <span className="text-[11px] text-muted">{node.trust}</span>}
          </div>
          {node.description && <p className="m-0 mt-1 text-[13px] text-ink-2">{node.description}</p>}
        </div>
        <div className="flex flex-none items-center gap-1">
          <RowActions node={node} busy={busy} onLoad={onLoad} onRequestUnload={onRequestUnload} onRemove={onRemove} />
          <IconButton label="Close inspector" size="sm" onClick={onClose}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </IconButton>
        </div>
      </div>

      {node.error && <p role="alert" className="m-0 rounded-lg bg-danger-bg px-3 py-2 font-mono text-xs text-danger">{node.error}</p>}
      {node.blockedBy.length > 0 && (
        <p className="m-0 text-xs text-warning">
          Required by currently loaded: {node.blockedBy.join(', ')}.
        </p>
      )}
      {node.spec && <p className="m-0 font-mono text-xs text-muted">Package: {node.spec}</p>}

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
        <DepRow label="Requires" items={hard} onSelect={onSelect} />
        <DepRow label="Optional" items={node.optional} onSelect={onSelect} />
        <DepRow label="Used by" items={node.dependents} onSelect={onSelect} />
        <div>
          <span className="font-medium text-muted">Provides: </span>
          <span className="text-ink-2">{formatCapabilities(node)}</span>
        </div>
      </div>

      {node.emits.length > 0 && (
        <p className="m-0 text-xs text-muted">
          <span className="font-medium">Emits: </span>
          <span className="font-mono">{node.emits.join(', ')}</span>
        </p>
      )}
    </Card>
  );
}

function DownloadPanel({
  spec,
  loadOnInstall,
  busy,
  onSpec,
  onLoadToggle,
  onSubmit,
}: {
  spec: string;
  loadOnInstall: boolean;
  busy: boolean;
  onSpec: (v: string) => void;
  onLoadToggle: (v: boolean) => void;
  onSubmit: (ev: SubmitEvent) => void;
}) {
  return (
    <Card className="p-4">
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <Field
          label="Package specifier"
          hint="npm package (e.g. @scope/quack-ext@1.0.0), tarball URL, or github:owner/repo"
          type="text"
          value={spec}
          onChange={(e) => onSpec(e.target.value)}
          placeholder="@scope/quack-plugin@1.0.0"
          className="w-full font-mono"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-xs text-ink-2">
            <input type="checkbox" checked={loadOnInstall} onChange={(e) => onLoadToggle(e.target.checked)} />
            Load extension immediately after download
          </label>
          <Button type="submit" variant="primary" size="sm" disabled={busy || !spec.trim()}>
            {busy ? 'Downloading…' : 'Download'}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function ExtensionRow({
  node,
  selected,
  busy,
  onSelect,
  onLoad,
  onRequestUnload,
  onRemove,
}: {
  node: ExtensionNode;
  selected: boolean;
  busy: boolean;
  onSelect: (name: string | null) => void;
  onLoad: (name: string) => void;
  onRequestUnload: (node: ExtensionNode) => void;
  onRemove: (name: string) => void;
}) {
  return (
    <li className={`flex items-start justify-between gap-3 px-3.5 py-2.5 transition-colors sm:px-4 ${selected ? 'bg-soft/65' : ''}`}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-block h-2 w-2 flex-none rounded-full ${DOT_CLS[node.state]}`} aria-hidden="true" />
          <button
            type="button"
            onClick={() => onSelect(selected ? null : node.name)}
            className="cursor-pointer border-0 bg-transparent p-0 font-mono text-[13.5px] font-semibold text-ink hover:underline"
          >
            {node.name}
          </button>
          {node.state === 'error' && <Badge tone="danger">error</Badge>}
          {node.state === 'unloaded' && <span className="text-[11px] text-muted">unloaded</span>}
          {node.source === 'downloaded' && <Badge tone="neutral">downloaded</Badge>}
        </div>
        {node.description && <p className="m-0 mt-0.5 text-xs leading-snug text-ink-2">{node.description}</p>}
        <DepChips node={node} onSelect={onSelect} />
      </div>
      <RowActions node={node} busy={busy} onLoad={onLoad} onRequestUnload={onRequestUnload} onRemove={onRemove} />
    </li>
  );
}

function InstalledSection({
  filtered,
  filter,
  filterOpen,
  query,
  selected,
  busy,
  onFilter,
  onToggleFilter,
  onQuery,
  onSelect,
  onLoad,
  onRequestUnload,
  onRemove,
}: {
  filtered: readonly ExtensionNode[];
  filter: Filter;
  filterOpen: boolean;
  query: string;
  selected: string | null;
  busy: boolean;
  onFilter: (f: Filter) => void;
  onToggleFilter: () => void;
  onQuery: (q: string) => void;
  onSelect: (name: string | null) => void;
  onLoad: (name: string) => void;
  onRequestUnload: (node: ExtensionNode) => void;
  onRemove: (name: string) => void;
}) {
  return (
    <Section title="Installed" label="Installed extensions">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <Segmented label="Filter extensions" value={filter} onChange={onFilter} options={FILTER_OPTIONS} />
        <FilterButton open={filterOpen} activeCount={query.trim() ? 1 : 0} label="Search extensions" onToggle={onToggleFilter} />
      </div>

      {filterOpen && (
        <div className="mb-2.5 flex items-center gap-2">
          <input
            type="search"
            aria-label="Search extensions"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            placeholder="Filter by name, description, or dependency…"
            className="focus-ring min-h-9 w-full rounded-[10px] border border-line bg-surface px-3 text-[13px] text-ink placeholder:text-muted"
          />
          {query && <Button size="sm" variant="ghost" onClick={() => onQuery('')}>Clear</Button>}
        </div>
      )}

      {filtered.length === 0 ? (
        <EmptyState title="No matching extensions" detail="Adjust filters or download an external extension package." />
      ) : (
        <ListCard>
          {filtered.map((n) => (
            <ExtensionRow
              key={n.name}
              node={n}
              selected={selected === n.name}
              busy={busy}
              onSelect={onSelect}
              onLoad={onLoad}
              onRequestUnload={onRequestUnload}
              onRemove={onRemove}
            />
          ))}
        </ListCard>
      )}
    </Section>
  );
}

function matchesFilter(node: ExtensionNode, filter: Filter, query: string): boolean {
  if (filter === 'loaded' && node.state !== 'loaded') return false;
  if (filter === 'unloaded' && node.state !== 'unloaded') return false;
  if (filter === 'downloaded' && node.source !== 'downloaded') return false;
  if (!query) return true;
  const hay = [node.name, node.description ?? '', ...node.requires, ...node.peers, ...node.optional, ...node.dependents].join(' ').toLowerCase();
  return hay.includes(query);
}

export function ExtensionsPage() {
  const [data, setData] = useState<ExtensionGraphResponse>();
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [filterOpen, setFilterOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showDownload, setShowDownload] = useState(false);
  const [spec, setSpec] = useState('');
  const [loadOnInstall, setLoadOnInstall] = useState(true);
  const [confirmUnload, setConfirmUnload] = useState<ExtensionNode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const refresh = useCallback(async () => {
    try {
      const res = await getExtensionsGraph();
      setData(res);
      setError('');
    } catch (err) {
      setError(errMsg(err));
    }
  }, []);

  useEffect(() => {
    let active = true;
    void getExtensionsGraph().then(
      (res) => { if (active) { setData(res); setError(''); } },
      (err) => { if (active) setError(errMsg(err)); },
    );
    return () => { active = false; };
  }, []);

  const runAction = async (label: string, fn: () => Promise<ExtensionGraphResponse>): Promise<boolean> => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await fn();
      setData(next);
      setNotice(label);
      return true;
    } catch (err) {
      setError(errMsg(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const requestUnload = (node: ExtensionNode) => {
    if (node.blockedBy.length > 0) {
      setError('');
      setConfirmUnload(node);
      return;
    }
    void runAction(`Unloaded ${node.name}`, () => unloadExtension(node.name, false));
  };

  const confirmCascadeUnload = async () => {
    if (!confirmUnload) return;
    const target = confirmUnload;
    const ok = await runAction(`Unloaded ${target.name} (+${target.blockedBy.length})`, () => unloadExtension(target.name, true));
    if (ok) setConfirmUnload(null);
  };

  const onInstall = async (ev: SubmitEvent) => {
    ev.preventDefault();
    const trimmed = spec.trim();
    if (!trimmed) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await installExtension(trimmed, loadOnInstall);
      setData(res);
      setSelected(res.installed);
      setSpec('');
      setShowDownload(false);
      setNotice(`Installed ${res.installed}`);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const nodes = data?.nodes ?? EMPTY_NODES;
  const trimmedQuery = query.trim().toLowerCase();
  const filtered = useMemo(() => nodes.filter((n) => matchesFilter(n, filter, trimmedQuery)), [nodes, filter, trimmedQuery]);

  const selectedNode = nodes.find((n) => n.name === selected) ?? null;
  const loadedCount = nodes.filter((n) => n.state === 'loaded').length;
  const downloadedCount = nodes.filter((n) => n.source === 'downloaded').length;
  const lead = data
    ? `${loadedCount} of ${nodes.length} loaded${downloadedCount > 0 ? ` · ${downloadedCount} downloaded` : ''}`
    : 'Installed extensions and dependencies';

  return (
    <div className="mx-auto flex w-full max-w-[980px] flex-col gap-5 px-4 pt-4 pb-12 sm:px-6 lg:pt-8">
      <PageHeader
        title="Extensions"
        lead={<span className="tabular-nums">{lead}</span>}
        actions={
          <div className="flex items-center gap-1.5">
            <IconButton label="Refresh extensions" size="sm" disabled={busy} title="Refresh" onClick={() => void refresh()}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5" />
              </svg>
            </IconButton>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => setShowDownload((v) => !v)}>
              {showDownload ? 'Close' : 'Download extension'}
            </Button>
          </div>
        }
      />

      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">{error}</p>}
      {notice && <p role="status" className="m-0 rounded-xl bg-success-bg px-3.5 py-2.5 text-sm text-success">{notice}</p>}

      {showDownload && (
        <DownloadPanel
          spec={spec}
          loadOnInstall={loadOnInstall}
          busy={busy}
          onSpec={setSpec}
          onLoadToggle={setLoadOnInstall}
          onSubmit={(ev) => void onInstall(ev)}
        />
      )}

      {nodes.length > 0 && (
        <Section title="Dependency graph" label="Extension dependency graph">
          <ExtensionGraph nodes={nodes} edges={data?.edges ?? []} selected={selected} onSelect={setSelected} />
        </Section>
      )}

      {selectedNode && (
        <ExtensionInspector
          node={selectedNode}
          busy={busy}
          onLoad={(name) => void runAction(`Loaded ${name}`, () => loadExtension(name, true))}
          onRequestUnload={requestUnload}
          onRemove={(name) => void runAction(`Removed ${name}`, () => removeExtension(name, true))}
          onSelect={setSelected}
          onClose={() => setSelected(null)}
        />
      )}

      <InstalledSection
        filtered={filtered}
        filter={filter}
        filterOpen={filterOpen}
        query={query}
        selected={selected}
        busy={busy}
        onFilter={setFilter}
        onToggleFilter={() => setFilterOpen((v) => !v)}
        onQuery={setQuery}
        onSelect={setSelected}
        onLoad={(name) => void runAction(`Loaded ${name}`, () => loadExtension(name, true))}
        onRequestUnload={requestUnload}
        onRemove={(name) => void runAction(`Removed ${name}`, () => removeExtension(name, true))}
      />

      {confirmUnload && (
        <UnloadConfirmDialog
          node={confirmUnload}
          busy={busy}
          error={error}
          onCancel={() => setConfirmUnload(null)}
          onConfirm={() => void confirmCascadeUnload()}
        />
      )}
    </div>
  );
}
