import { useState } from 'react';
import { isDecisionApi, PROVIDER_APIS } from '@quack/sdk/config-schema';
import { Badge, Button, Card, Field, ListCard, ToggleChip } from '../ui/index.ts';
import {
  completeOnboarding,
  errMsg,
  patchGeneral,
  testProvider,
  upsertProvider,
  type ConfigSnapshot,
  type ExtensionConfigView,
  type ProviderApi,
  type ProviderModelDef,
  type ProviderTestResult,
  type SecretRef,
  type SecretWrite,
} from './api.ts';
import { ExtensionConfigForm } from './ExtensionsSection.tsx';
import { API_LABELS, buildProviderTestPayload, ProviderPresetChips, ProviderTestBanner, type ProviderPreset } from './ProvidersSection.tsx';
import { SecretInput } from './SecretInput.tsx';

type Step = 1 | 2 | 3 | 4 | 5;

const STEPS: ReadonlyArray<{ step: Step; title: string }> = [
  { step: 1, title: 'Model provider' },
  { step: 2, title: 'Default model' },
  { step: 3, title: 'Permissions' },
  { step: 4, title: 'Extensions' },
  { step: 5, title: 'Ready' },
];

type ProviderDraft = {
  id: string;
  name: string;
  baseUrl: string;
  apis: ProviderApi[];
  apiKeyDraft?: SecretWrite;
};

function Step1Provider({
  draft,
  savedApiKey,
  testResult,
  testing,
  busy,
  onDraft,
  onPreset,
  onTest,
  onNext,
}: {
  draft: ProviderDraft;
  savedApiKey?: SecretRef;
  testResult: ProviderTestResult | null;
  testing: boolean;
  busy: boolean;
  onDraft: (patch: Partial<ProviderDraft>, resetTest?: boolean) => void;
  onPreset: (p: ProviderPreset) => void;
  onTest: () => void;
  onNext: () => void;
}) {
  return (
    <Card className="flex flex-col gap-3.5">
      <p className="m-0 text-[13.5px] text-ink-2">
        Connect at least one model provider and test the connection before continuing.
      </p>
      <ProviderPresetChips baseUrl={draft.baseUrl} api={draft.apis[0] ?? 'openai-completions'} onSelect={onPreset} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Provider ID" value={draft.id} placeholder="local" onChange={(e) => onDraft({ id: e.target.value }, true)} className="w-full font-mono" />
        <Field label="Display name" value={draft.name} placeholder="Local" onChange={(e) => onDraft({ name: e.target.value })} className="w-full" />
      </div>
      <Field label="Base URL" type="url" value={draft.baseUrl} placeholder="http://localhost:11434/v1" onChange={(e) => onDraft({ baseUrl: e.target.value }, true)} className="w-full font-mono" />
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-ink-2">Protocols</span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="API protocols">
          {PROVIDER_APIS.map((proto) => (
            <ToggleChip
              key={proto}
              active={draft.apis.includes(proto)}
              onToggle={() => {
                const has = draft.apis.includes(proto);
                if (has && draft.apis.length === 1) return;
                onDraft({ apis: has ? draft.apis.filter((a) => a !== proto) : [...draft.apis, proto] }, true);
              }}
            >
              {API_LABELS[proto]}
            </ToggleChip>
          ))}
        </div>
      </div>
      <SecretInput label="API key" current={savedApiKey} description="Optional for local endpoints." onChange={(write) => onDraft({ apiKeyDraft: write }, true)} />
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <Button size="md" variant="secondary" disabled={testing || !draft.baseUrl.trim()} onClick={onTest}>
          {testing ? 'Testing…' : 'Test connection'}
        </Button>
        <Button size="md" variant="primary" disabled={busy || !testResult?.ok} onClick={onNext}>
          {busy ? 'Saving…' : 'Next'}
        </Button>
      </div>
      {testResult && <ProviderTestBanner result={testResult} />}
    </Card>
  );
}

