import { useState } from 'react';
import { isDecisionApi, PROVIDER_APIS } from '@quack/sdk/config-schema';
import { ConfirmDialog } from '../Dialog.tsx';
import { errMsg, plural } from '../format.ts';
import {
  ActionMenu, Alert, Button, Card, EmptyState, Field, IconTile, ListCard, MenuDivider, MenuItem, Section, StatusMark, StatusStrip, ToggleChip,
} from '../ui/index.ts';
import {
  deleteProvider, testProvider, upsertProvider,
  type ConfigSnapshot, type ProviderApi, type ProviderConfigView, type ProviderModelDef, type ProviderTestResult, type SecretWrite,
} from './api.ts';
import { SecretInput, secretRefBadge } from './SecretInput.tsx';

export type ProviderPreset = { key: string; label: string; id: string; name: string; baseUrl: string; api: ProviderApi };

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { key: 'local', label: 'Local OpenAI-compatible', id: 'local', name: 'Local', baseUrl: 'http://localhost:11434/v1', api: 'openai-completions' },
  { key: 'openai', label: 'OpenAI-compatible cloud', id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', api: 'openai-completions' },
  { key: 'decision', label: 'Decision (System One)', id: 'decision', name: 'Decision', baseUrl: 'http://localhost:11434/v1', api: 'systemone' },
  { key: 'custom', label: 'Custom', id: '', name: '', baseUrl: '', api: 'openai-completions' },
];

export const API_LABELS: Record<ProviderApi, string> = {
  'openai-completions': 'OpenAI completions',
  systemone: 'System One',
  'openai-decisions': 'OpenAI Decisions',
  'llama-cpp-classify': 'llama.cpp Classify',
  'pi-decision': 'Pi Decision',
};

function ProviderIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="6" rx="2" />
      <rect x="3" y="14" width="18" height="6" rx="2" />
      <path d="M7 7h.01M7 17h.01" />
    </svg>
  );
}

export function resolvedApis(p?: Pick<ProviderConfigView, 'api' | 'apis'>): ProviderApi[] {
  if (p?.apis?.length) return [...p.apis];
  if (p?.api && (PROVIDER_APIS as readonly string[]).includes(p.api)) return [p.api as ProviderApi];
  return ['openai-completions'];
}

export function toggleProtocolList(apis: readonly ProviderApi[], proto: ProviderApi): ProviderApi[] {
  const has = apis.includes(proto);
  if (has && apis.length === 1) return [...apis];
  return has ? apis.filter((a) => a !== proto) : [...apis, proto];
}

export function mergeDiscoveredModels(
  result: ProviderTestResult,
  apis: readonly ProviderApi[],
  base: Record<string, ProviderModelDef> = {},
): Record<string, ProviderModelDef> {
  const next = { ...base };
  const decisionProto = apis.find((a) => isDecisionApi(a));
  for (const m of result.models) {
    next[m.id] = {
      ...next[m.id],
      ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      ...(m.decision && decisionProto ? { api: decisionProto } : {}),
    };
  }
  return next;
}

const sameOrigin = (a: string, b: string) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };

/** Builds a provider test payload, omitting the stored id when the edited origin differs from saved. */
export function buildProviderTestPayload(
  baseUrl: string, api: string, apiKeyDraft: SecretWrite | undefined, saved?: Pick<ProviderConfigView, 'id' | 'baseUrl'>,
): { id?: string; baseUrl: string; api: string; apiKey?: SecretWrite } {
  const includeId = Boolean(saved && sameOrigin(baseUrl, saved.baseUrl));
  return { ...(includeId && saved ? { id: saved.id } : {}), baseUrl, api, ...(apiKeyDraft !== undefined ? { apiKey: apiKeyDraft } : {}) };
}

