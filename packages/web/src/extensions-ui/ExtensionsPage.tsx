import { useCallback, useEffect, useMemo, useState, type SubmitEvent } from 'react';
import { Badge, Button, Card, EmptyState, Field, PageHeader, Section, Segmented, type BadgeTone } from '../ui/index.ts';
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

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const EMPTY_NODES: ExtensionNode[] = [];

function formatCapabilities(node: ExtensionNode): string {
  const caps = [node.hasApp && 'app', node.hasSession && 'session', node.hasWorkflows && 'workflows', node.deployment && 'deployment'].filter(Boolean);
  return caps.length ? caps.join(', ') : 'none';
}

function InspectorActions({
  node,
  busy,
  onLoad,
  onUnload,
  onRemove,
}: {
  node: ExtensionNode;
  busy: boolean;
  onLoad: (name: string) => void;
  onUnload: (name: string, cascade: boolean) => void;
  onRemove: (name: string) => void;
}) {
  const loadLabel = node.missingDeps.length
    ? `Load (+${node.missingDeps.length} dep${node.missingDeps.length === 1 ? '' : 's'})`
    : 'Load';
  return (
    <div className="flex flex-wrap items-center gap-2">
      {node.hasApp && node.state !== 'loaded' && (
        <Button variant="primary" size="sm" disabled={busy} onClick={() => onLoad(node.name)}>{loadLabel}</Button>
      )}
      {node.hasApp && node.state === 'loaded' && node.blockedBy.length === 0 && (
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => onUnload(node.name, false)}>Unload</Button>
      )}
      {node.hasApp && node.state === 'loaded' && node.blockedBy.length > 0 && (
        <Button variant="danger" size="sm" disabled={busy} onClick={() => onUnload(node.name, true)}>
          Cascade unload ({node.blockedBy.length + 1})
        </Button>
      )}
      {node.source === 'downloaded' && (
        <Button variant="danger" size="sm" disabled={busy} onClick={() => onRemove(node.name)}>Remove</Button>
      )}
    </div>
  );
}

