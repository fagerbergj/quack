import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge, Button, Card, PageHeader } from '../ui/index.ts';
import { errMsg, getConfig, type ConfigCategory, type ConfigSnapshot } from './api.ts';
import { ExtensionsSection } from './ExtensionsSection.tsx';
import { GeneralSection } from './GeneralSection.tsx';
import { OnboardingWizard } from './OnboardingWizard.tsx';
import { PermissionsSection } from './PermissionsSection.tsx';
import { ProvidersSection } from './ProvidersSection.tsx';
import { SecretsSection } from './SecretsSection.tsx';
import { SystemSection } from './SystemSection.tsx';

type CategoryMeta = { id: ConfigCategory; label: string; mobileLabel: string };

const CATEGORIES: readonly CategoryMeta[] = [
  { id: 'general', label: 'General', mobileLabel: 'General' },
  { id: 'models', label: 'Models & Providers', mobileLabel: 'Models' },
  { id: 'extensions', label: 'Extensions', mobileLabel: 'Extensions' },
  { id: 'permissions', label: 'Permissions & Safety', mobileLabel: 'Permissions' },
  { id: 'secrets', label: 'Secrets & Security', mobileLabel: 'Secrets' },
  { id: 'system', label: 'System', mobileLabel: 'System' },
];

const CATEGORY_LABELS: Record<ConfigCategory, string> = {
  general: 'General',
  models: 'Models & Providers',
  extensions: 'Extensions',
  permissions: 'Permissions & Safety',
  secrets: 'Secrets & Security',
  system: 'System',
};

type ParsedRoute = { category: ConfigCategory; extension?: string; provider?: string; field?: string };

const BUCKET_ALIASES: Record<string, ConfigCategory> = {
  general: 'general',
  models: 'models',
  providers: 'models',
  extensions: 'extensions',
  permissions: 'permissions',
  secrets: 'secrets',
  system: 'system',
};

function safeDecode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function parseSettingsHash(rawHash: string): ParsedRoute {
  const clean = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const [pathAndQuery, fieldAnchor] = clean.split('#');
  const [rawPath = '', rawQuery = ''] = (pathAndQuery ?? '').split('?');
  const field = new URLSearchParams(rawQuery).get('field') ?? (fieldAnchor || undefined);
  const parts = rawPath.split('/').filter(Boolean);

  if (parts[0] === 'extensions') {
    return { category: 'extensions', extension: safeDecode(parts[1]), field };
  }
  if (parts[0] === 'settings') {
    const rawBucket = parts[1];
    const bucket: ConfigCategory = rawBucket && Object.hasOwn(BUCKET_ALIASES, rawBucket) ? BUCKET_ALIASES[rawBucket]! : 'general';
    const sub = safeDecode(parts[2]);
    return {
      category: bucket,
      ...(bucket === 'extensions' && sub ? { extension: sub } : {}),
      ...(bucket === 'models' && sub ? { provider: sub } : {}),
      field,
    };
  }
  return { category: 'general', field };
}

function buildSettingsHash(category: ConfigCategory, sub?: string, field?: string): string {
  const base = category === 'general' && !sub ? '#/settings' : `#/settings/${category}${sub ? `/${encodeURIComponent(sub)}` : ''}`;
  return field ? `${base}?field=${encodeURIComponent(field)}` : base;
}

type SearchItem = {
  id: string;
  title: string;
  detail: string;
  category: ConfigCategory;
  extension?: string;
  provider?: string;
  field?: string;
  envVar?: string;
  advanced?: boolean;
  terms: string;
};

const STATIC_SEARCH_ITEMS: readonly SearchItem[] = [
  { id: 'gen-model', title: 'Default model', detail: 'Model used for new sessions', category: 'general', field: 'general.defaultModel', terms: 'default model primary llm' },
  { id: 'gen-fallback', title: 'Fallback model', detail: 'Secondary model when primary is unavailable', category: 'general', field: 'general.fallbackModel', terms: 'fallback model backup secondary' },
  { id: 'gen-theme', title: 'Appearance & Theme', detail: 'System, Light, or Dark theme', category: 'general', field: 'general.appearance', terms: 'appearance theme light dark system color' },
  { id: 'gen-notif', title: 'Notifications', detail: 'Push notifications for pending approvals and questions', category: 'general', field: 'general.notifications', terms: 'notifications push alerts bell' },
  { id: 'gen-nav', title: 'Navigation bar', detail: 'Sidebar and mobile bottom bar shortcuts', category: 'general', field: 'general.navigation', terms: 'navigation bottom bar sidebar pins' },
  { id: 'perm-mode', title: 'Default permissions', detail: 'Auto (default) or Ask before gated tool calls', category: 'permissions', field: 'permissions.defaultPermissions', terms: 'permissions safety auto ask approval gated' },
  { id: 'sec-master', title: 'Master encryption key', detail: 'Encryption key source, version, and rotation', category: 'secrets', field: 'secrets.masterKey', terms: 'master key encryption rotate security' },
  { id: 'sys-setup', title: 'First-run setup wizard', detail: 'Re-run guided provider and extension setup', category: 'system', field: 'system.setup', terms: 'setup onboarding wizard diagnostics' },
  { id: 'sys-about', title: 'About Quack', detail: 'Build version and configuration storage info', category: 'system', field: 'system.about', terms: 'about version build commit' },
];

