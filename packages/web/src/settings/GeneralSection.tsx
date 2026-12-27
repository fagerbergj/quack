import { useMemo, useState } from 'react';
import { defaultProviderApi, isDecisionApi } from '@quack/sdk/config-schema';
import { listModels } from '../api.ts';
import { BottomBarSetting } from '../BottomBarSetting.tsx';
import { errMsg } from '../format.ts';
import { NotificationsSetting } from '../NotificationsSetting.tsx';
import { storedTheme, THEME_KEY } from '../Shell.tsx';
import { Alert, Card, Section, Segmented, Select } from '../ui/index.ts';
import { useLoad } from '../useLoad.ts';
import { patchGeneral, type ConfigSnapshot } from './api.ts';

type ThemeChoice = 'system' | 'light' | 'dark';
const THEME_OPTIONS: ReadonlyArray<readonly [ThemeChoice, string]> = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']];

function applyTheme(choice: ThemeChoice) {
  try {
    if (choice === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch { /* blocked storage */ }
  if (choice === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;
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

const ring = (active: boolean) => (active ? 'ring-2 ring-accent/60 rounded-xl' : '');

export function GeneralSection({ snapshot, highlightField, onSnapshot }: {
  snapshot: ConfigSnapshot; highlightField?: string; onSnapshot: (next: ConfigSnapshot) => void;
}) {
  const [theme, setTheme] = useState<ThemeChoice>(() => (storedTheme() as ThemeChoice | null) ?? 'system');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { data: liveModels } = useLoad(listModels, [], undefined);
  const defaultModel = snapshot.general.defaultModel ?? liveModels?.defaultModel ?? '';
  const fallbackModel = snapshot.general.fallbackModel ?? '';

  const modelChoices = useMemo(() => {
    const set = new Set(availableModels(snapshot));
    for (const m of liveModels?.models ?? []) set.add(m.name);
    if (defaultModel) set.add(defaultModel);
    if (fallbackModel) set.add(fallbackModel);
    return [...set];
  }, [snapshot, liveModels, defaultModel, fallbackModel]);

  const updateModel = async (patch: { defaultModel?: string | null; fallbackModel?: string | null }) => {
    setBusy(true);
    setError('');
    try {
      onSnapshot(await patchGeneral(patch));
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
          <div data-field-key="general.defaultModel" className={ring(highlightField === 'general.defaultModel')}>
            <Select label="Default model" aria-label="Default model" hint="Used when a session or agent doesn't specify one." value={defaultModel} disabled={busy} onChange={(e) => void updateModel({ defaultModel: e.target.value || null })} className="w-full">
              <option value="">{modelChoices.length ? 'Select a model…' : 'No models configured'}</option>
              {modelChoices.map((m) => <option key={m} value={m}>{m}</option>)}
            </Select>
          </div>
          <div data-field-key="general.fallbackModel" className={ring(highlightField === 'general.fallbackModel')}>
            <Select label="Fallback model" aria-label="Fallback model" hint="Used if the primary provider is unavailable." value={fallbackModel} disabled={busy} onChange={(e) => void updateModel({ fallbackModel: e.target.value || null })} className="w-full">
              <option value="">None</option>
              {modelChoices.map((m) => <option key={m} value={m}>{m}</option>)}
            </Select>
          </div>
          {error && <Alert>{error}</Alert>}
        </Card>
      </Section>

      <Section title="Appearance" label="Appearance">
        <div data-field-key="general.appearance" className={ring(highlightField === 'general.appearance')}>
          <Card className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="m-0 text-[14px] font-medium text-ink">Theme</p>
              <p className="m-0 text-xs text-muted">Stored on this device only.</p>
            </div>
            <Segmented label="Appearance" value={theme} options={THEME_OPTIONS} onChange={(v) => { applyTheme(v); setTheme(v); }} />
          </Card>
        </div>
      </Section>

      <div data-field-key="general.notifications" className={ring(highlightField === 'general.notifications')}>
        <NotificationsSetting />
      </div>
      <div data-field-key="general.navigation" className={ring(highlightField === 'general.navigation')}>
        <BottomBarSetting />
      </div>
    </div>
  );
}
