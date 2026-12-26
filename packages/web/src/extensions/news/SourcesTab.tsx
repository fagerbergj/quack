import { useMemo, useState } from 'react';
import { ActionMenu, Button, EmptyState, Field, IconTile, ListCard, MenuDivider, MenuItem, SearchBar, Select, ToggleChip, type BadgeTone } from '../../ui/index.ts';
import { testNewsSourceDraft, type Source, type SourceKind, type SourceTestResult } from './api.ts';
import { formatRelativeAge, PlusIcon, SourceKindIcon } from './icons.tsx';

const KIND_LABELS: Record<SourceKind, string> = {
  rss: 'RSS / Atom feed',
  huggingface: 'Hugging Face',
  git_releases: 'Release feed',
  docker_tags: 'Docker Hub image',
};

type DraftFields = {
  url: string;
  search: string;
  author: string;
  fileExtension: string;
  provider: 'github' | 'codeberg';
  repo: string;
  watch: 'releases' | 'tags' | 'both';
  tagPattern: string;
  registry: 'docker_hub' | 'oci';
  dockerRepo: string;
};

const EMPTY_DRAFT: DraftFields = {
  url: '',
  search: '',
  author: '',
  fileExtension: '',
  provider: 'github',
  repo: '',
  watch: 'releases',
  tagPattern: '',
  registry: 'docker_hub',
  dockerRepo: '',
};

function watchModeOf(c: Record<string, unknown>): 'releases' | 'tags' | 'both' {
  const rel = c.includeReleases !== false;
  const tags = c.includeTags === true;
  if (rel && tags) return 'both';
  return tags ? 'tags' : 'releases';
}

function fieldsFromSource(s: Source): DraftFields {
  const c = s.config;
  return {
    url: typeof c.url === 'string' ? c.url : '',
    search: typeof c.search === 'string' ? c.search : '',
    author: typeof c.author === 'string' ? c.author : '',
    fileExtension: typeof c.fileExtension === 'string' ? c.fileExtension : '',
    provider: c.provider === 'codeberg' ? 'codeberg' : 'github',
    repo: typeof c.owner === 'string' && typeof c.repo === 'string' ? `${c.owner}/${c.repo}` : '',
    watch: watchModeOf(c),
    tagPattern: typeof c.tagPattern === 'string' ? c.tagPattern : '',
    registry: c.registry === 'oci' ? 'oci' : 'docker_hub',
    dockerRepo: typeof c.repository === 'string' ? c.repository : '',
  };
}

function setOrDelete(out: Record<string, unknown>, key: string, raw: string): void {
  const clean = raw.trim();
  if (clean) out[key] = clean;
  else delete out[key];
}

function buildHfDraft(d: DraftFields, base: Record<string, unknown>): { config?: Record<string, unknown>; error?: string } {
  const cfg: Record<string, unknown> = { ...base };
  setOrDelete(cfg, 'search', d.search);
  setOrDelete(cfg, 'author', d.author);
  setOrDelete(cfg, 'fileExtension', d.fileExtension);
  const hasAny = ['search', 'author', 'modelId', 'fileExtension', 'filePattern'].some((k) => Boolean(cfg[k]));
  return hasAny ? { config: cfg } : { error: 'Enter a search query, author, or file extension.' };
}

function buildGitDraft(d: DraftFields, base: Record<string, unknown>): { config?: Record<string, unknown>; error?: string } {
  const [owner, repo] = d.repo.trim().split('/');
  if (!owner || !repo) return { error: 'Enter a repository as owner/repo.' };
  const cfg: Record<string, unknown> = {
    ...base,
    provider: d.provider,
    owner: owner.trim(),
    repo: repo.trim(),
    includeReleases: d.watch !== 'tags',
    includeTags: d.watch !== 'releases',
  };
  setOrDelete(cfg, 'tagPattern', d.tagPattern);
  return { config: cfg };
}