export function ProviderPresetChips({ baseUrl, api, onSelect }: { baseUrl: string; api: string; onSelect: (p: ProviderPreset) => void }) {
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

export function ProtocolChips({ apis, hint, onToggle }: { apis: readonly ProviderApi[]; hint?: string; onToggle: (proto: ProviderApi) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-ink-2">Protocols</span>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="API protocols">
        {PROVIDER_APIS.map((proto) => (
          <ToggleChip key={proto} active={apis.includes(proto)} onToggle={() => onToggle(proto)}>{API_LABELS[proto]}</ToggleChip>
        ))}
      </div>
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </div>
  );
}

export function ProviderIdentityFields({ id, name, baseUrl, idDisabled = false, idPlaceholder = 'my-provider', onChange }: {
  id: string; name: string; baseUrl: string; idDisabled?: boolean; idPlaceholder?: string;
  onChange: (patch: { id?: string; name?: string; baseUrl?: string }) => void;
}) {
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Provider ID" value={id} disabled={idDisabled} placeholder={idPlaceholder} onChange={(e) => onChange({ id: e.target.value })} className="w-full font-mono" />
        <Field label="Display name" value={name} placeholder="Local" onChange={(e) => onChange({ name: e.target.value })} className="w-full" />
      </div>
      <Field label="Base URL" type="url" value={baseUrl} placeholder="http://localhost:11434/v1" onChange={(e) => onChange({ baseUrl: e.target.value })} className="w-full font-mono" />
    </>
  );
}

function ProviderCapabilityWarnings({ models }: { models: ProviderTestResult['models'] }) {
  const noTools = models.filter((m) => m.toolsSupported === false).length;
  const missingCtx = models.filter((m) => !m.contextWindow).length;
  return (
    <>
      {noTools > 0 && (
        <StatusStrip tone="warning" message={`${noTools} discovered ${noTools === 1 ? 'model does' : 'models do'} not report tool calling support.`} />
      )}
      {missingCtx > 0 && (
        <StatusStrip tone="warning" message={`${missingCtx} discovered ${missingCtx === 1 ? 'model did' : 'models did'} not report a context window size.`} />
      )}
    </>
  );
}

/** Shared connection test result strip showing latency, model count, and capability notes. */
export function ProviderTestBanner({ result, onImportModels }: { result: ProviderTestResult; onImportModels?: () => void }) {
  const count = result.models.length;
  return (
    <div className="flex flex-col gap-1.5">
      <StatusStrip
        tone={result.ok ? 'success' : 'danger'}
        message={(
          <span className="inline-flex min-w-0 items-center gap-2">
            <span className="font-semibold text-ink" title={`${result.latencyMs} ms`}>
              {result.ok ? 'Connected' : 'Connection failed'}
            </span>
            {result.ok && count > 0 && (
              <span className="truncate text-muted tabular-nums">{plural(count, 'model')} discovered</span>
            )}
          </span>
        )}
        actionLabel={result.ok && count > 0 && onImportModels ? `Import ${count} discovered models` : undefined}
        onAction={onImportModels}
      />
      {result.detail && (!result.ok || count === 0) && (
        <p className="m-0 px-1 text-xs text-muted [overflow-wrap:anywhere]">{result.detail}</p>
      )}
      {result.ok && <ProviderCapabilityWarnings models={result.models} />}
    </div>
  );
}

type Draft = { id: string; name: string; baseUrl: string; apis: ProviderApi[]; capacity: string; models: Record<string, ProviderModelDef>; hide: string[]; apiKeyDraft?: SecretWrite };

const draftFromProvider = (p?: ProviderConfigView): Draft => ({
  id: p?.id ?? '', name: p?.name ?? '', baseUrl: p?.baseUrl ?? '', apis: resolvedApis(p),
  capacity: p?.capacity !== undefined ? String(p.capacity) : '', models: p ? { ...p.models } : {}, hide: p ? [...p.hide] : [],
});

function isProviderDirty(draft: Draft, original?: ProviderConfigView): boolean {
  if (!original) return Boolean(draft.id.trim() || draft.baseUrl.trim());
  const origCap = original.capacity !== undefined ? String(original.capacity) : '';
  return draft.name !== original.name || draft.baseUrl !== original.baseUrl || draft.apis.join(',') !== resolvedApis(original).join(',')
    || draft.capacity !== origCap || JSON.stringify(draft.models) !== JSON.stringify(original.models) || JSON.stringify(draft.hide) !== JSON.stringify(original.hide);
}