function Step2Model({
  models,
  selectedModel,
  busy,
  onSelect,
  onBack,
  onNext,
}: {
  models: ReadonlyArray<{ fullId: string; contextWindow?: number; toolsSupported?: boolean }>;
  selectedModel: string;
  busy: boolean;
  onSelect: (m: string) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  return (
    <Card className="flex flex-col gap-3.5">
      <p className="m-0 text-[13.5px] text-ink-2">Choose the default model for new sessions. You can change this anytime.</p>
      {models.length > 0 ? (
        <div role="radiogroup" aria-label="Default model" className="flex flex-col gap-1.5">
          {models.map((m) => (
            <label
              key={m.fullId}
              className={`flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-xl border px-3 py-2 transition ${selectedModel === m.fullId ? 'border-accent bg-soft/75' : 'border-line bg-surface hover:bg-soft/50'}`}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <input type="radio" name="onboarding-model" value={m.fullId} checked={selectedModel === m.fullId} onChange={() => onSelect(m.fullId)} className="size-4 flex-none accent-accent" />
                <span className="truncate font-mono text-[13px] text-ink">{m.fullId}</span>
              </span>
              <span className="flex flex-none items-center gap-1.5">
                {m.contextWindow && <Badge tone="neutral">{Math.round(m.contextWindow / 1000)}k ctx</Badge>}
                {m.toolsSupported === false && <Badge tone="warning">No tools</Badge>}
              </span>
            </label>
          ))}
        </div>
      ) : (
        <Field label="Default model" value={selectedModel} placeholder="provider/model" onChange={(e) => onSelect(e.target.value)} className="w-full font-mono" />
      )}
      <div className="flex justify-between gap-2 pt-1">
        <Button size="md" variant="ghost" disabled={busy} onClick={onBack}>Back</Button>
        <Button size="md" variant="primary" disabled={busy || !selectedModel.trim()} onClick={onNext}>{busy ? 'Saving…' : 'Next'}</Button>
      </div>
    </Card>
  );
}

function Step3Permissions({
  permissions,
  busy,
  onChange,
  onBack,
  onNext,
}: {
  permissions: 'auto' | 'ask';
  busy: boolean;
  onChange: (mode: 'auto' | 'ask') => void;
  onBack: () => void;
  onNext: () => void;
}) {
  return (
    <Card className="flex flex-col gap-3.5">
      <p className="m-0 text-[13.5px] text-ink-2">Decide how Quack handles approvals when an agent runs tools on your behalf.</p>
      <div role="radiogroup" aria-label="Permissions mode" className="flex flex-col gap-1.5">
        <label className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5 transition ${permissions === 'auto' ? 'border-accent bg-soft/75' : 'border-line bg-surface hover:bg-soft/50'}`}>
          <input type="radio" name="onboarding-permissions" value="auto" checked={permissions === 'auto'} onChange={() => onChange('auto')} className="mt-0.5 size-4 flex-none accent-accent" />
          <span className="flex flex-col gap-0.5">
            <span className="flex items-center gap-2 text-[14px] font-medium text-ink">Auto <Badge tone="accent">Default</Badge></span>
            <span className="text-xs text-ink-2">Auto-approve actions that clearly match your request. Uncertain actions, destructive changes, and reviews still ask.</span>
          </span>
        </label>
        <label className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5 transition ${permissions === 'ask' ? 'border-accent bg-soft/75' : 'border-line bg-surface hover:bg-soft/50'}`}>
          <input type="radio" name="onboarding-permissions" value="ask" checked={permissions === 'ask'} onChange={() => onChange('ask')} className="mt-0.5 size-4 flex-none accent-accent" />
          <span className="flex flex-col gap-0.5">
            <span className="text-[14px] font-medium text-ink">Ask</span>
            <span className="text-xs text-ink-2">Ask for your approval before running external, destructive, or gated actions.</span>
          </span>
        </label>
      </div>
      <div className="flex justify-between gap-2 pt-1">
        <Button size="md" variant="ghost" disabled={busy} onClick={onBack}>Back</Button>
        <Button size="md" variant="primary" disabled={busy} onClick={onNext}>{busy ? 'Saving…' : 'Next'}</Button>
      </div>
    </Card>
  );
}