function normalizeSnapshot(raw: Partial<ConfigSnapshot> | undefined): ConfigSnapshot {
  return {
    onboardingNeeded: Boolean(raw?.onboardingNeeded),
    general: {
      defaultPermissions: raw?.general?.defaultPermissions === 'ask' ? 'ask' : 'auto',
      ...(raw?.general?.defaultModel ? { defaultModel: raw.general.defaultModel } : {}),
      ...(raw?.general?.fallbackModel ? { fallbackModel: raw.general.fallbackModel } : {}),
    },
    providers: Array.isArray(raw?.providers) ? raw.providers : [],
    extensions: Array.isArray(raw?.extensions) ? raw.extensions : [],
    secrets: Array.isArray(raw?.secrets) ? raw.secrets : [],
    masterKey: raw?.masterKey ?? { source: 'auto', keyVersion: 1 },
  };
}

function buildSearchIndex(snapshot: ConfigSnapshot): SearchItem[] {
  const items: SearchItem[] = [...STATIC_SEARCH_ITEMS];
  for (const p of snapshot.providers) {
    const envName = p.apiKey?.source === 'env' ? p.apiKey.key : undefined;
    items.push({
      id: `prov-${p.id}`,
      title: p.name,
      detail: p.baseUrl,
      category: 'models',
      provider: p.id,
      field: `providers.${p.id}`,
      envVar: envName,
      terms: [p.name, p.id, p.baseUrl, p.api ?? '', envName ?? '', ...Object.keys(p.models)].join(' ').toLowerCase(),
    });
    items.push({
      id: `prov-cap-${p.id}`,
      title: `${p.name} — Concurrency capacity`,
      detail: 'Maximum concurrent model requests',
      category: 'models',
      provider: p.id,
      field: `providers.${p.id}.capacity`,
      advanced: true,
      terms: `${p.name} ${p.id} capacity concurrency limit advanced`.toLowerCase(),
    });
  }
  for (const ext of snapshot.extensions) {
    items.push({
      id: `ext-${ext.name}`,
      title: ext.name,
      detail: ext.description || 'Extension',
      category: 'extensions',
      extension: ext.name,
      field: `extensions.${ext.name}`,
      terms: `${ext.name} ${ext.description}`.toLowerCase(),
    });
    for (const def of ext.schema) {
      items.push({
        id: `ext-${ext.name}-${def.key}`,
        title: `${ext.name} · ${def.label}`,
        detail: def.description || def.key,
        category: 'extensions',
        extension: ext.name,
        field: `extensions.${ext.name}.${def.key}`,
        envVar: def.envVar,
        advanced: def.section === 'advanced',
        terms: [ext.name, def.label, def.key, def.description ?? '', def.envVar ?? '', ...(def.aliases ?? [])].join(' ').toLowerCase(),
      });
    }
  }
  for (const s of snapshot.secrets) {
    const refKey = s.ref.source !== 'stored' ? s.ref.key : '';
    items.push({
      id: `sec-${s.scope}-${s.key}`,
      title: s.label,
      detail: `Used by ${s.usedBy}`,
      category: 'secrets',
      field: `secrets.${s.scope}.${s.key}`,
      envVar: s.ref.source === 'env' ? s.ref.key : undefined,
      terms: `${s.label} ${s.usedBy} ${s.scope} ${s.key} ${refKey}`.toLowerCase(),
    });
  }
  return items;
}

