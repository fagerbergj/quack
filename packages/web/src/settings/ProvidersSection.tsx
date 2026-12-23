import { useState } from 'react';
import { isDecisionApi, PROVIDER_APIS } from '@quack/sdk/config-schema';
import { Dialog } from '../Dialog.tsx';
import { Badge, Button, Card, EmptyState, Field, Section, ToggleChip } from '../ui/index.ts';
import {
  deleteProvider,
  errMsg,
  testProvider,
  upsertProvider,
  type ConfigSnapshot,
  type ProviderApi,
  type ProviderConfigView,
  type ProviderModelDef,
  type ProviderTestResult,
  type SecretRef,
  type SecretWrite,
} from './api.ts';
import { SecretInput } from './SecretInput.tsx';

export type ProviderPreset = {
  key: string;
  label: string;
  id: string;
  name: string;
  baseUrl: string;
  api: ProviderApi;
};

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { key: 'local', label: 'Local OpenAI-compatible', id: 'local', name: 'Local', baseUrl: 'http://localhost:11434/v1', api: 'openai-completions' },
  { key: 'openai', label: 'OpenAI-compatible cloud', id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', api: 'openai-completions' },
  { key: 'decision', label: 'Decision (System One)', id: 'decision', name: 'Decision', baseUrl: 'http://localhost:11434/v1', api: 'systemone' },
  { key: 'custom', label: 'Custom', id: '', name: '', baseUrl: '', api: 'openai-completions' },
];

