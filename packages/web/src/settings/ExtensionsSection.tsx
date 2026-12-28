import { useEffect, useMemo, useState, type SubmitEvent } from 'react';
import { validateConfigValue } from '@quack/sdk/config-schema';
import { ConfirmDialog } from '../Dialog.tsx';
import { ExtensionGraph } from '../extensions-ui/ExtensionGraph.tsx';
import { errMsg } from '../format.ts';
import {
  ActionMenu, Alert, Button, Card, EmptyState, Field, FilterButton, FilterChip, IconTile, ListCard,
  MenuDivider, MenuItem, SearchBar, Section, Select, StatusMark, StatusStrip, SwitchRow, TabBar, Textarea, ToggleChip,
  type BadgeTone, type Mark,
} from '../ui/index.ts';
import {
  downloadExtension, getConfig, getExtensionsGraph, loadExtension, patchExtensionConfig, removeExtension,
  searchExtensions, unloadExtension,
  type ConfigFieldDef, type ConfigSnapshot, type ExtensionConfigView, type ExtensionGraphResponse,
  type ExtensionNode, type ExtensionSearchResult, type SecretWrite,
} from './api.ts';
import { SecretInput } from './SecretInput.tsx';

type SubTab = 'installed' | 'browse' | 'graph';
type InstalledFilter = 'all' | 'needs_setup' | 'loaded' | 'unloaded';

const SUBTABS: ReadonlyArray<readonly [SubTab, string]> = [['installed', 'Installed'], ['browse', 'Browse'], ['graph', 'Graph']];
const FILTERS: ReadonlyArray<readonly [InstalledFilter, string]> = [['all', 'All'], ['needs_setup', 'Needs setup'], ['loaded', 'Loaded'], ['unloaded', 'Unloaded']];
const FILTER_LABELS: Record<InstalledFilter, string> = Object.fromEntries(FILTERS) as Record<InstalledFilter, string>;
const INPUT_TYPE: Partial<Record<ConfigFieldDef['kind'], string>> = { number: 'number', url: 'url' };

type MergedExtension = {
  name: string; description: string; loaded: boolean; state: 'loaded' | 'unloaded' | 'error';
  schema: readonly ConfigFieldDef[]; values: Record<string, unknown>; secrets: ExtensionConfigView['secrets'];
  missingRequired: string[]; node?: ExtensionNode;
};

function mergeExtensions(exts: readonly ExtensionConfigView[], nodes: readonly ExtensionNode[]): MergedExtension[] {
  const nodeMap = new Map(nodes.map((n) => [n.name, n]));
  const seen = new Set(exts.map((e) => e.name));
  const merged: MergedExtension[] = exts.map((ext) => {
    const node = nodeMap.get(ext.name);
    return {
      name: ext.name, description: ext.description || node?.description || '',
      loaded: node ? node.state === 'loaded' : ext.loaded, state: node?.state ?? (ext.loaded ? 'loaded' : 'unloaded'),
      schema: ext.schema, values: ext.values, secrets: ext.secrets, missingRequired: ext.missingRequired, node,
    };
  });
  for (const node of nodes) {
    if (seen.has(node.name)) continue;
    merged.push({ name: node.name, description: node.description ?? '', loaded: node.state === 'loaded', state: node.state, schema: [], values: {}, secrets: {}, missingRequired: [], node });
  }
  return merged;
}

const scalarText = (val: unknown) => (typeof val === 'string' ? val : typeof val === 'number' || typeof val === 'boolean' ? String(val) : JSON.stringify(val));

function toInputText(def: ConfigFieldDef, val: unknown): string {
  if (val === undefined || val === null) return '';
  if (def.kind === 'string_list') return Array.isArray(val) ? val.map(scalarText).join('\n') : scalarText(val);
  if (def.kind === 'json') return typeof val === 'string' ? val : JSON.stringify(val, null, 2);
  return scalarText(val);
}

function parseFieldValue(def: ConfigFieldDef, raw: unknown): { value: unknown; error?: string } {
  if (def.kind === 'boolean') return { value: Boolean(raw) };
  const text = typeof raw === 'string' ? raw : '';
  if (!text.trim()) return { value: def.kind === 'string_list' ? [] : undefined };
  if (def.kind === 'number') {
    const num = Number(text);
    return Number.isFinite(num) ? { value: num } : { value: raw, error: `${def.label} must be a valid number` };
  }
  if (def.kind === 'string_list') return { value: text.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean) };
  if (def.kind === 'json') {
    try { return { value: JSON.parse(text) }; } catch { return { value: raw, error: `${def.label} must be valid JSON` }; }
  }
  return { value: text };
}