function ExtensionInspector({
  node,
  busy,
  onLoad,
  onUnload,
  onRemove,
  onSelect,
}: {
  node: ExtensionNode;
  busy: boolean;
  onLoad: (name: string) => void;
  onUnload: (name: string, cascade: boolean) => void;
  onRemove: (name: string) => void;
  onSelect: (name: string) => void;
}) {
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="m-0 font-mono text-base font-semibold text-ink">{node.name}</h3>
          <Badge tone={STATE_TONE[node.state]}>{node.state}</Badge>
          <Badge tone="neutral">{node.source}</Badge>
          {node.version && <span className="font-mono text-xs text-muted">v{node.version}</span>}
          {node.trust && <Badge tone="neutral">{node.trust}</Badge>}
        </div>
        <InspectorActions node={node} busy={busy} onLoad={onLoad} onUnload={onUnload} onRemove={onRemove} />
      </div>

      {node.error && <p role="alert" className="m-0 rounded-lg bg-danger-bg px-3 py-2 font-mono text-xs text-danger">{node.error}</p>}
      {node.blockedBy.length > 0 && (
        <p className="m-0 text-xs text-warn">
          Required by currently loaded: {node.blockedBy.join(', ')}. Unloading will also stop them.
        </p>
      )}
      {node.spec && <p className="m-0 font-mono text-xs text-muted">Package: {node.spec}</p>}

      <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
        <DepRow label="Requires" items={[...node.requires, ...node.peers]} onSelect={onSelect} />
        <DepRow label="Optional" items={node.optional} onSelect={onSelect} />
        <DepRow label="Dependents" items={node.dependents} onSelect={onSelect} />
        <div>
          <span className="font-medium text-muted">Capabilities: </span>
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

function DepRow({ label, items, onSelect }: { label: string; items: readonly string[]; onSelect: (name: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="font-medium text-muted">{label}:</span>
      {items.length === 0 ? (
        <span className="text-muted">none</span>
      ) : (
        items.map((dep) => (
          <button
            key={dep}
            type="button"
            onClick={() => onSelect(dep)}
            className="cursor-pointer rounded bg-soft px-1.5 py-0.5 font-mono text-[11px] text-link border-0 hover:underline"
          >
            {dep}
          </button>
        ))
      )}
    </div>
  );
}

export function ExtensionsPage() {
  const [data, setData] = useState<ExtensionGraphResponse>();
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [showDownload, setShowDownload] = useState(false);
  const [spec, setSpec] = useState('');
  const [loadOnInstall, setLoadOnInstall] = useState(true);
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

  const runAction = async (label: string, fn: () => Promise<ExtensionGraphResponse>) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await fn();
      setData(next);
      setNotice(label);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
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
  const filtered = useMemo(() => nodes.filter((n) => {
    if (filter === 'loaded') return n.state === 'loaded';
    if (filter === 'unloaded') return n.state === 'unloaded';
    if (filter === 'downloaded') return n.source === 'downloaded';
    return true;
  }), [nodes, filter]);

  const selectedNode = nodes.find((n) => n.name === selected) ?? null;
  const loadedCount = nodes.filter((n) => n.state === 'loaded').length;
  const downloadedCount = nodes.filter((n) => n.source === 'downloaded').length;

  return (
    <div className="mx-auto flex w-full max-w-[980px] flex-col gap-5 px-4 pt-4 pb-12 sm:px-6 lg:pt-8">
      <PageHeader
        title="Extensions"
        lead={data ? `${loadedCount} of ${nodes.length} loaded · ${downloadedCount} downloaded` : 'Plugin dependency graph and runtime lifecycle'}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void refresh()}>Refresh</Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => setShowDownload((v) => !v)}>
              {showDownload ? 'Close' : 'Download extension'}
            </Button>
          </div>
        }
      />

      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">{error}</p>}
      {notice && <p role="status" className="m-0 rounded-xl bg-success-bg px-3.5 py-2.5 text-sm text-success">{notice}</p>}

      {showDownload && (
        <Card className="p-4">
          <form onSubmit={(ev) => void onInstall(ev)} className="flex flex-col gap-3">
            <Field
              label="Package specifier"
              hint="npm package (e.g. @scope/quack-ext@1.0.0), tarball URL, or github:owner/repo"
              type="text"
              value={spec}
              onChange={(e) => setSpec(e.target.value)}
              placeholder="@scope/quack-plugin@1.0.0"
              className="w-full font-mono"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs text-ink-2">
                <input type="checkbox" checked={loadOnInstall} onChange={(e) => setLoadOnInstall(e.target.checked)} />
                Load extension immediately after download
              </label>
              <Button type="submit" variant="primary" size="sm" disabled={busy || !spec.trim()}>
                {busy ? 'Downloading…' : 'Download'}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {nodes.length > 0 && (
        <Section
          title="Dependency graph"
          label="Extension dependency graph"
          action={<span className="text-xs text-muted">Solid: requires / peers · Dashed: optional · Click any node to inspect</span>}
        >
          <ExtensionGraph nodes={nodes} edges={data?.edges ?? []} selected={selected} onSelect={setSelected} />
        </Section>
      )}

      {selectedNode && (
        <ExtensionInspector
          node={selectedNode}
          busy={busy}
          onLoad={(name) => void runAction(`Loaded ${name}`, () => loadExtension(name, true))}
          onUnload={(name, cascade) => void runAction(`Unloaded ${name}`, () => unloadExtension(name, cascade))}
          onRemove={(name) => void runAction(`Removed ${name}`, () => removeExtension(name, true))}
          onSelect={setSelected}
        />
      )}

      <Section
        title="Installed extensions"
        label="Installed extensions"
        action={<Segmented label="Filter extensions" value={filter} onChange={setFilter} options={FILTER_OPTIONS} />}
      >
        {filtered.length === 0 ? (
          <EmptyState title="No matching extensions" detail="Switch filters or download an external extension package." />
        ) : (
          <div className="flex flex-col gap-2">
            {filtered.map((n) => (
              <Card
                key={n.name}
                className={`flex flex-wrap items-center justify-between gap-3 p-3.5 ${selected === n.name ? 'border-link' : ''}`}
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelected(n.name)}
                      className="cursor-pointer border-0 bg-transparent p-0 font-mono text-sm font-semibold text-ink hover:underline"
                    >
                      {n.name}
                    </button>
                    <Badge tone={STATE_TONE[n.state]}>{n.state}</Badge>
                    {n.source === 'downloaded' && <Badge tone="neutral">downloaded</Badge>}
                  </div>
                  <span className="text-xs text-muted">
                    {n.requires.length + n.peers.length > 0 ? `requires: ${[...n.requires, ...n.peers].join(', ')}` : 'no hard dependencies'}
                    {n.optional.length > 0 ? ` · optional: ${n.optional.join(', ')}` : ''}
                    {n.dependents.length > 0 ? ` · used by: ${n.dependents.join(', ')}` : ''}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {n.hasApp && n.state !== 'loaded' && (
                    <Button variant="primary" size="sm" disabled={busy} onClick={() => void runAction(`Loaded ${n.name}`, () => loadExtension(n.name, true))}>
                      Load
                    </Button>
                  )}
                  {n.hasApp && n.state === 'loaded' && (
                    <Button
                      variant={n.blockedBy.length ? 'danger' : 'secondary'}
                      size="sm"
                      disabled={busy}
                      onClick={() => void runAction(`Unloaded ${n.name}`, () => unloadExtension(n.name, n.blockedBy.length > 0))}
                    >
                      {n.blockedBy.length ? `Unload (+${n.blockedBy.length})` : 'Unload'}
                    </Button>
                  )}
                  {n.source === 'downloaded' && (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void runAction(`Removed ${n.name}`, () => removeExtension(n.name, true))}>
                      Remove
                    </Button>
                  )}
                </div>
              </Card>
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}