export function ProviderPresetChips({
  baseUrl,
  api,
  onSelect,
}: {
  baseUrl: string;
  api: string;
  onSelect: (p: ProviderPreset) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Provider presets">
      {PROVIDER_PRESETS.map((p) => (
        <ToggleChip key={p.key} active={Boolean(p.baseUrl) && baseUrl === p.baseUrl && api === p.api} onToggle={() => onSelect(p)}>
          {p.label}
        </ToggleChip>
      ))}
    </div>
  );
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export const API_LABELS: Record<ProviderApi, string> = {
  'openai-completions': 'OpenAI completions',
  systemone: 'System One',
  'openai-decisions': 'OpenAI Decisions',
  'llama-cpp-classify': 'llama.cpp Classify',
  'pi-decision': 'Pi Decision',
};

function resolvedApis(p?: ProviderConfigView): ProviderApi[] {
  if (p?.apis?.length) return [...p.apis];
  if (p?.api && (PROVIDER_APIS as readonly string[]).includes(p.api)) return [p.api as ProviderApi];
  return ['openai-completions'];
}

function keyStatusLabel(ref?: SecretRef): { text: string; tone: 'neutral' | 'success' | 'warning' } {
  if (!ref) return { text: 'No API key', tone: 'neutral' };
  if (ref.source === 'stored') return { text: `Stored ${ref.hint}`, tone: 'success' };
  if (ref.source === 'env') return { text: `Env: ${ref.key}`, tone: ref.resolved ? 'success' : 'warning' };
  return { text: `File: ${ref.key}`, tone: ref.resolved ? 'success' : 'warning' };
}

/** Shared connection test result panel showing latency, model count, and capability warnings. */
export function ProviderTestBanner({ result, onImportModels }: { result: ProviderTestResult; onImportModels?: () => void }) {
  const noTools = result.models.filter((m) => m.toolsSupported === false);
  const missingCtx = result.models.filter((m) => !m.contextWindow);
  return (
    <div
      role="status"
      className={`flex flex-col gap-1.5 rounded-xl border px-3 py-2.5 text-xs ${result.ok ? 'border-line bg-success-bg text-success' : 'border-danger-line bg-danger-bg text-danger'}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">
          {result.ok ? `Connected · ${result.latencyMs} ms` : `Connection failed · ${result.latencyMs} ms`}
        </span>
        {result.ok && result.models.length > 0 && (
          <span className="tabular-nums">{result.models.length} models discovered</span>
        )}
      </div>
      {result.detail && <p className="m-0 text-ink-2">{result.detail}</p>}
      {result.ok && noTools.length > 0 && (
        <p className="m-0 text-warning">
          Warning: {noTools.length} discovered {noTools.length === 1 ? 'model does' : 'models do'} not report tool calling support.
        </p>
      )}
      {result.ok && missingCtx.length > 0 && (
        <p className="m-0 text-warning">
          Note: {missingCtx.length} discovered {missingCtx.length === 1 ? 'model did' : 'models did'} not report a context window size.
        </p>
      )}
      {result.ok && result.models.length > 0 && onImportModels && (
        <div className="pt-0.5">
          <Button size="sm" variant="secondary" onClick={onImportModels}>
            Import {result.models.length} discovered models
          </Button>
        </div>
      )}
    </div>
  );
}

type Draft = {
  id: string;
  name: string;
  baseUrl: string;
  apis: ProviderApi[];
  capacity: string;
  models: Record<string, ProviderModelDef>;
  hide: string[];
  apiKeyDraft?: SecretWrite;
};

function draftFromProvider(p?: ProviderConfigView): Draft {
  return {
    id: p?.id ?? '',
    name: p?.name ?? '',
    baseUrl: p?.baseUrl ?? '',
    apis: resolvedApis(p),
    capacity: p?.capacity !== undefined ? String(p.capacity) : '',
    models: p ? { ...p.models } : {},
    hide: p ? [...p.hide] : [],
  };
}

function isProviderDirty(draft: Draft, original?: ProviderConfigView): boolean {
  if (!original) return Boolean(draft.id.trim() || draft.baseUrl.trim());
  const origCap = original.capacity !== undefined ? String(original.capacity) : '';
  return (
    draft.name !== original.name ||
    draft.baseUrl !== original.baseUrl ||
    draft.apis.join(',') !== resolvedApis(original).join(',') ||
    draft.capacity !== origCap ||
    JSON.stringify(draft.models) !== JSON.stringify(original.models) ||
    JSON.stringify(draft.hide) !== JSON.stringify(original.hide)
  );
}

function ProviderModelsEditor({
  models,
  hide,
  onToggleHide,
  onSetCapacity,
  onRemoveModel,
  onAddModel,
}: {
  models: Record<string, ProviderModelDef>;
  hide: readonly string[];
  onToggleHide: (id: string) => void;
  onSetCapacity: (id: string, capacity: number | undefined) => void;
  onRemoveModel: (id: string) => void;
  onAddModel: (id: string) => void;
}) {
  const [newModelId, setNewModelId] = useState('');
  const modelIds = Object.keys(models);

  const submitAdd = () => {
    const trimmed = newModelId.trim();
    if (!trimmed) return;
    onAddModel(trimmed);
    setNewModelId('');
  };

  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-medium text-ink-2">Models</span>
      {modelIds.length > 0 && (
        <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-xl border border-line bg-soft/40 p-0">
          {modelIds.map((mId) => {
            const hidden = hide.includes(mId);
            const def = models[mId];
            return (
              <li key={mId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className={`font-mono text-ink ${hidden ? 'line-through opacity-60' : ''}`}>{mId}</span>
                  {def?.contextWindow && <Badge tone="neutral">{Math.round(def.contextWindow / 1000)}k ctx</Badge>}
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={0}
                    step={1}
                    aria-label={`Capacity override for ${mId}`}
                    title="Optional per-model capacity override (0 = ungated, empty = inherit provider)"
                    value={def?.capacity ?? ''}
                    placeholder="Cap"
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      if (!raw) return onSetCapacity(mId, undefined);
                      const n = Number(raw);
                      if (Number.isInteger(n) && n >= 0) onSetCapacity(mId, n);
                    }}
                    className="focus-ring h-7 w-16 rounded-lg border border-line bg-surface px-2 text-xs text-ink tabular-nums"
                  />
                  <Button size="sm" variant="ghost" onClick={() => onToggleHide(mId)}>
                    {hidden ? 'Show' : 'Hide'}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => onRemoveModel(mId)}>Remove</Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex items-center gap-2">
        <Field
          aria-label="Add model ID"
          value={newModelId}
          placeholder="model-id"
          onChange={(e) => setNewModelId(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submitAdd();
            }
          }}
          wrapperClassName="min-w-0 flex-1"
          className="w-full font-mono"
        />
        <Button size="sm" variant="secondary" disabled={!newModelId.trim()} onClick={submitAdd}>
          Add model
        </Button>
      </div>
    </div>
  );
}

/** Builds a provider test payload, omitting the stored id when the edited origin differs from saved. */
export function buildProviderTestPayload(
  baseUrl: string,
  api: string,
  apiKeyDraft: SecretWrite | undefined,
  saved?: Pick<ProviderConfigView, 'id' | 'baseUrl'>,
): { id?: string; baseUrl: string; api: string; apiKey?: SecretWrite } {
  const includeId = Boolean(saved && sameOrigin(baseUrl, saved.baseUrl));
  return {
    ...(includeId && saved ? { id: saved.id } : {}),
    baseUrl,
    api,
    ...(apiKeyDraft !== undefined ? { apiKey: apiKeyDraft } : {}),
  };
}

function ProviderEditor({
  provider,
  isNew,
  highlightField,
  onCancel,
  onSaved,
}: {
  provider?: ProviderConfigView;
  isNew: boolean;
  highlightField?: string;
  onCancel: () => void;
  onSaved: (next: ConfigSnapshot, savedId: string) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftFromProvider(provider));
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [error, setError] = useState('');

  const dirty = isProviderDirty(draft, provider);
  const openAdvanced = Boolean(highlightField && /\.(capacity|api|hide)$/.test(highlightField));

  const applyPreset = (preset: ProviderPreset) => {
    setDraft((d) => ({ ...d, id: preset.id, name: preset.name, baseUrl: preset.baseUrl, apis: [preset.api] }));
    setTestResult(null);
    setError('');
  };

  const toggleProtocol = (proto: ProviderApi) => {
    setDraft((d) => {
      const has = d.apis.includes(proto);
      if (has && d.apis.length === 1) return d;
      return { ...d, apis: has ? d.apis.filter((a) => a !== proto) : [...d.apis, proto] };
    });
  };

  const runTest = async () => {
    const baseUrl = draft.baseUrl.trim();
    if (!baseUrl) return setError('Enter a base URL before testing.');
    setTesting(true);
    setError('');
    try {
      const res = await testProvider(buildProviderTestPayload(baseUrl, draft.apis[0] ?? 'openai-completions', draft.apiKeyDraft, provider));
      setTestResult(res);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setTesting(false);
    }
  };

  const importDiscovered = () => {
    if (!testResult?.models.length) return;
    setDraft((d) => {
      const nextModels = { ...d.models };
      const decisionProto = d.apis.find((a) => isDecisionApi(a));
      for (const m of testResult.models) {
        nextModels[m.id] = {
          ...nextModels[m.id],
          ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          ...(m.decision && decisionProto ? { api: decisionProto } : {}),
        };
      }
      return { ...d, models: nextModels };
    });
  };

  const handleSave = async () => {
    const id = draft.id.trim();
    const baseUrl = draft.baseUrl.trim();
    if (!id) return setError('Provider ID is required.');
    if (!baseUrl) return setError('Base URL is required.');
    const cap = draft.capacity.trim() ? Number(draft.capacity.trim()) : null;
    if (cap !== null && (!Number.isFinite(cap) || cap < 1)) return setError('Capacity must be a positive number.');
    setSaving(true);
    setError('');
    try {
      const next = await upsertProvider(id, {
        name: draft.name.trim() || id,
        baseUrl,
        apis: draft.apis,
        capacity: cap,
        models: draft.models,
        hide: draft.hide,
        ...(isNew && draft.apiKeyDraft !== undefined ? { apiKey: draft.apiKeyDraft } : {}),
      });
      setDraft((d) => ({ ...d, apiKeyDraft: undefined }));
      onSaved(next, id);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const saveApiKeyStandalone = async (write: SecretWrite) => {
    if (!provider) return;
    const next = await upsertProvider(provider.id, {
      name: provider.name,
      baseUrl: provider.baseUrl,
      apis: resolvedApis(provider),
      capacity: provider.capacity ?? null,
      models: provider.models,
      hide: provider.hide,
      apiKey: write,
    });
    onSaved(next, provider.id);
  };

  const saveLabel = saving ? 'Saving…' : isNew ? 'Add provider' : 'Save provider';

  return (
    <div className="flex min-w-0 flex-col gap-3.5">
      {isNew && <ProviderPresetChips baseUrl={draft.baseUrl} api={draft.apis[0] ?? 'openai-completions'} onSelect={applyPreset} />}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Provider ID" value={draft.id} disabled={!isNew} placeholder="my-provider" onChange={(e) => setDraft((d) => ({ ...d, id: e.target.value }))} className="w-full font-mono" />
        <Field label="Display name" value={draft.name} placeholder="Local" onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} className="w-full" />
      </div>

      <Field label="Base URL" type="url" value={draft.baseUrl} placeholder="http://localhost:11434/v1" onChange={(e) => setDraft((d) => ({ ...d, baseUrl: e.target.value }))} className="w-full font-mono" />

      {isNew ? (
        <SecretInput label="API key" description="Optional for local endpoints." onChange={(write) => setDraft((d) => ({ ...d, apiKeyDraft: write }))} />
      ) : (
        <SecretInput label="API key" current={provider?.apiKey} description="Write-only credential saved independently." onSave={saveApiKeyStandalone} />
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" disabled={testing || !draft.baseUrl.trim()} onClick={() => void runTest()}>
          {testing ? 'Testing…' : 'Test connection'}
        </Button>
      </div>

      {testResult && <ProviderTestBanner result={testResult} onImportModels={importDiscovered} />}

      <ProviderModelsEditor
        models={draft.models}
        hide={draft.hide}
        onAddModel={(id) => setDraft((d) => ({ ...d, models: { ...d.models, [id]: d.models[id] ?? {} } }))}
        onSetCapacity={(id, cap) =>
          setDraft((d) => {
            const cur = { ...d.models[id] };
            if (cap === undefined) delete cur.capacity;
            else cur.capacity = cap;
            return { ...d, models: { ...d.models, [id]: cur } };
          })
        }
        onToggleHide={(id) => setDraft((d) => ({ ...d, hide: d.hide.includes(id) ? d.hide.filter((x) => x !== id) : [...d.hide, id] }))}
        onRemoveModel={(id) =>
          setDraft((d) => {
            const next = { ...d.models };
            delete next[id];
            return { ...d, models: next, hide: d.hide.filter((x) => x !== id) };
          })
        }
      />

      <details open={openAdvanced} className="rounded-xl border border-line bg-soft/30 px-3 py-2">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-semibold text-ink-2 [&::-webkit-details-marker]:hidden">
          <span className="chev inline-block transition-transform" aria-hidden="true">▸</span>
          Advanced
        </summary>
        <div className="mt-3 flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-ink-2">Protocols</span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="API protocols">
              {PROVIDER_APIS.map((proto) => (
                <ToggleChip key={proto} active={draft.apis.includes(proto)} onToggle={() => toggleProtocol(proto)}>
                  {API_LABELS[proto]}
                </ToggleChip>
              ))}
            </div>
            <span className="text-xs text-muted">
              Select all wire protocols this endpoint serves (chat completions and/or decision models).
            </span>
          </div>
          <Field label="Concurrency capacity" type="number" min={1} value={draft.capacity} placeholder="Unlimited" onChange={(e) => setDraft((d) => ({ ...d, capacity: e.target.value }))} className="w-full sm:max-w-[220px]" />
        </div>
      </details>

      {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button size="sm" variant="ghost" disabled={saving} onClick={onCancel}>{isNew ? 'Cancel' : 'Close'}</Button>
        {(isNew || dirty) && (
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSave()}>{saveLabel}</Button>
        )}
      </div>
    </div>
  );
}

type Props = {
  snapshot: ConfigSnapshot;
  focusedProvider?: string;
  highlightField?: string;
  onSnapshot: (next: ConfigSnapshot) => void;
};

export function ProvidersSection({ snapshot, focusedProvider, highlightField, onSnapshot }: Props) {
  const [adding, setAdding] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(focusedProvider ?? null);
  const [confirmDelete, setConfirmDelete] = useState<ProviderConfigView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const activeExpanded = expandedId ?? focusedProvider ?? null;

  const handleDelete = async () => {
    if (!confirmDelete) return;
    setDeleting(true);
    setError('');
    try {
      const next = await deleteProvider(confirmDelete.id);
      onSnapshot(next);
      setNotice(`Removed provider ${confirmDelete.name}.`);
      setConfirmDelete(null);
      if (expandedId === confirmDelete.id) setExpandedId(null);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">{error}</p>}
      {notice && <p role="status" className="m-0 rounded-xl bg-success-bg px-3.5 py-2.5 text-sm text-success">{notice}</p>}

      <Section
        title="Model providers"
        label="Model providers"
        action={
          <Button size="sm" variant="primary" onClick={() => { setAdding((v) => !v); setExpandedId(null); }}>
            {adding ? 'Close' : 'Add provider'}
          </Button>
        }
      >
        {adding && (
          <Card className="mb-3">
            <h3 className="m-0 mb-3 text-[14.5px] font-semibold text-ink">New provider</h3>
            <ProviderEditor
              isNew
              onCancel={() => setAdding(false)}
              onSaved={(next, savedId) => {
                onSnapshot(next);
                setAdding(false);
                setExpandedId(savedId);
                setNotice(`Saved provider ${savedId}.`);
              }}
            />
          </Card>
        )}

        {snapshot.providers.length === 0 && !adding ? (
          <EmptyState
            title="No model providers configured"
            detail="Add a local or hosted provider to discover models and start sessions."
            action={<Button size="sm" variant="primary" onClick={() => setAdding(true)}>Add provider</Button>}
          />
        ) : (
          <div className="flex flex-col gap-2.5">
            {snapshot.providers.map((p) => {
              const isOpen = activeExpanded === p.id;
              const keyInfo = keyStatusLabel(p.apiKey);
              const modelCount = Object.keys(p.models).length;
              const fieldPrefix = `providers.${p.id}`;
              const highlighted = Boolean(highlightField?.startsWith(fieldPrefix));
              return (
                <Card key={p.id} data-field-key={fieldPrefix} className={`flex flex-col gap-3 ${highlighted ? 'ring-2 ring-accent/60' : ''}`}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14.5px] font-semibold text-ink">{p.name}</span>
                        <Badge tone="neutral" className="font-mono text-[11px]">{p.id}</Badge>
                        {resolvedApis(p).map((proto) => (
                          <Badge key={proto} tone="neutral" className="text-[11px]">{API_LABELS[proto]}</Badge>
                        ))}
                        <Badge tone={keyInfo.tone} className="text-[11px]">{keyInfo.text}</Badge>
                        <span className="text-xs text-muted tabular-nums">
                          {modelCount} {modelCount === 1 ? 'model' : 'models'}
                        </span>
                      </div>
                      <p className="m-0 mt-0.5 truncate font-mono text-xs text-muted">{p.baseUrl}</p>
                    </div>
                    <div className="flex flex-none items-center gap-1">
                      <Button size="sm" variant="secondary" onClick={() => setExpandedId(isOpen ? null : p.id)}>
                        {isOpen ? 'Close' : 'Configure'}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(p)} className="text-muted hover:text-danger">
                        Remove
                      </Button>
                    </div>
                  </div>
                  {isOpen && (
                    <div className="border-t border-line pt-3">
                      <ProviderEditor
                        provider={p}
                        isNew={false}
                        highlightField={highlightField}
                        onCancel={() => setExpandedId(null)}
                        onSaved={(next) => {
                          onSnapshot(next);
                          setNotice(`Saved provider ${p.name}.`);
                        }}
                      />
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        )}
      </Section>

      {confirmDelete && (
        <Dialog
          labelledBy="delete-provider-title"
          onClose={() => { if (!deleting) setConfirmDelete(null); }}
          className="fixed top-1/2 left-1/2 z-50 flex w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-float"
        >
          <h3 id="delete-provider-title" className="m-0 text-[15px] font-semibold text-ink">
            Remove provider “{confirmDelete.name}”?
          </h3>
          <p className="m-0 text-[13px] leading-relaxed text-ink-2">
            Its stored API key and model definitions will be deleted. Existing sessions keep their history.
          </p>
          <div className="flex justify-end gap-2 pt-1">
            <Button size="sm" data-autofocus disabled={deleting} onClick={() => setConfirmDelete(null)}>Cancel</Button>
            <Button size="sm" variant="danger" disabled={deleting} onClick={() => void handleDelete()}>
              {deleting ? 'Removing…' : 'Remove provider'}
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
