import { useEffect, useMemo, useState, type SubmitEvent } from 'react';
import { validateConfigValue } from '@quack/sdk/config-schema';
import { Dialog } from '../Dialog.tsx';
import { ExtensionGraph } from '../extensions-ui/ExtensionGraph.tsx';
import { Badge, Button, Card, EmptyState, Field, FilterButton, FilterChip, ListCard, Section, Select, TabBar, Textarea, ToggleChip } from '../ui/index.ts';
import {
  downloadExtension,
  errMsg,
  getConfig,
  getExtensionsGraph,
  loadExtension,
  patchExtensionConfig,
  removeExtension,
  searchExtensions,
  unloadExtension,
  type ConfigFieldDef,
  type ConfigSnapshot,
  type ExtensionConfigView,
  type ExtensionGraphResponse,
  type ExtensionNode,
  type ExtensionSearchResult,
  type SecretWrite,
} from './api.ts';
import { SecretInput } from './SecretInput.tsx';

type SubTab = 'installed' | 'browse' | 'graph';
type InstalledFilter = 'all' | 'needs_setup' | 'loaded' | 'unloaded';

const SUBTABS: ReadonlyArray<readonly [SubTab, string]> = [
  ['installed', 'Installed'],
  ['browse', 'Browse'],
  ['graph', 'Graph'],
];

const FILTERS: ReadonlyArray<readonly [InstalledFilter, string]> = [
  ['all', 'All'],
  ['needs_setup', 'Needs setup'],
  ['loaded', 'Loaded'],
  ['unloaded', 'Unloaded'],
];

const FILTER_LABELS: Record<InstalledFilter, string> = {
  all: 'All',
  needs_setup: 'Needs setup',
  loaded: 'Loaded',
  unloaded: 'Unloaded',
};

type MergedExtension = {
  name: string;
  description: string;
  loaded: boolean;
  state: 'loaded' | 'unloaded' | 'error';
  schema: readonly ConfigFieldDef[];
  values: Record<string, unknown>;
  secrets: ExtensionConfigView['secrets'];
  missingRequired: string[];
  node?: ExtensionNode;
};

function mergeExtensions(exts: readonly ExtensionConfigView[], nodes: readonly ExtensionNode[]): MergedExtension[] {
  const nodeMap = new Map(nodes.map((n) => [n.name, n]));
  const seen = new Set<string>();
  const merged: MergedExtension[] = exts.map((ext) => {
    seen.add(ext.name);
    const node = nodeMap.get(ext.name);
    return {
      name: ext.name,
      description: ext.description || node?.description || '',
      loaded: node ? node.state === 'loaded' : ext.loaded,
      state: node?.state ?? (ext.loaded ? 'loaded' : 'unloaded'),
      schema: ext.schema,
      values: ext.values,
      secrets: ext.secrets,
      missingRequired: ext.missingRequired,
      node,
    };
  });
  for (const node of nodes) {
    if (seen.has(node.name)) continue;
    merged.push({
      name: node.name,
      description: node.description ?? '',
      loaded: node.state === 'loaded',
      state: node.state,
      schema: [],
      values: {},
      secrets: {},
      missingRequired: [],
      node,
    });
  }
  return merged;
}