function buildConfigFromDraft(kind: SourceKind, d: DraftFields, base: Record<string, unknown> = {}): { config?: Record<string, unknown>; error?: string } {
  if (kind === 'rss') return d.url.trim() ? { config: { ...base, url: d.url.trim() } } : { error: 'Enter a public HTTPS feed URL.' };
  if (kind === 'huggingface') return buildHfDraft(d, base);
  if (kind === 'git_releases') return buildGitDraft(d, base);
  if (!d.dockerRepo.trim()) return { error: 'Enter an image repository (e.g. namespace/image).' };
  const cfg: Record<string, unknown> = { ...base, registry: d.registry, repository: d.dockerRepo.trim() };
  setOrDelete(cfg, 'tagPattern', d.tagPattern);
  return { config: cfg };
}

const strVal = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);

function sourceDetailLine(s: Source): string {
  const c = s.config;
  if (s.kind === 'rss') {
    const raw = strVal(c.url);
    try { return new URL(raw).hostname.replace(/^www\./, ''); } catch { return raw || 'RSS feed'; }
  }
  if (s.kind === 'huggingface') {
    return strVal(c.author) || strVal(c.search) || strVal(c.fileExtension) || 'Hugging Face';
  }
  if (s.kind === 'git_releases') return `${strVal(c.owner)}/${strVal(c.repo)}`;
  return strVal(c.repository) || 'Docker Hub';
}

function sourceTooltip(s: Source): string {
  const c = s.config;
  if (s.kind === 'rss') return strVal(c.url, 'RSS feed');
  if (s.kind === 'huggingface') {
    return [strVal(c.search) && `Query: ${strVal(c.search)}`, strVal(c.author) && `Author: ${strVal(c.author)}`, strVal(c.fileExtension) && `File: ${strVal(c.fileExtension)}`]
      .filter(Boolean)
      .join(', ') || 'Hugging Face';
  }
  if (s.kind === 'git_releases') return `${c.provider === 'codeberg' ? 'Codeberg' : 'GitHub'}: ${strVal(c.owner)}/${strVal(c.repo)}`;
  const tagPat = strVal(c.tagPattern);
  return `${strVal(c.repository)} (${tagPat || 'all tags'})`;
}

function SourceKindFields({
  kind,
  draft,
  setField,
}: {
  kind: SourceKind;
  draft: DraftFields;
  setField: <K extends keyof DraftFields>(k: K, v: DraftFields[K]) => void;
}) {
  if (kind === 'rss') {
    return (
      <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
        Feed URL
        <Field value={draft.url} onChange={(e) => setField('url', e.target.value)} placeholder="https://example.com/feed.xml" />
      </label>
    );
  }
  if (kind === 'huggingface') {
    return (
      <>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
          Search query
          <Field value={draft.search} onChange={(e) => setField('search', e.target.value)} placeholder="e.g. chat models" />
        </label>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
          Author / organization (optional)
          <Field value={draft.author} onChange={(e) => setField('author', e.target.value)} placeholder="e.g. owner" />
        </label>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
          File extension (optional)
          <Field value={draft.fileExtension} onChange={(e) => setField('fileExtension', e.target.value)} placeholder="e.g. .gguf or .rad" />
        </label>
      </>
    );
  }
  if (kind === 'git_releases') {
    return (
      <>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
          Provider
          <Select value={draft.provider} onChange={(e) => setField('provider', e.target.value as 'github' | 'codeberg')}>
            <option value="github">GitHub</option>
            <option value="codeberg">Codeberg</option>
          </Select>
        </label>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
          Repository
          <Field value={draft.repo} onChange={(e) => setField('repo', e.target.value)} placeholder="owner/repo" />
        </label>
        <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
          Watch
          <Select value={draft.watch} onChange={(e) => setField('watch', e.target.value as 'releases' | 'tags' | 'both')}>
            <option value="releases">Releases</option>
            <option value="tags">Tags</option>
            <option value="both">Releases &amp; tags</option>
          </Select>
        </label>
      </>
    );
  }
  return (
    <>
      <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
        Registry
        <Select value={draft.registry} onChange={(e) => setField('registry', e.target.value as 'docker_hub' | 'oci')}>
          <option value="docker_hub">Docker Hub</option>
          <option value="oci">OCI registry</option>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
        Image repository
        <Field value={draft.dockerRepo} onChange={(e) => setField('dockerRepo', e.target.value)} placeholder="namespace/image" />
      </label>
      <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
        Tag pattern (optional)
        <Field value={draft.tagPattern} onChange={(e) => setField('tagPattern', e.target.value)} placeholder="e.g. v* or latest" />
      </label>
    </>
  );
}