function initialFormDraft(ext: Pick<ExtensionConfigView, 'schema' | 'values'>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const def of ext.schema) {
    if (def.kind === 'secret') continue;
    const raw = ext.values[def.key] ?? def.default;
    out[def.key] = def.kind === 'boolean' ? Boolean(raw) : toInputText(def, raw);
  }
  return out;
}

const fieldHint = (def: ConfigFieldDef) => (!def.envVar ? def.description : def.description ? `${def.description} (${def.envVar})` : def.envVar);
const pinnedInstallSpec = (pkg: ExtensionSearchResult) => (pkg.version ? `${pkg.name}@${pkg.version}` : pkg.spec || pkg.name);
const matchesInstalledFilter = (ext: MergedExtension, filter: InstalledFilter) =>
  filter === 'needs_setup' ? ext.missingRequired.length > 0 : filter === 'loaded' ? ext.loaded : filter === 'unloaded' ? !ext.loaded : true;

function extStatus(ext: MergedExtension): { tone: BadgeTone; mark: Mark; label: string } {
  if (ext.state === 'error') return { tone: 'danger', mark: 'bad', label: 'Error' };
  if (ext.missingRequired.length > 0) return { tone: 'warning', mark: 'need', label: 'Needs setup' };
  if (ext.loaded) return { tone: 'accent', mark: 'ok', label: 'Loaded' };
  return { tone: 'neutral', mark: 'draft', label: 'Unloaded' };
}

function ExtensionIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2L3 7l9 5 9-5-9-5z" />
      <path d="M3 17l9 5 9-5" />
      <path d="M3 12l9 5 9-5" />
    </svg>
  );
}

