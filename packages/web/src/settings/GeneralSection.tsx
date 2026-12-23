import { useMemo, useState } from 'react';
import { defaultProviderApi, isDecisionApi } from '@quack/sdk/config-schema';
import { listModels } from '../api.ts';
import { BottomBarSetting } from '../BottomBarSetting.tsx';
import { NotificationsSetting } from '../NotificationsSetting.tsx';
import { storedTheme, THEME_KEY } from '../Shell.tsx';
import { Card, Section, Segmented, Select } from '../ui/index.ts';
import { useLoad } from '../useLoad.ts';
import { errMsg, patchGeneral, type ConfigSnapshot } from './api.ts';

type ThemeChoice = 'system' | 'light' | 'dark';

const THEME_OPTIONS: ReadonlyArray<readonly [ThemeChoice, string]> = [
  ['system', 'System'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];

function applyTheme(choice: ThemeChoice) {
  const root = document.documentElement;
  try {
    if (choice === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Private mode or blocked storage: skip persistence.
  }
  if (choice === 'system') delete root.dataset.theme;
  else root.dataset.theme = choice;
}

function availableModels(snapshot: ConfigSnapshot): string[] {
  const out: string[] = [];
  for (const p of snapshot.providers) {
    const defaultApi = defaultProviderApi(p.apis, p.api);
    const hidden = new Set(p.hide);
    for (const [modelId, def] of Object.entries(p.models)) {
      if (!hidden.has(modelId) && !isDecisionApi(def.api ?? defaultApi)) out.push(`${p.id}/${modelId}`);
    }
  }
  return out;
}

function highlightCls(active: boolean): string {
  return active ? 'ring-2 ring-accent/60 rounded-xl' : '';
}

type Props = {
  snapshot: ConfigSnapshot;
  highlightField?: string;
  onSnapshot: (next: ConfigSnapshot) => void;
};

export function GeneralSection({ snapshot, highlightField, onSnapshot }: Props) {
  const [theme, setTheme] = useState<ThemeChoice>(() => (storedTheme() as ThemeChoice | null) ?? 'system');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const { data: liveModels } = useLoad(listModels, [], undefined);
  const models = useMemo(() => {
    const set = new Set(availableModels(snapshot));
    for (const m of liveModels?.models ?? []) set.add(m.name);
    return [...set];
  }, [snapshot, liveModels]);
  const defaultModel = snapshot.general.defaultModel ?? liveModels?.defaultModel ?? '';
  const fallbackModel = snapshot.general.fallbackModel ?? '';

  const modelChoices = useMemo(() => {
    const set = new Set(models);
    if (defaultModel) set.add(defaultModel);
    if (fallbackModel) set.add(fallbackModel);
    return [...set];
  }, [models, defaultModel, fallbackModel]);

  const updateModel = async (patch: { defaultModel?: string | null; fallbackModel?: string | null }) => {
    setBusy(true);
    setError('');
    try {
      const next = await patchGeneral(patch);
      onSnapshot(next);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Section title="Models" label="Default models">
        <Card className="flex flex-col gap-3.5">
          <div data-field-key="general.defaultModel" className={highlightCls(highlightField === 'general.defaultModel')}>
            <Select
              label="Default model"
              aria-label="Default model"
              hint="Used for new sessions when neither the session nor its agent chooses one."
              value={defaultModel}
              disabled={busy}
              onChange={(e) => void updateModel({ defaultModel: e.target.value || null })}
              className="w-full"
            >
              <option value="">{modelChoices.length ? 'Select a model…' : 'No models configured'}</option>
              {modelChoices.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </Select>
          </div>
          <div data-field-key="general.fallbackModel" className={highlightCls(highlightField === 'general.fallbackModel')}>
            <Select
              label="Fallback model"
              aria-label="Fallback model"
              hint="Optional secondary model used if the primary provider is unavailable."
              value={fallbackModel}
              disabled={busy}
              onChange={(e) => void updateModel({ fallbackModel: e.target.value || null })}
              className="w-full"
            >
              <option value="">None</option>
              {modelChoices.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </Select>
          </div>
          {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
        </Card>
      </Section>

      <Section title="Appearance" label="Appearance">
        <div data-field-key="general.appearance" className={highlightCls(highlightField === 'general.appearance')}>
          <Card className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="m-0 text-[14px] font-medium text-ink">Theme</p>
              <p className="m-0 text-xs text-muted">Stored on this device only.</p>
            </div>
            <Segmented
              label="Appearance"
              value={theme}
              options={THEME_OPTIONS}
              onChange={(v) => {
                applyTheme(v);
                setTheme(v);
              }}
            />
          </Card>
        </div>
      </Section>

      <div data-field-key="general.notifications" className={highlightCls(highlightField === 'general.notifications')}>
        <NotificationsSetting />
      </div>

      <div data-field-key="general.navigation" className={highlightCls(highlightField === 'general.navigation')}>
        <BottomBarSetting />
      </div>
    </div>
  );
}