function scalarText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return JSON.stringify(val);
}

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
  if (def.kind === 'string_list') {
    return { value: text.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean) };
  }
  if (def.kind === 'json') {
    try {
      return { value: JSON.parse(text) };
    } catch {
      return { value: raw, error: `${def.label} must be valid JSON` };
    }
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

function fieldHint(def: ConfigFieldDef): string | undefined {
  if (!def.envVar) return def.description;
  return def.description ? `${def.description} · ${def.envVar}` : def.envVar;
}

const INPUT_TYPE: Partial<Record<ConfigFieldDef['kind'], string>> = { number: 'number', url: 'url' };

function NonSecretControl({ def, label, hint, value, onChange }: {
  def: ConfigFieldDef;
  label: string;
  hint?: string;
  value: unknown;
  onChange: (next: unknown) => void;
}) {
  const strVal = typeof value === 'string' ? value : '';
  if (def.kind === 'boolean') {
    return (
      <label className="flex min-h-9 cursor-pointer items-start gap-2.5 text-xs text-ink">
        <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-4 flex-none accent-accent" />
        <span className="flex flex-col gap-0.5">
          <span className="font-medium">{label}</span>
          {hint && <span className="text-muted">{hint}</span>}
        </span>
      </label>
    );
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
    const placeholder = def.placeholder ?? (def.kind === 'string_list' ? 'One entry per line' : '{}');
    return <Textarea label={label} hint={hint} value={strVal} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="w-full font-mono text-xs" />;
  }
  return <Field label={label} hint={hint} type={INPUT_TYPE[def.kind] ?? 'text'} value={strVal} placeholder={def.placeholder} onChange={(e) => onChange(e.target.value)} className={`w-full ${def.kind === 'url' ? 'font-mono' : ''}`} />;
}

function NonSecretField({ def, value, highlighted, fieldKey, onChange }: {
  def: ConfigFieldDef;
  value: unknown;
  highlighted: boolean;
  fieldKey: string;
  onChange: (next: unknown) => void;
}) {
  const label = def.required ? `${def.label} *` : def.label;
  return (
    <div data-field-key={fieldKey} className={highlighted ? 'rounded-xl p-1.5 ring-2 ring-accent/60' : ''}>
      <NonSecretControl def={def} label={label} hint={fieldHint(def)} value={value} onChange={onChange} />
    </div>
  );
}

/** Schema-driven configuration form for one extension (reused in Settings and Onboarding). */
export function ExtensionConfigForm({
  ext,
  highlightField,
  onSnapshot,
  onSaved,
}: {
  ext: Pick<ExtensionConfigView, 'name' | 'schema' | 'values' | 'secrets'>;
  highlightField?: string;
  onSnapshot: (next: ConfigSnapshot) => void;
  onSaved?: (msg: string) => void;
}) {
  const [draft, setDraft] = useState<Record<string, unknown>>(() => initialFormDraft(ext));
  const [prevValues, setPrevValues] = useState(ext.values);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  if (ext.values !== prevValues) {
    setPrevValues(ext.values);
    setDraft(initialFormDraft(ext));
  }

  const baseline = useMemo(() => initialFormDraft(ext), [ext]);
  const essentialFields = ext.schema.filter((f) => f.section !== 'advanced' && f.kind !== 'secret');
  const essentialSecrets = ext.schema.filter((f) => f.section !== 'advanced' && f.kind === 'secret');
  const advancedFields = ext.schema.filter((f) => f.section === 'advanced');

  const dirtyKeys = Object.keys(draft).filter((k) => draft[k] !== baseline[k]);
  const openAdvanced = advancedFields.some((f) => highlightField === `extensions.${ext.name}.${f.key}` || highlightField === f.key);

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
      const next = await patchExtensionConfig(ext.name, { values: parsed });
      onSnapshot(next);
      onSaved?.(`Saved ${ext.name} settings.`);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const saveSecret = async (def: ConfigFieldDef, write: SecretWrite) => {
    const next = await patchExtensionConfig(ext.name, { secrets: { [def.key]: write } });
    onSnapshot(next);
    onSaved?.(write === null ? `Cleared ${def.label}.` : `Saved ${def.label}.`);
  };

  const renderField = (def: ConfigFieldDef) => {
    const fk = `extensions.${ext.name}.${def.key}`;
    const highlighted = highlightField === fk || highlightField === def.key;
    if (def.kind === 'secret') {
      return (
        <div key={def.key} data-field-key={fk} className={highlighted ? 'rounded-xl p-1.5 ring-2 ring-accent/60' : ''}>
          <SecretInput label={def.label} required={def.required} description={fieldHint(def)} current={ext.secrets[def.key]} onSave={(w) => saveSecret(def, w)} />
        </div>
      );
    }
    return (
      <NonSecretField
        key={def.key}
        def={def}
        value={draft[def.key]}
        highlighted={highlighted}
        fieldKey={fk}
        onChange={(nextVal) => { setDraft((d) => ({ ...d, [def.key]: nextVal })); setError(''); }}
      />
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {essentialFields.map(renderField)}
      {essentialSecrets.map(renderField)}
      {advancedFields.length > 0 && (
        <details open={openAdvanced} className="rounded-xl border border-line bg-soft/30 px-3 py-2">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-semibold text-ink-2 [&::-webkit-details-marker]:hidden">
            <span className="chev inline-block transition-transform" aria-hidden="true">▸</span>
            Advanced
          </summary>
          <div className="mt-3 flex flex-col gap-3">{advancedFields.map(renderField)}</div>
        </details>
      )}
      {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
      {dirtyKeys.length > 0 && (
        <div className="flex justify-end gap-2 pt-1">
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(baseline)}>Reset</Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void saveValues()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      )}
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
      labelledBy="ext-unload-title"
      onClose={() => { if (!busy) onCancel(); }}
      className="fixed top-1/2 left-1/2 z-50 flex w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-float"
    >
      <h3 id="ext-unload-title" className="m-0 text-[15px] font-semibold text-ink">Unload “{node.name}”?</h3>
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

function pinnedInstallSpec(pkg: ExtensionSearchResult): string {
  if (pkg.version) return `${pkg.name}@${pkg.version}`;
  return pkg.spec || pkg.name;
}

function BrowsePackageRow({
  pkg,
  confirming,
  busy,
  onStartConfirm,
  onCancelConfirm,
  onConfirmInstall,
}: {
  pkg: ExtensionSearchResult;
  confirming: boolean;
  busy: boolean;
  onStartConfirm: () => void;
  onCancelConfirm: () => void;
  onConfirmInstall: (spec: string) => void;
}) {
  const installSpec = pinnedInstallSpec(pkg);
  return (
    <li className="flex flex-col gap-2.5 px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[13.5px] font-semibold text-ink">{pkg.name}</span>
            {pkg.version && <span className="font-mono text-xs text-muted">v{pkg.version}</span>}
            {pkg.author && <span className="text-xs text-muted">by {pkg.author}</span>}
          </div>
          {pkg.description && <p className="m-0 mt-0.5 text-xs text-ink-2">{pkg.description}</p>}
        </div>
        {!confirming && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={onStartConfirm}>
            Install
          </Button>
        )}
      </div>
      {confirming && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-soft/50 px-3 py-2 text-xs">
          <div className="min-w-0 flex-1 text-ink-2">
            <span className="font-mono font-medium text-ink">{installSpec}</span>
            {pkg.author && <span> · {pkg.author}</span>}
            <span> · Runs server-side code.</span>
          </div>
          <div className="flex flex-none items-center gap-1.5">
            <Button size="sm" variant="ghost" disabled={busy} onClick={onCancelConfirm}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => onConfirmInstall(installSpec)}>
              {busy ? 'Installing…' : 'Confirm install'}
            </Button>
          </div>
        </div>
      )}
    </li>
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

  const runSearch = async (q: string) => {
    setSearching(true);
    setSearchError('');
    setConfirmKey(null);
    try {
      setResults(await searchExtensions(q));
      setSearched(true);
    } catch (err) {
      setSearchError(errMsg(err));
    } finally {
      setSearching(false);
    }
  };

  const onSearchSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    void runSearch(query);
  };

  const onSpecSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    const trimmed = spec.trim();
    if (!trimmed) return;
    void onInstallSpec(trimmed, loadOnInstall).then(() => setSpec(''));
  };

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Section title="Registry search" label="Search extension registry">
        <form onSubmit={onSearchSubmit} className="mb-3 flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <input
            type="search"
            aria-label="Search extension packages"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search npm quack-extension packages…"
            className="focus-ring min-h-10 min-w-0 flex-1 rounded-[10px] border border-line bg-surface px-3 text-[13.5px] text-ink placeholder:text-muted sm:min-h-[34px] sm:text-[13px]"
          />
          <Button type="submit" size="sm" variant="secondary" disabled={searching}>
            {searching ? 'Searching…' : 'Search'}
          </Button>
        </form>
        {searchError && <p role="alert" className="m-0 mb-2 text-xs text-danger">{searchError}</p>}
        {searched && results.length === 0 ? (
          <EmptyState title="No matching packages" detail="Try another search term or install directly from a package specifier below." />
        ) : results.length > 0 ? (
          <ListCard>
            {results.map((pkg) => {
              const rowKey = pinnedInstallSpec(pkg);
              return (
                <BrowsePackageRow
                  key={rowKey}
                  pkg={pkg}
                  confirming={confirmKey === rowKey}
                  busy={busy}
                  onStartConfirm={() => setConfirmKey(rowKey)}
                  onCancelConfirm={() => setConfirmKey(null)}
                  onConfirmInstall={(installSpec) => {
                    setConfirmKey(null);
                    void onInstallSpec(installSpec, true);
                  }}
                />
              );
            })}
          </ListCard>
        ) : null}
      </Section>

      <Section title="Install from package spec" label="Install from package specifier">
        <Card>
          <form onSubmit={onSpecSubmit} className="flex flex-col gap-3">
            <Field
              label="Package specifier"
              hint="npm package (e.g. @scope/quack-ext@1.0.0), tarball URL, or github:owner/repo"
              value={spec}
              placeholder="@scope/quack-extension@1.0.0"
              onChange={(e) => setSpec(e.target.value)}
              className="w-full font-mono"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs text-ink-2">
                <input type="checkbox" checked={loadOnInstall} onChange={(e) => setLoadOnInstall(e.target.checked)} className="size-4 accent-accent" />
                Load extension after installing
              </label>
              <Button type="submit" size="sm" variant="primary" disabled={busy || !spec.trim()}>
                {busy ? 'Installing…' : 'Install'}
              </Button>
            </div>
          </form>
        </Card>
      </Section>
    </div>
  );
}