function NonSecretControl({ def, value, onChange }: { def: ConfigFieldDef; value: unknown; onChange: (next: unknown) => void }) {
  const label = def.required ? `${def.label} *` : def.label;
  const hint = fieldHint(def);
  const strVal = typeof value === 'string' ? value : '';
  if (def.kind === 'boolean') {
    return <SwitchRow label={label} hint={hint} checked={Boolean(value)} onChange={onChange} />;
  }
  if (def.kind === 'select') {
    return (
      <Select label={label} hint={hint} value={strVal} onChange={(e) => onChange(e.target.value)} className="w-full">
        {!def.required && <option value="">Default</option>}
        {(def.options ?? []).map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      </Select>
    );
  }
  if (def.kind === 'string_list' || def.kind === 'json') {
    return <Textarea label={label} hint={hint} value={strVal} placeholder={def.placeholder ?? (def.kind === 'string_list' ? 'One entry per line' : '{}')} onChange={(e) => onChange(e.target.value)} className="w-full font-mono text-xs" />;
  }
  return <Field label={label} hint={hint} type={INPUT_TYPE[def.kind] ?? 'text'} value={strVal} placeholder={def.placeholder} onChange={(e) => onChange(e.target.value)} className={`w-full ${def.kind === 'url' ? 'font-mono' : ''}`} />;
}

/** Schema-driven configuration form for one extension (reused in Settings and Onboarding). */
export function ExtensionConfigForm({ ext, highlightField, onSnapshot, onSaved }: {
  ext: Pick<ExtensionConfigView, 'name' | 'schema' | 'values' | 'secrets'>;
  highlightField?: string; onSnapshot: (next: ConfigSnapshot) => void; onSaved?: (msg: string) => void;
}) {
  const [draft, setDraft] = useState<Record<string, unknown>>(() => initialFormDraft(ext));
  const [prevValues, setPrevValues] = useState(ext.values);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  if (ext.values !== prevValues) { setPrevValues(ext.values); setDraft(initialFormDraft(ext)); }

  const baseline = useMemo(() => initialFormDraft(ext), [ext]);
  const essential = [...ext.schema.filter((f) => f.section !== 'advanced' && f.kind !== 'secret'), ...ext.schema.filter((f) => f.section !== 'advanced' && f.kind === 'secret')];
  const advanced = ext.schema.filter((f) => f.section === 'advanced');
  const dirtyKeys = Object.keys(draft).filter((k) => draft[k] !== baseline[k]);
  const openAdvanced = advanced.some((f) => highlightField === `extensions.${ext.name}.${f.key}` || highlightField === f.key);

  const saveValues = async () => {
    const parsed: Record<string, unknown> = {};
    for (const key of dirtyKeys) {
      const def = ext.schema.find((f) => f.key === key);
      if (!def) continue;
      const res = parseFieldValue(def, draft[key]);
      if (res.error) return setError(res.error);
      const valErr = validateConfigValue(def, res.value);
      if (valErr) return setError(valErr);
      parsed[key] = res.value ?? null;
    }
    setSaving(true);
    setError('');
    try {
      onSnapshot(await patchExtensionConfig(ext.name, { values: parsed }));
      onSaved?.(`Saved ${ext.name} settings.`);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const renderField = (def: ConfigFieldDef) => {
    const fk = `extensions.${ext.name}.${def.key}`;
    const cls = highlightField === fk || highlightField === def.key ? 'rounded-xl p-1.5 ring-2 ring-accent/60' : '';
    return (
      <div key={def.key} data-field-key={fk} className={cls}>
        {def.kind === 'secret' ? (
          <SecretInput
            label={def.label} required={def.required} description={fieldHint(def)} current={ext.secrets[def.key]}
            onSave={async (w: SecretWrite) => {
              onSnapshot(await patchExtensionConfig(ext.name, { secrets: { [def.key]: w } }));
              onSaved?.(w === null ? `Cleared ${def.label}.` : `Saved ${def.label}.`);
            }}
          />
        ) : (
          <NonSecretControl def={def} value={draft[def.key]} onChange={(v) => { setDraft((d) => ({ ...d, [def.key]: v })); setError(''); }} />
        )}
      </div>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {essential.map(renderField)}
      {advanced.length > 0 && (
        <details open={openAdvanced} className="border-t border-line pt-2.5">
          <summary className="focus-ring flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-xs font-semibold text-ink-2 hover:text-ink sm:min-h-8 [&::-webkit-details-marker]:hidden">
            <span className="chev inline-block transition-transform" aria-hidden="true">▸</span>Advanced
          </summary>
          <div className="mt-2.5 flex flex-col gap-3">{advanced.map(renderField)}</div>
        </details>
      )}
      {error && <Alert>{error}</Alert>}
      {dirtyKeys.length > 0 && (
        <div className="flex justify-end gap-2 pt-1">
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(baseline)}>Reset</Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void saveValues()}>{saving ? 'Saving…' : 'Save'}</Button>
        </div>
      )}
    </div>
  );
}

function BrowseTab({ busy, onInstallSpec }: { busy: boolean; onInstallSpec: (spec: string, load: boolean) => Promise<void> }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<ExtensionSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [spec, setSpec] = useState('');
  const [loadOnInstall, setLoadOnInstall] = useState(true);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void searchExtensions('').then(
      (list) => { if (active) { setResults(list); setSearched(true); setSearchError(''); } },
      (err) => { if (active) setSearchError(errMsg(err)); },
    );
    return () => { active = false; };
  }, []);

  const onSearchSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    setSearching(true);
    setSearchError('');
    setConfirmKey(null);
    try {
      setResults(await searchExtensions(query));
      setSearched(true);
    } catch (err) {
      setSearchError(errMsg(err));
    } finally {
      setSearching(false);
    }
  };

  const onSpecSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    const trimmed = spec.trim();
    if (trimmed) void onInstallSpec(trimmed, loadOnInstall).then(() => setSpec(''));
  };

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Section title="Registry search" label="Search extension registry">
        <form onSubmit={(e) => void onSearchSubmit(e)} className="mb-3 flex items-center gap-2">
          <SearchBar label="Search extension packages" value={query} onChange={setQuery} onClear={() => setQuery('')} placeholder="Search npm quack-extension packages…" submitMode submitting={searching} />
        </form>
        {searchError && <Alert className="mb-2">{searchError}</Alert>}
        {searched && results.length === 0 ? (
          <EmptyState title="No matching packages" detail="Try another search term or install directly from a package specifier below." />
        ) : results.length > 0 ? (
          <ListCard>
            {results.map((pkg) => {
              const installSpec = pinnedInstallSpec(pkg);
              const confirming = confirmKey === installSpec;
              const subtitle = pkg.description || (pkg.author ? `by ${pkg.author}` : '');
              return (
                <li key={installSpec} className="flex flex-col gap-2.5 px-4 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-[14px] font-semibold text-ink" title={pkg.author ? `by ${pkg.author}` : undefined}>
                        {pkg.name}
                      </span>
                      {subtitle && <p className="m-0 mt-0.5 truncate text-xs text-muted">{subtitle}</p>}
                    </div>
                    <div className="flex flex-none items-center gap-2.5">
                      {pkg.version && <span className="font-mono text-xs text-muted tabular-nums">v{pkg.version}</span>}
                      {!confirming && <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirmKey(installSpec)}>Install</Button>}
                    </div>
                  </div>
                  {confirming && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5 text-xs">
                      <span className="min-w-0 flex-1 text-ink-2">
                        Install <span className="font-mono font-medium text-ink">{installSpec}</span>? Runs server-side code.
                      </span>
                      <div className="flex flex-none items-center gap-1.5">
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmKey(null)}>Cancel</Button>
                        <Button size="sm" variant="primary" disabled={busy} onClick={() => { setConfirmKey(null); void onInstallSpec(installSpec, true); }}>{busy ? 'Installing…' : 'Confirm install'}</Button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ListCard>
        ) : null}
      </Section>

      <Section title="Install from package spec" label="Install from package specifier">
        <Card>
          <form onSubmit={onSpecSubmit} className="flex flex-col gap-3">
            <Field label="Package specifier" hint="npm package (e.g. @scope/quack-ext@1.0.0), tarball URL, or github:owner/repo" value={spec} placeholder="@scope/quack-extension@1.0.0" onChange={(e) => setSpec(e.target.value)} className="w-full font-mono" />
            <SwitchRow label="Load extension after installing" checked={loadOnInstall} onChange={setLoadOnInstall} />
            <div className="flex justify-end">
              <Button type="submit" size="sm" variant="primary" disabled={busy || !spec.trim()}>{busy ? 'Installing…' : 'Install'}</Button>
            </div>
          </form>
        </Card>
      </Section>
    </div>
  );
}

function InstalledRowMenu({ ext, isOpen, busy, canConfigure, canToggle, isDownloaded, onToggleOpen, onToggleLoad, onRemove }: {
  ext: MergedExtension; isOpen: boolean; busy: boolean; canConfigure: boolean; canToggle: boolean; isDownloaded: boolean;
  onToggleOpen: () => void; onToggleLoad: () => void; onRemove: () => void;
}) {
  if (!canToggle && !isDownloaded) return null;
  return (
    <ActionMenu label={`Actions for ${ext.name}`}>
      {canConfigure && <MenuItem onSelect={onToggleOpen}>{isOpen ? 'Close settings' : 'Configure'}</MenuItem>}
      {canToggle && <MenuItem disabled={busy} onSelect={onToggleLoad}>{ext.loaded ? 'Unload' : 'Load'}</MenuItem>}
      {isDownloaded && (
        <>
          {(canConfigure || canToggle) && <MenuDivider />}
          <MenuItem tone="danger" disabled={busy} onSelect={onRemove}>Remove</MenuItem>
        </>
      )}
    </ActionMenu>
  );
}

function InstalledRow({ ext, isOpen, busy, highlightField, onToggleOpen, onToggleLoad, onRemove, onSnapshot, onNotice }: {
  ext: MergedExtension; isOpen: boolean; busy: boolean; highlightField?: string;
  onToggleOpen: () => void; onToggleLoad: () => void; onRemove: () => void;
  onSnapshot: (next: ConfigSnapshot) => void; onNotice: (msg: string) => void;
}) {
  const canToggle = ext.node ? ext.node.hasApp : true;
  const canConfigure = ext.schema.length > 0;
  const isDownloaded = ext.node?.source === 'downloaded';
  const status = extStatus(ext);

  const rowLead = (
    <>
      <IconTile tone={status.tone}><ExtensionIcon /></IconTile>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate font-mono text-[14px] font-semibold text-ink" title={isDownloaded ? 'Downloaded extension' : undefined}>
          {ext.name}
        </span>
        {ext.description && <span className="truncate text-xs text-muted">{ext.description}</span>}
      </span>
      <StatusMark mark={status.mark} label={status.label} />
      {canConfigure && (
        <span aria-hidden="true" className={`text-[18px] leading-none text-muted transition-transform ${isOpen ? 'rotate-90' : ''}`}>›</span>
      )}
    </>
  );

  return (
    <li data-field-key={`extensions.${ext.name}`}>
      <div className="flex items-center gap-1 px-3 py-2 sm:px-4">
        {canConfigure ? (
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={onToggleOpen}
            className="focus-ring flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-[10px] border-0 bg-transparent px-1 py-1 text-left transition hover:bg-soft/60"
          >
            {rowLead}
          </button>
        ) : (
          <div className="flex min-h-11 min-w-0 flex-1 items-center gap-3 px-1 py-1">
            {rowLead}
          </div>
        )}
        <InstalledRowMenu
          ext={ext} isOpen={isOpen} busy={busy} canConfigure={canConfigure} canToggle={canToggle} isDownloaded={isDownloaded}
          onToggleOpen={onToggleOpen} onToggleLoad={onToggleLoad} onRemove={onRemove}
        />
      </div>
      {isOpen && canConfigure && (
        <div className="border-t border-line px-4 pt-3 pb-4">
          <ExtensionConfigForm ext={ext} highlightField={highlightField} onSnapshot={onSnapshot} onSaved={onNotice} />
        </div>
      )}
    </li>
  );
}

function GraphTab({ graph, merged, selected, busy, onSelect, onConfigure, onToggleLoad }: {
  graph: ExtensionGraphResponse | null; merged: readonly MergedExtension[]; selected: string | null; busy: boolean;
  onSelect: (name: string | null) => void; onConfigure: (name: string) => void; onToggleLoad: (ext: MergedExtension) => void;
}) {
  if (!graph || graph.nodes.length === 0) return <EmptyState title="No dependency graph available" detail="Extensions will appear here once loaded." />;
  const selectedExt = selected ? merged.find((e) => e.name === selected) ?? null : null;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ExtensionGraph nodes={graph.nodes} edges={graph.edges} selected={selected} onSelect={onSelect} />
      {selectedExt && (
        <Card className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <span className="font-mono text-[14px] font-semibold text-ink">{selectedExt.name}</span>
            {selectedExt.description && <p className="m-0 mt-0.5 text-xs text-muted">{selectedExt.description}</p>}
          </div>
          <div className="flex items-center gap-1.5">
            {selectedExt.schema.length > 0 && <Button size="sm" variant="secondary" onClick={() => onConfigure(selectedExt.name)}>Configure</Button>}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onToggleLoad(selectedExt)}>{selectedExt.loaded ? 'Unload' : 'Load'}</Button>
          </div>
        </Card>
      )}
    </div>
  );
}

