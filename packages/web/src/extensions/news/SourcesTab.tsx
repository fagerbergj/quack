import { useState } from 'react';
import { Button, EmptyState, Field, IconButton, ListCard, Select } from '../../ui/index.ts';
import { testNewsSourceDraft, type Source, type SourceKind, type SourceTestResult } from './api.ts';
import { formatRelativeAge, PauseIcon, PencilIcon, PlayIcon, PlusIcon, RefreshIcon, SourceKindIcon, TrashIcon } from './icons.tsx';

const KIND_LABELS: Record<SourceKind, string> = {
  rss: 'RSS / Atom feed',
  huggingface: 'Hugging Face',
  git_releases: 'Release feed',
  docker_tags: 'Docker Hub image',
};

const KIND_HINTS: Record<SourceKind, string> = {
  rss: 'Paste a public HTTPS feed address. You can test it before saving.',
  huggingface: 'Search by topic, author, or file extension to watch for new model uploads.',
  git_releases: 'Pick a GitHub or Codeberg repository to watch for new releases or tags.',
  docker_tags: 'Watch a Docker Hub or OCI image repository for new tags or digest updates.',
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
  if (s.kind === 'rss') return strVal(c.url, 'RSS feed');
  if (s.kind === 'huggingface') {
    const parts = [
      strVal(c.search) ? `Query: ${strVal(c.search)}` : '',
      strVal(c.author) ? `Author: ${strVal(c.author)}` : '',
      strVal(c.fileExtension) ? `File: ${strVal(c.fileExtension)}` : '',
    ].filter(Boolean);
    return parts.join(' · ') || 'Hugging Face';
  }
  if (s.kind === 'git_releases') {
    const prov = c.provider === 'codeberg' ? 'Codeberg' : 'GitHub';
    return `${prov} · ${strVal(c.owner)}/${strVal(c.repo)}`;
  }
  const tagPat = strVal(c.tagPattern);
  return `${strVal(c.repository)}${tagPat ? ` · ${tagPat}` : ' · all tags'}`;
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
        <h2 id="news-source-modal-title" className="mt-0 mb-1 text-[18px] font-semibold text-ink">
          {editing ? 'Edit source' : 'Add a source'}
        </h2>
        <p className="mt-0 mb-4 text-[13.5px] text-muted">Pick what you want to follow. Test it before saving.</p>

        <div role="group" aria-label="Source type" className="mb-3 flex flex-wrap gap-1.5">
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

        <p className="mt-0 mb-4 rounded-lg bg-soft px-3 py-2 text-xs text-muted">{KIND_HINTS[kind]}</p>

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

  return (
    <div className="flex flex-col gap-4 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="m-0 font-sans text-[17px] font-semibold text-ink">Sources</h2>
          <p className="mt-0.5 mb-0 text-xs text-muted">Public HTTPS feeds and release streams checked on each run.</p>
        </div>
        <Button size="sm" variant="primary" onClick={() => setModalSource(null)}>
          <PlusIcon size={15} /> Add source
        </Button>
      </div>

      {sources.length === 0 ? (
        <EmptyState
          title="No sources configured"
          detail="Add an RSS/Atom feed, Hugging Face query, GitHub/Codeberg release stream, or Docker Hub repository."
          action={<Button size="sm" variant="primary" onClick={() => setModalSource(null)}>Add source</Button>}
        />
      ) : (
        <ListCard>
          {sources.map((s) => {
            const paused = s.status === 'paused';
            const errored = !paused && (s.sync.status === 'error' || s.sync.status === 'degraded');
            const dotCls = paused ? 'bg-muted' : errored ? 'bg-danger' : 'bg-success';
            const healthText = paused ? 'Paused' : errored ? 'Needs attention' : s.sync.status === 'never_polled' ? 'Not polled yet' : 'Healthy';
            return (
              <li key={s.id} className="flex flex-wrap items-start gap-3 px-4 py-3.5 sm:flex-nowrap">
                <div className="grid h-9 w-9 flex-none place-items-center rounded-[10px] bg-soft text-ink-2">
                  <SourceKindIcon kind={s.kind} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14.5px] font-semibold text-ink">{s.name}</div>
                  <div className="mt-0.5 truncate text-xs text-muted">{sourceDetailLine(s)}</div>
                  <div className="mt-1 inline-flex items-center gap-1.5 text-xs font-medium text-ink-2">
                    <span className={`h-2 w-2 rounded-full ${dotCls}`} aria-hidden="true" />
                    <span>{healthText}</span>
                  </div>
                  {errored && s.sync.lastError && (
                    <div className="mt-1 text-xs text-danger">{s.sync.lastError.message}</div>
                  )}
                </div>
                <div className="order-3 w-full pl-12 text-xs tabular-nums text-muted sm:order-none sm:w-auto sm:pl-0 sm:text-right">
                  <div>{paused ? 'Paused' : `Checked ${formatRelativeAge(s.lastPolledAt)}`}</div>
                  <div>{s.itemCount} item{s.itemCount === 1 ? '' : 's'}</div>
                </div>
                <div className="ml-auto flex flex-none items-center gap-0.5 sm:ml-0">
                  <IconButton size="sm" label={`Poll ${s.name} now`} disabled={pollingId === s.id} onClick={() => onPoll(s)}>
                    <RefreshIcon size={15} className={pollingId === s.id ? 'animate-spin' : ''} />
                  </IconButton>
                  <IconButton size="sm" label={`${paused ? 'Resume' : 'Pause'} ${s.name}`} onClick={() => onTogglePause(s)}>
                    {paused ? <PlayIcon size={15} /> : <PauseIcon size={15} />}
                  </IconButton>
                  <IconButton size="sm" label={`Edit ${s.name}`} onClick={() => setModalSource(s)}>
                    <PencilIcon size={15} />
                  </IconButton>
                  <IconButton size="sm" label={`Delete ${s.name}`} className="hover:text-danger" onClick={() => setConfirmDelete(s)}>
                    <TrashIcon size={15} />
                  </IconButton>
                </div>
              </li>
            );
          })}
        </ListCard>
      )}

      <p className="m-0 text-xs text-muted">
        Paused sources are skipped on the next run. Poll now checks a single source without running the full curator.
      </p>

      {modalSource !== undefined && (
        <SourceModal editing={modalSource} onClose={() => setModalSource(undefined)} onSave={onSaveSource} />
      )}

      {confirmDelete && (
        <div role="dialog" aria-modal="true" aria-labelledby="news-confirm-del" className="fixed inset-0 z-50 flex items-center justify-center bg-shade p-4">
          <div className="w-full max-w-[400px] rounded-2xl border border-line bg-surface p-5 shadow-lift">
            <h2 id="news-confirm-del" className="mt-0 mb-1.5 text-[17px] font-semibold text-ink">Remove “{confirmDelete.name}”?</h2>
            <p className="mt-0 mb-4 text-xs text-muted">Past items from this source stay in old reports, but no new items will be checked.</p>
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