function SettingsSearchBar({
  search,
  matches,
  onSearch,
  onPick,
}: {
  search: string;
  matches: readonly SearchItem[];
  onSearch: (q: string) => void;
  onPick: (item: SearchItem) => void;
}) {
  const trimmed = search.trim();
  return (
    <div className="relative min-w-0">
      <input
        type="search"
        aria-label="Search settings"
        value={search}
        onChange={(e) => onSearch(e.target.value)}
        placeholder="Search settings, extensions, providers, or env vars…"
        className="focus-ring min-h-11 w-full rounded-xl border border-line bg-surface px-3.5 text-[14px] text-ink shadow-card placeholder:text-muted sm:min-h-[38px] sm:text-[13.5px]"
      />
      {trimmed && (
        <Card padding="none" className="mt-1.5 overflow-hidden">
          {matches.length === 0 ? (
            <p className="m-0 px-3.5 py-3 text-xs text-muted">No settings match “{trimmed}”.</p>
          ) : (
            <ul role="listbox" aria-label="Matching settings" className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {matches.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => onPick(m)}
                    className="focus-ring flex w-full cursor-pointer items-start justify-between gap-3 border-0 bg-transparent px-3.5 py-2.5 text-left transition hover:bg-soft"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5 text-[13.5px] font-medium text-ink">
                        <span>{m.title}</span>
                        {m.advanced && <Badge tone="neutral" className="text-[10.5px]">Advanced</Badge>}
                        {m.envVar && <code className="rounded bg-soft px-1 font-mono text-[11px] text-ink-2">{m.envVar}</code>}
                      </span>
                      <span className="block truncate text-xs text-muted">{m.detail}</span>
                    </span>
                    <Badge tone="accent" className="flex-none text-[11px]">{CATEGORY_LABELS[m.category]}</Badge>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </div>
  );
}

function SettingsContent({
  category,
  snapshot,
  focusedExt,
  focusedProvider,
  highlightField,
  refreshing,
  onSnapshot,
  onFocusExt,
  onRefresh,
  onOpenWizard,
}: {
  category: ConfigCategory;
  snapshot: ConfigSnapshot;
  focusedExt?: string;
  focusedProvider?: string;
  highlightField?: string;
  refreshing: boolean;
  onSnapshot: (next: ConfigSnapshot) => void;
  onFocusExt: (name: string | undefined) => void;
  onRefresh: () => void;
  onOpenWizard: () => void;
}) {
  if (category === 'general') return <GeneralSection snapshot={snapshot} highlightField={highlightField} onSnapshot={onSnapshot} />;
  if (category === 'models') return <ProvidersSection snapshot={snapshot} focusedProvider={focusedProvider} highlightField={highlightField} onSnapshot={onSnapshot} />;
  if (category === 'extensions') {
    return (
      <ExtensionsSection
        snapshot={snapshot}
        focusedExtension={focusedExt}
        highlightField={highlightField}
        onFocusExtension={onFocusExt}
        onSnapshot={onSnapshot}
      />
    );
  }
  if (category === 'permissions') return <PermissionsSection snapshot={snapshot} highlightField={highlightField} onSnapshot={onSnapshot} />;
  if (category === 'secrets') return <SecretsSection snapshot={snapshot} highlightField={highlightField} onSnapshot={onSnapshot} />;
  return <SystemSection snapshot={snapshot} highlightField={highlightField} refreshing={refreshing} onRefresh={onRefresh} onOpenWizard={onOpenWizard} />;
}

type Props = {
  initialHash?: string;
  onOnboardingComplete?: () => void;
};

export function SettingsPage({ initialHash, onOnboardingComplete }: Props) {
  const [snapshot, setSnapshot] = useState<ConfigSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [manualWizard, setManualWizard] = useState(false);

  const initialRoute = parseSettingsHash(initialHash ?? window.location.hash);
  const [category, setCategory] = useState<ConfigCategory>(initialRoute.category);
  const [focusedExt, setFocusedExt] = useState<string | undefined>(initialRoute.extension);
  const [focusedProvider, setFocusedProvider] = useState<string | undefined>(initialRoute.provider);
  const [highlightField, setHighlightField] = useState<string | undefined>(initialRoute.field);
  const [search, setSearch] = useState('');

  useEffect(() => {
    let active = true;
    void getConfig().then(
      (data) => { if (active) { setSnapshot(normalizeSnapshot(data)); setLoading(false); setLoadError(''); } },
      (err) => { if (active) { setLoadError(errMsg(err)); setLoading(false); } },
    );
    return () => { active = false; };
  }, []);

  const refreshConfig = useCallback(async () => {
    setRefreshing(true);
    setLoadError('');
    try {
      setSnapshot(normalizeSnapshot(await getConfig()));
    } catch (err) {
      setLoadError(errMsg(err));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const onHash = () => {
      const h = window.location.hash;
      if (!h.startsWith('#/settings') && !h.startsWith('#/extensions')) return;
      const parsed = parseSettingsHash(h);
      setCategory(parsed.category);
      setFocusedExt(parsed.extension);
      setFocusedProvider(parsed.provider);
      setHighlightField(parsed.field);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = (nextCat: ConfigCategory, opts?: { extension?: string; provider?: string; field?: string }) => {
    setCategory(nextCat);
    setFocusedExt(opts?.extension);
    setFocusedProvider(opts?.provider);
    setHighlightField(opts?.field);
    const nextHash = buildSettingsHash(nextCat, opts?.extension ?? opts?.provider, opts?.field);
    if (window.location.hash !== nextHash) window.location.hash = nextHash;
  };

  const searchIndex = useMemo(() => (snapshot ? buildSearchIndex(snapshot) : []), [snapshot]);
  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? searchIndex.filter((item) => item.terms.includes(q)).slice(0, 12) : [];
  }, [searchIndex, search]);

  if (!snapshot) {
    return (
      <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-4 px-4 py-6 lg:py-8">
        <PageHeader title="Settings" desktopOnlyTitle />
        {loading ? (
          <p className="m-0 text-sm text-muted">Loading settings…</p>
        ) : (
          <Card className="flex flex-col items-start gap-3">
            <p role="alert" className="m-0 text-sm text-danger">{loadError || 'Unable to load settings.'}</p>
            <Button size="sm" variant="secondary" onClick={() => void refreshConfig()}>Retry</Button>
          </Card>
        )}
      </div>
    );
  }

  if (snapshot.onboardingNeeded || manualWizard) {
    return (
      <OnboardingWizard
        snapshot={snapshot}
        onSnapshot={setSnapshot}
        onCancel={manualWizard && !snapshot.onboardingNeeded ? () => setManualWizard(false) : undefined}
        onComplete={() => {
          setManualWizard(false);
          onOnboardingComplete?.();
        }}
      />
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[1040px] min-w-0 flex-col gap-4 px-3 py-4 sm:px-6 lg:py-8">
      <PageHeader title="Settings" desktopOnlyTitle />

      <SettingsSearchBar
        search={search}
        matches={matches}
        onSearch={setSearch}
        onPick={(m) => {
          navigate(m.category, { extension: m.extension, provider: m.provider, field: m.field });
          setSearch('');
        }}
      />

      {/* Mobile (<768px): single-row horizontally scrollable underline tab strip. */}
      <nav aria-label="Settings sections" className="flex flex-nowrap gap-1 overflow-x-auto border-b border-line md:hidden">
        {CATEGORIES.map((c) => (
          <button
            key={c.id}
            type="button"
            aria-current={category === c.id ? 'page' : undefined}
            onClick={() => navigate(c.id)}
            className={`focus-ring min-h-10 flex-none cursor-pointer border-0 border-b-2 bg-transparent px-3 py-2 text-[13px] whitespace-nowrap transition ${category === c.id ? 'border-accent font-semibold text-ink' : 'border-transparent font-medium text-muted hover:text-ink'}`}
          >
            {c.mobileLabel}
          </button>
        ))}
      </nav>

      {/* Desktop (>=768px): persistent 220px left rail + right content panel. */}
      <div className="min-w-0 md:grid md:grid-cols-[220px_minmax(0,1fr)] md:items-start md:gap-6">
        <nav aria-label="Settings categories" className="hidden md:flex md:flex-col md:gap-0.5">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-current={category === c.id ? 'page' : undefined}
              onClick={() => navigate(c.id)}
              className={`focus-ring flex min-h-9 w-full cursor-pointer items-center justify-between rounded-lg border-0 px-3 py-1.5 text-left text-[13.5px] transition ${category === c.id ? 'bg-soft font-semibold text-ink' : 'bg-transparent font-medium text-ink-2 hover:bg-soft/70 hover:text-ink'}`}
            >
              <span>{c.label}</span>
            </button>
          ))}
        </nav>

        <div className="min-w-0">
          <SettingsContent
            category={category}
            snapshot={snapshot}
            focusedExt={focusedExt}
            focusedProvider={focusedProvider}
            highlightField={highlightField}
            refreshing={refreshing}
            onSnapshot={setSnapshot}
            onFocusExt={(name) => navigate('extensions', { extension: name })}
            onRefresh={() => void refreshConfig()}
            onOpenWizard={() => setManualWizard(true)}
          />
        </div>
      </div>
    </div>
  );
}