function statusDotClass(ext: MergedExtension): string {
  if (ext.state === 'error') return 'bg-danger';
  if (ext.missingRequired.length > 0) return 'bg-warning';
  if (ext.loaded) return 'bg-success';
  return 'bg-muted/50';
}

function matchesInstalledFilter(ext: MergedExtension, filter: InstalledFilter): boolean {
  if (filter === 'needs_setup') return ext.missingRequired.length > 0;
  if (filter === 'loaded') return ext.loaded;
  if (filter === 'unloaded') return !ext.loaded;
  return true;
}

function InstalledRow({
  ext,
  isOpen,
  busy,
  highlightField,
  onToggleOpen,
  onToggleLoad,
  onRemove,
  onSnapshot,
  onNotice,
}: {
  ext: MergedExtension;
  isOpen: boolean;
  busy: boolean;
  highlightField?: string;
  onToggleOpen: () => void;
  onToggleLoad: () => void;
  onRemove: () => void;
  onSnapshot: (next: ConfigSnapshot) => void;
  onNotice: (msg: string) => void;
}) {
  const canToggle = ext.node ? ext.node.hasApp : true;
  return (
    <li data-field-key={`extensions.${ext.name}`} className="flex flex-col gap-3 px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`inline-block size-2 flex-none rounded-full ${statusDotClass(ext)}`} aria-hidden="true" />
            <span className="font-mono text-[13.5px] font-semibold text-ink">{ext.name}</span>
            {ext.missingRequired.length > 0 && <Badge tone="warning">Needs setup</Badge>}
            {ext.state === 'error' && <Badge tone="danger">Error</Badge>}
            {!ext.loaded && ext.state !== 'error' && <span className="text-[11px] text-muted">unloaded</span>}
            {ext.node?.source === 'downloaded' && <Badge tone="neutral">downloaded</Badge>}
          </div>
          {ext.description && <p className="m-0 mt-0.5 text-xs leading-snug text-ink-2">{ext.description}</p>}
        </div>
        <div className="flex flex-none flex-wrap items-center gap-1">
          {ext.schema.length > 0 && (
            <Button size="sm" variant="secondary" onClick={onToggleOpen}>{isOpen ? 'Close' : 'Configure'}</Button>
          )}
          {canToggle && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onToggleLoad}>{ext.loaded ? 'Unload' : 'Load'}</Button>
          )}
          {ext.node?.source === 'downloaded' && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onRemove} className="text-muted hover:text-danger">Remove</Button>
          )}
        </div>
      </div>
      {isOpen && ext.schema.length > 0 && (
        <div className="border-t border-line pt-3">
          <ExtensionConfigForm ext={ext} highlightField={highlightField} onSnapshot={onSnapshot} onSaved={onNotice} />
        </div>
      )}
    </li>
  );
}