function Step4Extensions({
  extensions,
  skippedExts,
  onSkip,
  onUnskip,
  onSnapshot,
  onBack,
  onNext,
}: {
  extensions: readonly ExtensionConfigView[];
  skippedExts: readonly string[];
  onSkip: (name: string) => void;
  onUnskip: (name: string) => void;
  onSnapshot: (next: ConfigSnapshot) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const [openExt, setOpenExt] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-3.5">
      <p className="m-0 text-[13.5px] text-ink-2">Optional: configure extensions now, or skip any and set them up later in Settings.</p>
      {extensions.length === 0 ? (
        <Card><p className="m-0 text-sm text-muted">No extensions require additional configuration.</p></Card>
      ) : (
        <ListCard>
          {extensions.map((ext) => {
            const isOpen = openExt === ext.name;
            const isSkipped = skippedExts.includes(ext.name);
            return (
              <li key={ext.name} className="flex flex-col gap-3 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[13.5px] font-semibold text-ink">{ext.name}</span>
                      {isSkipped && <Badge tone="neutral">Skipped</Badge>}
                      {!isSkipped && ext.missingRequired.length === 0 && <Badge tone="success">Configured</Badge>}
                    </div>
                    {ext.description && <p className="m-0 mt-0.5 text-xs text-ink-2">{ext.description}</p>}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" variant="secondary" onClick={() => { onUnskip(ext.name); setOpenExt(isOpen ? null : ext.name); }}>
                      {isOpen ? 'Close' : 'Configure'}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => { setOpenExt((cur) => (cur === ext.name ? null : cur)); onSkip(ext.name); }}>
                      Skip
                    </Button>
                  </div>
                </div>
                {isOpen && (
                  <div className="border-t border-line pt-3">
                    <ExtensionConfigForm ext={ext} onSnapshot={onSnapshot} />
                  </div>
                )}
              </li>
            );
          })}
        </ListCard>
      )}
      <div className="flex justify-between gap-2 pt-1">
        <Button size="md" variant="ghost" onClick={onBack}>Back</Button>
        <Button size="md" variant="primary" onClick={onNext}>Next</Button>
      </div>
    </div>
  );
}

function Step5Ready({
  providerLabel,
  baseUrl,
  defaultModel,
  permissions,
  skippedExts,
  busy,
  onBack,
  onFinish,
}: {
  providerLabel: string;
  baseUrl: string;
  defaultModel: string;
  permissions: 'auto' | 'ask';
  skippedExts: readonly string[];
  busy: boolean;
  onBack: () => void;
  onFinish: () => void;
}) {
  return (
    <Card className="flex flex-col gap-4">
      <p className="m-0 text-[13.5px] text-ink-2">Everything is set. Review your configuration below and open Quack.</p>
      <dl className="m-0 grid grid-cols-1 gap-2.5 rounded-xl border border-line bg-soft/40 p-3.5 text-xs sm:grid-cols-2">
        <div>
          <dt className="font-semibold text-muted uppercase">Model provider</dt>
          <dd className="m-0 mt-0.5 text-ink">{providerLabel} <span className="font-mono text-muted">({baseUrl})</span></dd>
        </div>
        <div>
          <dt className="font-semibold text-muted uppercase">Default model</dt>
          <dd className="m-0 mt-0.5 font-mono text-ink">{defaultModel || 'Not set'}</dd>
        </div>
        <div>
          <dt className="font-semibold text-muted uppercase">Permissions</dt>
          <dd className="m-0 mt-0.5 text-ink">{permissions === 'auto' ? 'Auto (Default)' : 'Ask'}</dd>
        </div>
        <div>
          <dt className="font-semibold text-muted uppercase">Skipped extensions</dt>
          <dd className="m-0 mt-0.5 text-ink">{skippedExts.length > 0 ? skippedExts.join(', ') : 'None'}</dd>
        </div>
      </dl>
      <p className="m-0 text-xs text-muted">
        Doctor tracks any skipped or unconfigured extensions so you can enable them whenever you are ready.
      </p>
      <div className="flex justify-between gap-2 pt-1">
        <Button size="md" variant="ghost" disabled={busy} onClick={onBack}>Back</Button>
        <Button size="md" variant="primary" disabled={busy} onClick={onFinish}>{busy ? 'Opening…' : 'Open Quack'}</Button>
      </div>
    </Card>
  );
}