function ProviderModelsEditor({ models, hide, onToggleHide, onSetCapacity, onRemoveModel, onAddModel }: {
  models: Record<string, ProviderModelDef>; hide: readonly string[];
  onToggleHide: (id: string) => void; onSetCapacity: (id: string, capacity: number | undefined) => void;
  onRemoveModel: (id: string) => void; onAddModel: (id: string) => void;
}) {
  const [newModelId, setNewModelId] = useState('');
  const modelIds = Object.keys(models);
  const submitAdd = () => { const t = newModelId.trim(); if (t) { onAddModel(t); setNewModelId(''); } };

  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-medium text-ink-2">Models</span>
      {modelIds.length > 0 && (
        <ul className="m-0 flex list-none flex-col divide-y divide-line border-t border-b border-line p-0">
          {modelIds.map((mId) => {
            const hidden = hide.includes(mId);
            const def = models[mId];
            return (
              <li key={mId} className="flex items-center justify-between gap-2 py-2 text-xs">
                <div className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span className={`truncate font-mono text-[13px] text-ink ${hidden ? 'line-through opacity-60' : ''}`}>{mId}</span>
                  {def?.contextWindow && <span className="flex-none text-xs text-muted tabular-nums">{Math.round(def.contextWindow / 1000)}k</span>}
                </div>
                <div className="flex flex-none items-center gap-1.5">
                  <input
                    type="number" min={0} step={1} aria-label={`Capacity override for ${mId}`}
                    title="Optional per-model capacity override (0 = ungated, empty = inherit provider)"
                    value={def?.capacity ?? ''} placeholder="Cap"
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      if (!raw) return onSetCapacity(mId, undefined);
                      const n = Number(raw);
                      if (Number.isInteger(n) && n >= 0) onSetCapacity(mId, n);
                    }}
                    className="focus-ring min-h-11 w-16 rounded-[10px] border border-line bg-soft px-2 text-xs text-ink tabular-nums transition focus:border-accent focus:bg-surface sm:min-h-[30px]"
                  />
                  <ActionMenu label={`Actions for ${mId}`}>
                    <MenuItem onSelect={() => onToggleHide(mId)}>{hidden ? 'Show' : 'Hide'}</MenuItem>
                    <MenuItem tone="danger" onSelect={() => onRemoveModel(mId)}>Remove</MenuItem>
                  </ActionMenu>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex items-center gap-2">
        <Field aria-label="Add model ID" value={newModelId} placeholder="model-id" onChange={(e) => setNewModelId(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submitAdd(); } }} wrapperClassName="min-w-0 flex-1" className="w-full font-mono" />
        <Button size="sm" variant="secondary" disabled={!newModelId.trim()} onClick={submitAdd}>Add model</Button>
      </div>
    </div>
  );
}

function ProviderEditor({ provider, isNew, highlightField, onCancel, onSaved }: {
  provider?: ProviderConfigView; isNew: boolean; highlightField?: string;
  onCancel: () => void; onSaved: (next: ConfigSnapshot, savedId: string) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftFromProvider(provider));
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [error, setError] = useState('');

  const dirty = isProviderDirty(draft, provider);
  const openAdvanced = Boolean(highlightField && /\.(capacity|api|hide)$/.test(highlightField));

  const runTest = async () => {
    const baseUrl = draft.baseUrl.trim();
    if (!baseUrl) return setError('Enter a base URL before testing.');
    setTesting(true);
    setError('');
    try {
      setTestResult(await testProvider(buildProviderTestPayload(baseUrl, draft.apis[0] ?? 'openai-completions', draft.apiKeyDraft, provider)));
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    const id = draft.id.trim(), baseUrl = draft.baseUrl.trim();
    if (!id) return setError('Provider ID is required.');
    if (!baseUrl) return setError('Base URL is required.');
    const cap = draft.capacity.trim() ? Number(draft.capacity.trim()) : null;
    if (cap !== null && (!Number.isFinite(cap) || cap < 1)) return setError('Capacity must be a positive number.');
    setSaving(true);
    setError('');
    try {
      const next = await upsertProvider(id, {
        name: draft.name.trim() || id, baseUrl, apis: draft.apis, capacity: cap, models: draft.models, hide: draft.hide,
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
    onSaved(await upsertProvider(provider.id, {
      name: provider.name, baseUrl: provider.baseUrl, apis: resolvedApis(provider),
      capacity: provider.capacity ?? null, models: provider.models, hide: provider.hide, apiKey: write,
    }), provider.id);
  };

  return (
    <div className="flex min-w-0 flex-col gap-3.5">
      {isNew && (
        <ProviderPresetChips baseUrl={draft.baseUrl} api={draft.apis[0] ?? 'openai-completions'} onSelect={(p) => { setDraft((d) => ({ ...d, id: p.id, name: p.name, baseUrl: p.baseUrl, apis: [p.api] })); setTestResult(null); setError(''); }} />
      )}
      <ProviderIdentityFields id={draft.id} name={draft.name} baseUrl={draft.baseUrl} idDisabled={!isNew} onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))} />
      {isNew
        ? <SecretInput label="API key" description="Optional for local endpoints." onChange={(write) => setDraft((d) => ({ ...d, apiKeyDraft: write }))} />
        : <SecretInput label="API key" current={provider?.apiKey} onSave={saveApiKeyStandalone} />}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" disabled={testing || !draft.baseUrl.trim()} onClick={() => void runTest()}>
          {testing ? 'Testing…' : 'Test connection'}
        </Button>
      </div>
      {testResult && <ProviderTestBanner result={testResult} onImportModels={() => setDraft((d) => ({ ...d, models: mergeDiscoveredModels(testResult, d.apis, d.models) }))} />}

      <ProviderModelsEditor
        models={draft.models} hide={draft.hide}
        onAddModel={(id) => setDraft((d) => ({ ...d, models: { ...d.models, [id]: d.models[id] ?? {} } }))}
        onSetCapacity={(id, cap) => setDraft((d) => { const cur = { ...d.models[id] }; if (cap === undefined) delete cur.capacity; else cur.capacity = cap; return { ...d, models: { ...d.models, [id]: cur } }; })}
        onToggleHide={(id) => setDraft((d) => ({ ...d, hide: d.hide.includes(id) ? d.hide.filter((x) => x !== id) : [...d.hide, id] }))}
        onRemoveModel={(id) => setDraft((d) => { const next = { ...d.models }; delete next[id]; return { ...d, models: next, hide: d.hide.filter((x) => x !== id) }; })}
      />

      <details open={openAdvanced} className="border-t border-line pt-2.5">
        <summary className="focus-ring flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-xs font-semibold text-ink-2 hover:text-ink sm:min-h-8 [&::-webkit-details-marker]:hidden">
          <span className="chev inline-block transition-transform" aria-hidden="true">▸</span>Advanced
        </summary>
        <div className="mt-2.5 flex flex-col gap-3">
          <ProtocolChips apis={draft.apis} hint="Select all wire protocols this endpoint serves (chat completions and/or decision models)." onToggle={(proto) => setDraft((d) => ({ ...d, apis: toggleProtocolList(d.apis, proto) }))} />
          <Field label="Concurrency capacity" type="number" min={1} value={draft.capacity} placeholder="Unlimited" onChange={(e) => setDraft((d) => ({ ...d, capacity: e.target.value }))} className="w-full sm:max-w-[220px]" />
        </div>
      </details>

      {error && <Alert>{error}</Alert>}
      {(isNew || dirty) && (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {isNew && <Button size="sm" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>}
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSave()}>
            {saving ? 'Saving…' : isNew ? 'Add provider' : 'Save provider'}
          </Button>
        </div>
      )}
    </div>
  );
}

function ProviderRow({ provider: p, isOpen, highlightField, onToggle, onDelete, onSaved }: {
  provider: ProviderConfigView; isOpen: boolean; highlightField?: string;
  onToggle: () => void; onDelete: () => void; onSaved: (next: ConfigSnapshot) => void;
}) {
  const keyInfo = secretRefBadge(p.apiKey, 'No API key');
  const externalKey = p.apiKey && p.apiKey.source !== 'stored' ? p.apiKey : undefined;
  const unresolvedKey = Boolean(externalKey && !externalKey.resolved);
  const fieldPrefix = `providers.${p.id}`;
  const protoTip = `${p.id} (${resolvedApis(p).map((proto) => API_LABELS[proto]).join(', ')})`;
  return (
    <li data-field-key={fieldPrefix} className={highlightField?.startsWith(fieldPrefix) ? 'ring-2 ring-accent/60' : undefined}>
      <div className="flex items-center gap-1 px-3 py-2 sm:px-4">
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={onToggle}
          className="focus-ring flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-[10px] border-0 bg-transparent px-1 py-1 text-left transition hover:bg-soft/60"
        >
          <IconTile tone={unresolvedKey ? 'warning' : 'accent'}><ProviderIcon /></IconTile>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-[14.5px] font-semibold text-ink" title={protoTip}>{p.name}</span>
            <span className="truncate font-mono text-xs text-muted">{p.baseUrl}</span>
          </span>
          <span className="flex flex-none items-center gap-2">
            <span className="hidden text-xs text-muted tabular-nums sm:inline">{plural(Object.keys(p.models).length, 'model')}</span>
            {externalKey && (
              <span className="inline-flex max-w-36 items-center gap-1.5 text-xs sm:max-w-48">
                <StatusMark mark={unresolvedKey ? 'need' : 'ok'} label={unresolvedKey ? `${keyInfo.text} (missing)` : `${keyInfo.text} (resolved)`} />
                <span className={`truncate font-mono ${unresolvedKey ? 'text-warning' : 'text-muted'}`}>{keyInfo.text}</span>
              </span>
            )}
            <span aria-hidden="true" className={`text-[18px] leading-none text-muted transition-transform ${isOpen ? 'rotate-90' : ''}`}>›</span>
          </span>
        </button>
        <ActionMenu label={`Actions for ${p.name}`}>
          <MenuItem onSelect={onToggle}>{isOpen ? 'Close' : 'Configure'}</MenuItem>
          <MenuDivider />
          <MenuItem tone="danger" onSelect={onDelete}>Remove</MenuItem>
        </ActionMenu>
      </div>
      {isOpen && (
        <div className="border-t border-line px-4 pt-3 pb-4">
          <ProviderEditor provider={p} isNew={false} highlightField={highlightField} onCancel={onToggle} onSaved={onSaved} />
        </div>
      )}
    </li>
  );
}

export function ProvidersSection({ snapshot, focusedProvider, highlightField, onSnapshot }: {
  snapshot: ConfigSnapshot; focusedProvider?: string; highlightField?: string; onSnapshot: (next: ConfigSnapshot) => void;
}) {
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
      onSnapshot(await deleteProvider(confirmDelete.id));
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
      {error && <Alert>{error}</Alert>}
      {notice && <StatusStrip tone="success" message={notice} />}

      <Section title="Model providers" label="Model providers" action={<Button size="sm" variant="primary" onClick={() => { setAdding((v) => !v); setExpandedId(null); }}>{adding ? 'Close' : 'Add provider'}</Button>}>
        {adding && (
          <Card className="mb-3">
            <h3 className="m-0 mb-3 text-[14.5px] font-semibold text-ink">New provider</h3>
            <ProviderEditor isNew onCancel={() => setAdding(false)} onSaved={(next, savedId) => { onSnapshot(next); setAdding(false); setExpandedId(savedId); setNotice(`Saved provider ${savedId}.`); }} />
          </Card>
        )}
        {snapshot.providers.length === 0 && !adding ? (
          <EmptyState title="No model providers configured" detail="Add a local or hosted provider to discover models and start sessions." action={<Button size="sm" variant="primary" onClick={() => setAdding(true)}>Add provider</Button>} />
        ) : (
          <ListCard>
            {snapshot.providers.map((p) => {
              const isOpen = activeExpanded === p.id;
              return (
                <ProviderRow
                  key={p.id}
                  provider={p}
                  isOpen={isOpen}
                  highlightField={highlightField}
                  onToggle={() => setExpandedId(isOpen ? null : p.id)}
                  onDelete={() => setConfirmDelete(p)}
                  onSaved={(next) => { onSnapshot(next); setNotice(`Saved provider ${p.name}.`); }}
                />
              );
            })}
          </ListCard>
        )}
      </Section>

      {confirmDelete && (
        <ConfirmDialog
          title={`Remove provider “${confirmDelete.name}”?`}
          message="Its stored API key and model definitions will be deleted. Existing sessions keep their history."
          confirmLabel={deleting ? 'Removing…' : 'Remove provider'}
          danger busy={deleting}
          onCancel={() => { if (!deleting) setConfirmDelete(null); }}
          onConfirm={() => void handleDelete()}
        />
      )}
    </div>
  );
}