function GraphTab({
  graph,
  merged,
  selected,
  busy,
  onSelect,
  onConfigure,
  onToggleLoad,
}: {
  graph: ExtensionGraphResponse | null;
  merged: readonly MergedExtension[];
  selected: string | null;
  busy: boolean;
  onSelect: (name: string | null) => void;
  onConfigure: (name: string) => void;
  onToggleLoad: (ext: MergedExtension) => void;
}) {
  if (!graph || graph.nodes.length === 0) {
    return <EmptyState title="No dependency graph available" detail="Extensions will appear here once loaded." />;
  }
  const selectedExt = selected ? merged.find((e) => e.name === selected) ?? null : null;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ExtensionGraph nodes={graph.nodes} edges={graph.edges} selected={selected} onSelect={onSelect} />
      {selectedExt && (
        <Card className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <span className="font-mono text-[14px] font-semibold text-ink">{selectedExt.name}</span>
            {selectedExt.description && <p className="m-0 mt-0.5 text-xs text-ink-2">{selectedExt.description}</p>}
          </div>
          <div className="flex items-center gap-1.5">
            {selectedExt.schema.length > 0 && (
              <Button size="sm" variant="secondary" onClick={() => onConfigure(selectedExt.name)}>Configure</Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onToggleLoad(selectedExt)}>
              {selectedExt.loaded ? 'Unload' : 'Load'}
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}

function InstalledTab({
  filter,
  filtersOpen,
  filtered,
  activeName,
  busy,
  highlightField,
  onFilter,
  onToggleOpen,
  onToggleLoad,
  onRemove,
  onSnapshot,
  onNotice,
}: {
  filter: InstalledFilter;
  filtersOpen: boolean;
  filtered: readonly MergedExtension[];
  activeName: string | null;
  busy: boolean;
  highlightField?: string;
  onFilter: (next: InstalledFilter) => void;
  onToggleOpen: (name: string) => void;
  onToggleLoad: (ext: MergedExtension) => void;
  onRemove: (ext: MergedExtension) => void;
  onSnapshot: (next: ConfigSnapshot) => void;
  onNotice: (msg: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {filtersOpen && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface p-3 shadow-card">
          <span className="text-[11px] font-medium tracking-wider text-muted uppercase">Status</span>
          <div role="group" aria-label="Filter installed extensions" className="flex flex-wrap items-center gap-1.5">
            {FILTERS.map(([val, text]) => (
              <ToggleChip key={val} active={filter === val} onToggle={() => onFilter(val)}>
                {text}
              </ToggleChip>
            ))}
          </div>
        </div>
      )}
      {!filtersOpen && filter !== 'all' && (
        <div className="flex flex-wrap items-center gap-1.5">
          <FilterChip label={FILTER_LABELS[filter]} onRemove={() => onFilter('all')} />
        </div>
      )}
      {filtered.length === 0 ? (
        <EmptyState title="No matching extensions" detail="Adjust the filter or browse packages to install one." />
      ) : (
        <ListCard>
          {filtered.map((ext) => (
            <InstalledRow
              key={ext.name}
              ext={ext}
              isOpen={activeName === ext.name}
              busy={busy}
              highlightField={highlightField}
              onToggleOpen={() => onToggleOpen(ext.name)}
              onToggleLoad={() => onToggleLoad(ext)}
              onRemove={() => onRemove(ext)}
              onSnapshot={onSnapshot}
              onNotice={onNotice}
            />
          ))}
        </ListCard>
      )}
    </div>
  );
}

type Props = {
  snapshot: ConfigSnapshot;
  focusedExtension?: string;
  highlightField?: string;
  onFocusExtension?: (name: string | undefined) => void;
  onSnapshot: (next: ConfigSnapshot) => void;
};

export function ExtensionsSection({ snapshot, focusedExtension, highlightField, onFocusExtension, onSnapshot }: Props) {
  const [subTab, setSubTab] = useState<SubTab>('installed');
  const [filter, setFilter] = useState<InstalledFilter>('all');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(focusedExtension ?? null);
  const [prevFocused, setPrevFocused] = useState<string | undefined>(focusedExtension);
  const [graph, setGraph] = useState<ExtensionGraphResponse | null>(null);
  const [graphSelected, setGraphSelected] = useState<string | null>(null);
  const [confirmUnload, setConfirmUnload] = useState<ExtensionNode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  if (focusedExtension !== prevFocused) {
    setPrevFocused(focusedExtension);
    if (focusedExtension) {
      setExpanded(focusedExtension);
      setSubTab('installed');
    }
  }

  useEffect(() => {
    let active = true;
    void getExtensionsGraph().then(
      (res) => { if (active) setGraph(res); },
      () => { /* Graph endpoint optional during isolated config testing. */ },
    );
    return () => { active = false; };
  }, []);

  const merged = useMemo(() => mergeExtensions(snapshot.extensions, graph?.nodes ?? []), [snapshot.extensions, graph]);
  const filtered = useMemo(() => merged.filter((e) => matchesInstalledFilter(e, filter)), [merged, filter]);

  const syncAll = async (nextGraph: ExtensionGraphResponse, msg: string) => {
    setGraph(nextGraph);
    setNotice(msg);
    try {
      onSnapshot(await getConfig());
    } catch {
      // Keep updated graph even if config refresh fails.
    }
  };

  const runGraphAction = async (msg: string, fn: () => Promise<ExtensionGraphResponse>): Promise<boolean> => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await syncAll(await fn(), msg);
      return true;
    } catch (err) {
      setError(errMsg(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLoad = (ext: MergedExtension) => {
    if (!ext.loaded) return void runGraphAction(`Loaded ${ext.name}.`, () => loadExtension(ext.name, true));
    if (ext.node && ext.node.blockedBy.length > 0) {
      setError('');
      setConfirmUnload(ext.node);
      return;
    }
    void runGraphAction(`Unloaded ${ext.name}.`, () => unloadExtension(ext.name, false));
  };

  const handleInstallSpec = async (spec: string, load: boolean) => {
    setBusy(true);
    setError('');
    setNotice('');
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
          <span>Settings</span>
          <span aria-hidden="true">/</span>
          <button
            type="button"
            onClick={() => { setExpanded(null); onFocusExtension?.(undefined); }}
            className="focus-ring cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-link hover:underline"
          >
            Extensions
          </button>
          <span aria-hidden="true">/</span>
          <span className="font-mono font-semibold text-ink">{focusedExtension}</span>
        </nav>
      )}

      <TabBar
        label="Extensions view"
        value={subTab}
        options={SUBTABS}
        onChange={setSubTab}
        trailing={
          subTab === 'installed' && (
            <FilterButton
              open={filtersOpen}
              activeCount={filter !== 'all' ? 1 : 0}
              onToggle={() => setFiltersOpen((v) => !v)}
              label="Filter extensions"
            />
          )
        }
      />

      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">{error}</p>}
      {notice && <p role="status" className="m-0 rounded-xl bg-success-bg px-3.5 py-2.5 text-sm text-success">{notice}</p>}

      {subTab === 'installed' && (
        <InstalledTab
          filter={filter}
          filtersOpen={filtersOpen}
          filtered={filtered}
          activeName={activeName}
          busy={busy}
          highlightField={highlightField}
          onFilter={setFilter}
          onToggleOpen={(name) => {
            const next = activeName === name ? null : name;
            setExpanded(next);
            onFocusExtension?.(next ?? undefined);
          }}
          onToggleLoad={handleToggleLoad}
          onRemove={(ext) => void runGraphAction(`Removed ${ext.name}.`, () => removeExtension(ext.name, true))}
          onSnapshot={onSnapshot}
          onNotice={setNotice}
        />
      )}

      {subTab === 'browse' && <BrowseTab busy={busy} onInstallSpec={handleInstallSpec} />}

      {subTab === 'graph' && (
        <GraphTab
          graph={graph}
          merged={merged}
          selected={graphSelected}
          busy={busy}
          onSelect={setGraphSelected}
          onConfigure={(name) => { setExpanded(name); setSubTab('installed'); }}
          onToggleLoad={handleToggleLoad}
        />
      )}

      {confirmUnload && (
        <UnloadConfirmDialog
          node={confirmUnload}
          busy={busy}
          error={error}
          onCancel={() => setConfirmUnload(null)}
          onConfirm={() => {
            const target = confirmUnload;
            void runGraphAction(`Unloaded ${target.name} (+${target.blockedBy.length}).`, () => unloadExtension(target.name, true))
              .then((ok) => { if (ok) setConfirmUnload(null); });
          }}
        />
      )}
    </div>
  );
}