type Props = {
  snapshot: ConfigSnapshot;
  onSnapshot: (next: ConfigSnapshot) => void;
  onComplete: () => void;
  onCancel?: () => void;
};

function initialProviderDraft(snapshot: ConfigSnapshot): ProviderDraft {
  const first = snapshot.providers[0];
  const apis: ProviderApi[] = first?.apis?.length
    ? [...first.apis]
    : first?.api && (PROVIDER_APIS as readonly string[]).includes(first.api)
      ? [first.api as ProviderApi]
      : ['openai-completions'];
  return {
    id: first?.id ?? 'local',
    name: first?.name ?? 'Local',
    baseUrl: first?.baseUrl ?? 'http://localhost:11434/v1',
    apis,
  };
}

function buildModelsMap(result: ProviderTestResult, apis: readonly ProviderApi[]): Record<string, ProviderModelDef> {
  const models: Record<string, ProviderModelDef> = {};
  const decisionProto = apis.find((a) => isDecisionApi(a));
  for (const m of result.models) {
    models[m.id] = {
      ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      ...(m.decision && decisionProto ? { api: decisionProto } : {}),
    };
  }
  return models;
}

function WizardHeader({ step, onCancel }: { step: Step; onCancel?: () => void }) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="m-0 text-xs font-semibold tracking-wider text-muted uppercase">Step {step} of {STEPS.length}</p>
          <h1 className="m-0 mt-0.5 text-[22px] font-bold tracking-[-0.02em] text-ink">{STEPS[step - 1]!.title}</h1>
        </div>
        {onCancel && <Button size="sm" variant="ghost" onClick={onCancel}>Back to settings</Button>}
      </div>
      <ol className="m-0 flex list-none items-center gap-1.5 p-0" aria-label="Setup progress">
        {STEPS.map((s) => (
          <li key={s.step} className={`h-1.5 flex-1 rounded-full transition-colors ${s.step <= step ? 'bg-accent' : 'bg-line'}`} aria-current={s.step === step ? 'step' : undefined} />
        ))}
      </ol>
    </>
  );
}