function InstalledTab({ filter, filtersOpen, filtered, activeName, busy, highlightField, onFilter, onToggleOpen, onToggleLoad, onRemove, onSnapshot, onNotice }: {
  filter: InstalledFilter; filtersOpen: boolean; filtered: readonly MergedExtension[]; activeName: string | null; busy: boolean; highlightField?: string;
  onFilter: (next: InstalledFilter) => void; onToggleOpen: (name: string) => void; onToggleLoad: (ext: MergedExtension) => void;
  onRemove: (ext: MergedExtension) => void; onSnapshot: (next: ConfigSnapshot) => void; onNotice: (msg: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {filtersOpen && (
        <Card className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium tracking-wider text-muted uppercase">Status</span>
          <div role="group" aria-label="Filter installed extensions" className="flex flex-wrap items-center gap-1.5">
            {FILTERS.map(([val, text]) => <ToggleChip key={val} active={filter === val} onToggle={() => onFilter(val)}>{text}</ToggleChip>)}
          </div>
        </Card>
      )}
      {!filtersOpen && filter !== 'all' && <div className="flex flex-wrap items-center gap-1.5"><FilterChip label={FILTER_LABELS[filter]} onRemove={() => onFilter('all')} /></div>}
      {filtered.length === 0 ? (
        <EmptyState title="No matching extensions" detail="Adjust the filter or browse packages to install one." />
      ) : (
        <ListCard>
          {filtered.map((ext) => (
            <InstalledRow
              key={ext.name} ext={ext} isOpen={activeName === ext.name} busy={busy} highlightField={highlightField}
              onToggleOpen={() => onToggleOpen(ext.name)} onToggleLoad={() => onToggleLoad(ext)}
              onRemove={() => onRemove(ext)} onSnapshot={onSnapshot} onNotice={onNotice}
            />
          ))}
        </ListCard>
      )}
    </div>
  );
}

function UnloadConfirmDialog({ node, busy, error, onCancel, onConfirm }: {
  node: ExtensionNode; busy: boolean; error: string; onCancel: () => void; onConfirm: () => void;
}) {
  const count = node.blockedBy.length;
  const total = count + 1;
  return (
    <ConfirmDialog
      title={`Unload “${node.name}”?`} danger busy={busy}
      confirmLabel={busy ? 'Unloading…' : `Unload ${total} extensions`}
      message={(
        <div className="flex flex-col gap-2">
          <p className="m-0 leading-relaxed">
            {count} loaded {count === 1 ? 'extension requires' : 'extensions require'} it:{' '}
            <span className="font-mono text-ink">{node.blockedBy.join(', ')}</span>. Unloading stops{' '}
            {count === 1 ? 'both' : `all ${total}`}. Settings are kept.
          </p>
          {error && <Alert>{error}</Alert>}
        </div>
      )}
      onCancel={() => { if (!busy) onCancel(); }} onConfirm={onConfirm}
    />
  );
}

function RemoveConfirmDialog({ ext, busy, error, onCancel, onConfirm }: {
  ext: MergedExtension; busy: boolean; error: string; onCancel: () => void; onConfirm: () => void;
}) {
  return (
    <ConfirmDialog
      title={`Remove “${ext.name}”?`} danger busy={busy}
      confirmLabel={busy ? 'Removing…' : 'Remove extension'}
      message={(
        <div className="flex flex-col gap-2">
          <p className="m-0 leading-relaxed">
            This unloads <span className="font-mono text-ink">{ext.name}</span> and removes the downloaded package from disk.
          </p>
          {error && <Alert>{error}</Alert>}
        </div>
      )}
      onCancel={() => { if (!busy) onCancel(); }} onConfirm={onConfirm}
    />
  );
}

function ExtensionConfirmDialogs({ confirmUnload, confirmRemove, busy, error, onCancelUnload, onConfirmUnload, onCancelRemove, onConfirmRemove }: {
  confirmUnload: ExtensionNode | null; confirmRemove: MergedExtension | null; busy: boolean; error: string;
  onCancelUnload: () => void; onConfirmUnload: () => void; onCancelRemove: () => void; onConfirmRemove: () => void;
}) {
  return (
    <>
      {confirmUnload && <UnloadConfirmDialog node={confirmUnload} busy={busy} error={error} onCancel={onCancelUnload} onConfirm={onConfirmUnload} />}
      {confirmRemove && <RemoveConfirmDialog ext={confirmRemove} busy={busy} error={error} onCancel={onCancelRemove} onConfirm={onConfirmRemove} />}
    </>
  );
}

export function ExtensionsSection({ snapshot, focusedExtension, highlightField, onFocusExtension, onSnapshot }: {
  snapshot: ConfigSnapshot; focusedExtension?: string; highlightField?: string;
  onFocusExtension?: (name: string | undefined) => void; onSnapshot: (next: ConfigSnapshot) => void;
}) {
  const [subTab, setSubTab] = useState<SubTab>('installed');
  const [filter, setFilter] = useState<InstalledFilter>('all');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(focusedExtension ?? null);
  const [prevFocused, setPrevFocused] = useState<string | undefined>(focusedExtension);
  const [graph, setGraph] = useState<ExtensionGraphResponse | null>(null);
  const [graphSelected, setGraphSelected] = useState<string | null>(null);
  const [confirmUnload, setConfirmUnload] = useState<ExtensionNode | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<MergedExtension | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  if (focusedExtension !== prevFocused) {
    setPrevFocused(focusedExtension);
    if (focusedExtension) { setExpanded(focusedExtension); setSubTab('installed'); }
  }

  useEffect(() => {
    let active = true;
    void getExtensionsGraph().then((res) => { if (active) setGraph(res); }, () => {});
    return () => { active = false; };
  }, []);

  const merged = useMemo(() => mergeExtensions(snapshot.extensions, graph?.nodes ?? []), [snapshot.extensions, graph]);
  const filtered = useMemo(() => merged.filter((e) => matchesInstalledFilter(e, filter)), [merged, filter]);

  const syncAll = async (nextGraph: ExtensionGraphResponse, msg: string) => {
    setGraph(nextGraph);
    setNotice(msg);
    try { onSnapshot(await getConfig()); } catch { /* keep updated graph */ }
  };

  const runGraphAction = async (msg: string, fn: () => Promise<ExtensionGraphResponse>): Promise<boolean> => {
    setBusy(true); setError(''); setNotice('');
    try { await syncAll(await fn(), msg); return true; }
    catch (err) { setError(errMsg(err)); return false; }
    finally { setBusy(false); }
  };

  const handleToggleLoad = (ext: MergedExtension) => {
    if (!ext.loaded) return void runGraphAction(`Loaded ${ext.name}.`, () => loadExtension(ext.name, true));
    if (ext.node?.blockedBy.length) { setError(''); setConfirmUnload(ext.node); return; }
    void runGraphAction(`Unloaded ${ext.name}.`, () => unloadExtension(ext.name, false));
  };

  const handleInstallSpec = async (spec: string, load: boolean) => {
    setBusy(true); setError(''); setNotice('');
    try {
      const res = await downloadExtension(spec, load);
      await syncAll(res, `Installed ${res.installed}.`);
      setSubTab('installed');
      setExpanded(res.installed);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const activeName = expanded ?? focusedExtension ?? null;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {focusedExtension && (
        <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-xs text-muted">
          <span>Settings</span><span aria-hidden="true">/</span>
          <button type="button" onClick={() => { setExpanded(null); onFocusExtension?.(undefined); }} className="focus-ring inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent px-1 text-xs font-medium text-link hover:underline sm:min-h-7">Extensions</button>
          <span aria-hidden="true">/</span><span className="font-mono font-semibold text-ink">{focusedExtension}</span>
        </nav>
      )}
      <TabBar
        label="Extensions view" value={subTab} options={SUBTABS} onChange={setSubTab}
        trailing={subTab === 'installed' && <FilterButton open={filtersOpen} activeCount={filter !== 'all' ? 1 : 0} onToggle={() => setFiltersOpen((v) => !v)} label="Filter extensions" />}
      />
      {error && <Alert>{error}</Alert>}
      {notice && <StatusStrip tone="success" message={notice} />}
      {subTab === 'installed' && (
        <InstalledTab
          filter={filter} filtersOpen={filtersOpen} filtered={filtered} activeName={activeName} busy={busy} highlightField={highlightField}
          onFilter={setFilter}
          onToggleOpen={(name) => { const next = activeName === name ? null : name; setExpanded(next); onFocusExtension?.(next ?? undefined); }}
          onToggleLoad={handleToggleLoad}
          onRemove={(ext) => { setError(''); setConfirmRemove(ext); }}
          onSnapshot={onSnapshot} onNotice={setNotice}
        />
      )}
      {subTab === 'browse' && <BrowseTab busy={busy} onInstallSpec={handleInstallSpec} />}
      {subTab === 'graph' && (
        <GraphTab graph={graph} merged={merged} selected={graphSelected} busy={busy} onSelect={setGraphSelected} onConfigure={(name) => { setExpanded(name); setSubTab('installed'); }} onToggleLoad={handleToggleLoad} />
      )}
      <ExtensionConfirmDialogs
        confirmUnload={confirmUnload} confirmRemove={confirmRemove} busy={busy} error={error}
        onCancelUnload={() => setConfirmUnload(null)}
        onConfirmUnload={() => {
          if (!confirmUnload) return;
          const target = confirmUnload;
          void runGraphAction(`Unloaded ${target.name} (+${target.blockedBy.length}).`, () => unloadExtension(target.name, true))
            .then((ok) => { if (ok) setConfirmUnload(null); });
        }}
        onCancelRemove={() => setConfirmRemove(null)}
        onConfirmRemove={() => {
          if (!confirmRemove) return;
          const target = confirmRemove;
          void runGraphAction(`Removed ${target.name}.`, () => removeExtension(target.name, true))
            .then((ok) => {
              if (ok) {
                setConfirmRemove(null);
                if (expanded === target.name) setExpanded(null);
              }
            });
        }}
      />
    </div>
  );
}