function defaultSourceName(d: DraftFields): string {
  return [d.url, d.repo, d.dockerRepo, d.search].map((v) => v.trim()).find(Boolean) ?? 'Source';
}

function SourceModal({
  editing,
  onClose,
  onSave,
}: {
  editing: Source | null;
  onClose: () => void;
  onSave: (payload: { id?: string; kind: SourceKind; name: string; config: Record<string, unknown> }) => Promise<void>;
}) {
  const [kind, setKind] = useState<SourceKind>(editing?.kind ?? 'rss');
  const [name, setName] = useState(editing?.name ?? '');
  const [draft, setDraft] = useState<DraftFields>(() => (editing ? fieldsFromSource(editing) : EMPTY_DRAFT));
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<SourceTestResult | null>(null);
  const [localError, setLocalError] = useState('');

  const setField = <K extends keyof DraftFields>(k: K, v: DraftFields[K]) => {
    setDraft((prev) => ({ ...prev, [k]: v }));
    setLocalError('');
  };

  const baseConfig = editing && editing.kind === kind ? editing.config : {};

  async function onTest() {
    const built = buildConfigFromDraft(kind, draft, baseConfig);
    if (built.error || !built.config) return setLocalError(built.error ?? 'Invalid fields');
    setTesting(true);
    setLocalError('');
    setTestResult(null);
    try {
      setTestResult(await testNewsSourceDraft(kind, built.config));
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  }

  async function onSubmit() {
    const built = buildConfigFromDraft(kind, draft, baseConfig);
    if (built.error || !built.config) return setLocalError(built.error ?? 'Invalid fields');
    setSaving(true);
    setLocalError('');
    try {
      await onSave({ id: editing?.id, kind, name: name.trim() || defaultSourceName(draft), config: built.config });
      onClose();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="news-source-modal-title" className="fixed inset-0 z-50 flex items-end justify-center bg-shade p-0 sm:items-center sm:p-6">
      <div className="max-h-[88vh] w-full max-w-[540px] overflow-auto rounded-t-2xl border border-line bg-surface p-5 shadow-lift sm:rounded-2xl">
        <h2 id="news-source-modal-title" className="mt-0 mb-3 text-[18px] font-semibold text-ink">
          {editing ? 'Edit source' : 'Add a source'}
        </h2>

        <div role="group" aria-label="Source type" className="mb-4 flex flex-wrap gap-1.5">
          {(['rss', 'huggingface', 'git_releases', 'docker_tags'] as const).map((k) => (
            <button
              key={k}
              type="button"
              disabled={Boolean(editing)}
              aria-pressed={kind === k}
              onClick={() => { setKind(k); setTestResult(null); setLocalError(''); }}
              className={`focus-ring cursor-pointer rounded-full border px-3 py-1.5 text-xs font-medium transition disabled:opacity-60 ${kind === k ? 'border-accent bg-accent text-white' : 'border-line-strong bg-surface text-ink-2 hover:bg-soft'}`}
            >
              {KIND_LABELS[k]}
            </button>
          ))}
        </div>

        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
            Name
            <Field value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Project updates" />
          </label>
          <SourceKindFields kind={kind} draft={draft} setField={setField} />
        </div>

        {localError && <p className="mt-3 mb-0 text-xs font-medium text-danger">{localError}</p>}
        {testResult && (
          <p className={`mt-3 mb-0 text-xs font-medium ${testResult.valid ? 'text-success' : 'text-danger'}`}>
            {testResult.message || (testResult.valid ? 'Source is reachable.' : 'Source test failed.')}
          </p>
        )}

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button size="sm" variant="secondary" disabled={testing || saving} onClick={() => void onTest()}>
            {testing ? 'Checking…' : 'Test'}
          </Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void onSubmit()}>
            {saving ? 'Saving…' : editing ? 'Save changes' : 'Save source'}
          </Button>
        </div>
      </div>
    </div>
  );
}

type SourceStatusFilter = 'all' | 'attention' | 'paused';

function sourceHealth(s: Source): { paused: boolean; errored: boolean; tone: BadgeTone; subtitle: string; subCls: string } {
  const paused = s.status === 'paused';
  const errored = !paused && (s.sync.status === 'error' || s.sync.status === 'degraded');
  if (errored) return { paused, errored, tone: 'danger', subtitle: s.sync.lastError?.message || 'Needs attention', subCls: 'text-danger' };
  if (paused) return { paused, errored, tone: 'neutral', subtitle: 'Paused', subCls: 'text-muted' };
  return { paused, errored, tone: 'neutral', subtitle: sourceDetailLine(s), subCls: 'text-muted' };
}

function SourceRow({ s, polling, onPoll, onTogglePause, onEdit, onDelete }: {
  s: Source;
  polling: boolean;
  onPoll: () => void;
  onTogglePause: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { paused, errored, tone, subtitle, subCls } = sourceHealth(s);
  const age = paused ? 'Paused' : formatRelativeAge(s.lastPolledAt);
  const metaTip = `${s.itemCount} item${s.itemCount === 1 ? '' : 's'}, checked ${formatRelativeAge(s.lastPolledAt)}`;
  return (
    <li className={`flex min-h-14 items-center gap-3 py-2.5 pr-2 pl-3.5 sm:pl-4 ${paused ? 'opacity-65' : ''}`}>
      <IconTile tone={tone} title={KIND_LABELS[s.kind]} aria-hidden="true">
        <SourceKindIcon kind={s.kind} />
      </IconTile>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14.5px] font-semibold text-ink">{s.name}</div>
        <div title={sourceTooltip(s)} className={`mt-0.5 truncate text-xs ${subCls}`}>{subtitle}</div>
      </div>
      {!paused && (
        <span title={metaTip} className={`flex-none text-xs tabular-nums whitespace-nowrap ${errored ? 'font-medium text-danger' : 'text-muted'}`}>
          {errored ? 'Error' : age}
        </span>
      )}
      <ActionMenu label={`Actions for ${s.name}`}>
        <MenuItem disabled={polling} onSelect={onPoll}>{polling ? 'Polling…' : 'Poll now'}</MenuItem>
        <MenuItem onSelect={onTogglePause}>{paused ? 'Resume' : 'Pause'}</MenuItem>
        <MenuItem onSelect={onEdit}>Edit</MenuItem>
        <MenuDivider />
        <MenuItem tone="danger" onSelect={onDelete}>Remove</MenuItem>
      </ActionMenu>
    </li>
  );
}

export function SourcesTab({
  sources,
  pollingId,
  onPoll,
  onTogglePause,
  onSaveSource,
  onDeleteSource,
}: {
  sources: Source[];
  pollingId: string | null;
  onPoll: (s: Source) => void;
  onTogglePause: (s: Source) => void;
  onSaveSource: (payload: { id?: string; kind: SourceKind; name: string; config: Record<string, unknown> }) => Promise<void>;
  onDeleteSource: (s: Source) => void;
}) {
  const [modalSource, setModalSource] = useState<Source | null | undefined>(undefined);
  const [confirmDelete, setConfirmDelete] = useState<Source | null>(null);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<SourceStatusFilter>('all');

  const errorCount = useMemo(
    () => sources.filter((s) => s.status !== 'paused' && (s.sync.status === 'error' || s.sync.status === 'degraded')).length,
    [sources],
  );
  const pausedCount = useMemo(() => sources.filter((s) => s.status === 'paused').length, [sources]);
  const showFilters = sources.length > 0 && (errorCount > 0 || pausedCount > 0 || statusFilter !== 'all');
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sources.filter((s) => {
      const paused = s.status === 'paused';
      const errored = !paused && (s.sync.status === 'error' || s.sync.status === 'degraded');
      if (statusFilter === 'attention' && !errored) return false;
      if (statusFilter === 'paused' && !paused) return false;
      if (!q) return true;
      return `${s.name} ${sourceTooltip(s)} ${s.sync.lastError?.message ?? ''}`.toLowerCase().includes(q);
    });
  }, [sources, query, statusFilter]);

  return (
    <div className="flex flex-col gap-3 pt-4">
      <div className="flex items-center gap-2">
        {sources.length > 0 ? (
          <SearchBar label="Search sources" placeholder="Search sources…" value={query} onChange={setQuery} onClear={() => setQuery('')} />
        ) : (
          <div className="flex-1">
            <h2 className="m-0 font-sans text-[17px] font-semibold text-ink">Sources</h2>
          </div>
        )}
        <Button size="sm" variant="primary" onClick={() => setModalSource(null)} className="flex-none whitespace-nowrap">
          <PlusIcon size={15} /> Add source
        </Button>
      </div>

      {showFilters && (
        <div role="group" aria-label="Source status filter" className="flex flex-wrap items-center gap-1.5">
          <ToggleChip active={statusFilter === 'all'} onToggle={() => setStatusFilter('all')}>All</ToggleChip>
          {errorCount > 0 && (
            <ToggleChip active={statusFilter === 'attention'} onToggle={() => setStatusFilter('attention')}>
              {`Needs attention (${errorCount})`}
            </ToggleChip>
          )}
          {(pausedCount > 0 || statusFilter === 'paused') && (
            <ToggleChip active={statusFilter === 'paused'} onToggle={() => setStatusFilter('paused')}>
              {pausedCount > 0 ? `Paused (${pausedCount})` : 'Paused'}
            </ToggleChip>
          )}
        </div>
      )}

      {sources.length === 0 ? (
        <EmptyState
          title="No sources configured"
          detail="Add an RSS/Atom feed, Hugging Face query, GitHub/Codeberg release stream, or Docker Hub repository."
          action={<Button size="sm" variant="primary" onClick={() => setModalSource(null)}>Add source</Button>}
        />
      ) : visible.length === 0 ? (
        <EmptyState title="No matching sources" detail="Try clearing your search or status filter." />
      ) : (
        <ListCard>
          {visible.map((s) => (
            <SourceRow
              key={s.id}
              s={s}
              polling={pollingId === s.id}
              onPoll={() => onPoll(s)}
              onTogglePause={() => onTogglePause(s)}
              onEdit={() => setModalSource(s)}
              onDelete={() => setConfirmDelete(s)}
            />
          ))}
        </ListCard>
      )}

      {modalSource !== undefined && (
        <SourceModal editing={modalSource} onClose={() => setModalSource(undefined)} onSave={onSaveSource} />
      )}

      {confirmDelete && (
        <div role="dialog" aria-modal="true" aria-labelledby="news-confirm-del" className="fixed inset-0 z-50 flex items-center justify-center bg-shade p-4">
          <div className="w-full max-w-[400px] rounded-2xl border border-line bg-surface p-5 shadow-lift">
            <h2 id="news-confirm-del" className="mt-0 mb-1.5 text-[17px] font-semibold text-ink">Remove “{confirmDelete.name}”?</h2>
            <p className="mt-0 mb-4 text-xs text-muted">Past items stay in old reports.</p>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="secondary" onClick={() => setConfirmDelete(null)}>Cancel</Button>
              <Button size="sm" variant="danger" onClick={() => { onDeleteSource(confirmDelete); setConfirmDelete(null); }}>Remove</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