export function OnboardingWizard({ snapshot, onSnapshot, onComplete, onCancel }: Props) {
  const [step, setStep] = useState<Step>(1);
  const [draft, setDraft] = useState<ProviderDraft>(() => initialProviderDraft(snapshot));
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [selectedModel, setSelectedModel] = useState(snapshot.general.defaultModel ?? '');
  const [permissions, setPermissions] = useState<'auto' | 'ask'>(snapshot.general.defaultPermissions ?? 'auto');
  const [skippedExts, setSkippedExts] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const updateDraft = (patch: Partial<ProviderDraft>, resetTest = false) => {
    setDraft((d) => ({ ...d, ...patch }));
    if (resetTest) setTestResult(null);
    setError('');
  };

  const applyPreset = (p: ProviderPreset) => {
    updateDraft({ id: p.id || 'custom', name: p.name || 'Custom', baseUrl: p.baseUrl, apis: [p.api] }, true);
  };

  const providerPrefix = draft.id.trim() || 'provider';
  const savedProvider = snapshot.providers.find((p) => p.id === providerPrefix);

  const runTest = async () => {
    const baseUrl = draft.baseUrl.trim();
    if (!baseUrl) return setError('Enter a provider base URL.');
    setTesting(true);
    setError('');
    try {
      const res = await testProvider(buildProviderTestPayload(baseUrl, draft.apis[0] ?? 'openai-completions', draft.apiKeyDraft, savedProvider));
      setTestResult(res);
      const firstChat = res.models.find((m) => !m.decision) ?? res.models[0];
      if (res.ok && firstChat) setSelectedModel(`${providerPrefix}/${firstChat.id}`);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setTesting(false);
    }
  };

  const runStepSave = async (fn: () => Promise<ConfigSnapshot>, nextStep?: Step) => {
    setBusy(true);
    setError('');
    try {
      onSnapshot(await fn());
      if (nextStep) setStep(nextStep);
      else onComplete();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const submitProvider = () => {
    if (!testResult?.ok) return;
    const id = providerPrefix;
    const payload = {
      name: draft.name.trim() || id,
      baseUrl: draft.baseUrl.trim(),
      apis: draft.apis,
      models: buildModelsMap(testResult, draft.apis),
      ...(draft.apiKeyDraft !== undefined ? { apiKey: draft.apiKeyDraft } : {}),
    };
    void runStepSave(async () => {
      const next = await upsertProvider(id, payload);
      setDraft((d) => ({ ...d, apiKeyDraft: undefined }));
      return next;
    }, 2);
  };

  const configurableExts = snapshot.extensions.filter((e) => e.schema.length > 0);
  const discoveredModels = (testResult?.models ?? []).map((m) => ({ fullId: `${providerPrefix}/${m.id}`, ...m }));

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-4 py-6 sm:px-6 lg:py-10">
      <WizardHeader step={step} onCancel={onCancel} />
      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">{error}</p>}

      {step === 1 && (
        <Step1Provider
          draft={draft}
          savedApiKey={savedProvider?.apiKey}
          testResult={testResult}
          testing={testing}
          busy={busy}
          onDraft={updateDraft}
          onPreset={applyPreset}
          onTest={() => void runTest()}
          onNext={submitProvider}
        />
      )}
      {step === 2 && (
        <Step2Model
          models={discoveredModels}
          selectedModel={selectedModel}
          busy={busy}
          onSelect={setSelectedModel}
          onBack={() => setStep(1)}
          onNext={() => void runStepSave(() => patchGeneral({ defaultModel: selectedModel.trim() }), 3)}
        />
      )}
      {step === 3 && (
        <Step3Permissions
          permissions={permissions}
          busy={busy}
          onChange={setPermissions}
          onBack={() => setStep(2)}
          onNext={() => void runStepSave(() => patchGeneral({ defaultPermissions: permissions }), 4)}
        />
      )}
      {step === 4 && (
        <Step4Extensions
          extensions={configurableExts}
          skippedExts={skippedExts}
          onSkip={(name) => setSkippedExts((s) => (s.includes(name) ? s : [...s, name]))}
          onUnskip={(name) => setSkippedExts((s) => s.filter((x) => x !== name))}
          onSnapshot={onSnapshot}
          onBack={() => setStep(3)}
          onNext={() => setStep(5)}
        />
      )}
      {step === 5 && (
        <Step5Ready
          providerLabel={draft.name || draft.id}
          baseUrl={draft.baseUrl}
          defaultModel={selectedModel || snapshot.general.defaultModel || ''}
          permissions={permissions}
          skippedExts={skippedExts}
          busy={busy}
          onBack={() => setStep(4)}
          onFinish={() => void runStepSave(() => completeOnboarding())}
        />
      )}
    </div>
  );
}
