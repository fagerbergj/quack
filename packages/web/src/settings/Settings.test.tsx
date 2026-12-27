import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigSnapshot, ExtensionGraphResponse, ProviderConfigView, SecretRef } from './api.ts';
import { OnboardingWizard } from './OnboardingWizard.tsx';
import { SecretInput } from './SecretInput.tsx';
import { SettingsPage } from './SettingsPage.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', window.location.pathname);
});

function makeSnapshot(overrides: Partial<ConfigSnapshot> = {}): ConfigSnapshot {
  return {
    onboardingNeeded: false,
    general: { defaultModel: 'local/alpha-model', fallbackModel: undefined, defaultPermissions: 'auto' },
    providers: [
      {
        id: 'local',
        name: 'Local Server',
        baseUrl: 'http://localhost:11434/v1',
        api: 'openai-completions',
        models: { 'alpha-model': { contextWindow: 128_000 } },
        hide: [],
        apiKey: { source: 'stored', hint: '••••a4f2', updatedAt: '2026-01-01T00:00:00Z' },
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
    extensions: [
      {
        name: 'exa',
        description: 'Web search integration',
        loaded: true,
        schema: [
          {
            key: 'apiKey',
            label: 'Search API key',
            kind: 'secret',
            required: true,
            envVar: 'QUACK_EXA_API_KEY',
            aliases: ['web-search-token'],
          },
          {
            key: 'timeoutMs',
            label: 'Request timeout (ms)',
            kind: 'number',
            section: 'advanced',
            default: 5000,
            description: 'Maximum request wait time',
          },
        ],
        values: { timeoutMs: 5000 },
        secrets: {},
        missingRequired: ['apiKey'],
      },
      {
        name: 'memory',
        description: 'Long-term session memory',
        loaded: true,
        schema: [{ key: 'retentionDays', label: 'Retention days', kind: 'number', default: 30 }],
        values: { retentionDays: 30 },
        secrets: {},
        missingRequired: [],
      },
    ],
    secrets: [
      {
        scope: 'provider:local',
        key: 'apiKey',
        label: 'Local Server API key',
        usedBy: 'Local Server',
        ref: { source: 'stored', hint: '••••a4f2', updatedAt: '2026-01-01T00:00:00Z' },
      },
    ],
    masterKey: { source: 'file', keyVersion: 2, path: '/var/lib/quack/master.key' },
    ...overrides,
  };
}

const SAMPLE_GRAPH: ExtensionGraphResponse = {
  nodes: [
    {
      name: 'exa', source: 'builtin', state: 'loaded', description: 'Web search integration',
      requires: [], optional: [], peers: [], dependents: [], blockedBy: [], missingDeps: [],
      hasApp: true, hasSession: true, hasWorkflows: false, deployment: false, emits: [], listen: [], actions: [],
    },
    {
      name: 'memory', source: 'builtin', state: 'loaded', description: 'Long-term session memory',
      requires: [], optional: [], peers: [], dependents: [], blockedBy: [], missingDeps: [],
      hasApp: true, hasSession: true, hasWorkflows: false, deployment: false, emits: [], listen: [], actions: [],
    },
  ],
  edges: [],
  loadOrder: ['memory', 'exa'],
  problems: [],
};

function toSecretRef(write: unknown): SecretRef | undefined {
  if (!write || typeof write !== 'object') return undefined;
  const w = write as { source: string; key?: string };
  if (w.source === 'stored') return { source: 'stored', hint: '••••9999', updatedAt: '2026-01-02T00:00:00Z' };
  return { source: w.source as 'env' | 'file', key: w.key ?? '', resolved: true, updatedAt: '2026-01-02T00:00:00Z' };
}

function applyExtensionPatch(state: ConfigSnapshot, name: string, body: Record<string, unknown>): ConfigSnapshot {
  const patchVals = body.values as Record<string, unknown> | undefined;
  const patchSecs = body.secrets as Record<string, unknown> | undefined;
  return {
    ...state,
    extensions: state.extensions.map((ext) => {
      if (ext.name !== name) return ext;
      const values = { ...ext.values, ...patchVals };
      const secrets = { ...ext.secrets };
      for (const [k, v] of Object.entries(patchSecs ?? {})) {
        const ref = toSecretRef(v);
        if (ref) secrets[k] = ref;
        else delete secrets[k];
      }
      const missingRequired = ext.schema
        .filter((f) => f.required && (f.kind === 'secret' ? !secrets[f.key] : values[f.key] === undefined))
        .map((f) => f.key);
      return { ...ext, values, secrets, missingRequired };
    }),
  };
}

function applyProviderPut(state: ConfigSnapshot, id: string, body: Record<string, unknown>): ConfigSnapshot {
  const nextProv: ProviderConfigView = {
    id,
    name: (body.name as string | undefined) ?? id,
    baseUrl: body.baseUrl as string,
    api: body.api as string | undefined,
    capacity: (body.capacity as number | null | undefined) ?? undefined,
    models: (body.models as ProviderConfigView['models'] | undefined) ?? {},
    hide: (body.hide as string[] | undefined) ?? [],
    apiKey: toSecretRef(body.apiKey),
    updatedAt: '2026-01-02T00:00:00Z',
  };
  return { ...state, providers: [...state.providers.filter((p) => p.id !== id), nextProv] };
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status });
}

function applyGeneralPatch(state: ConfigSnapshot, body: Record<string, unknown>): ConfigSnapshot {
  const defaultModel = body.defaultModel !== undefined ? ((body.defaultModel as string | null) ?? undefined) : state.general.defaultModel;
  const defaultPermissions = (body.defaultPermissions as 'auto' | 'ask' | undefined) ?? state.general.defaultPermissions;
  return { ...state, general: { ...state.general, defaultModel, defaultPermissions } };
}

const TEST_PROVIDER_RESP = {
  ok: true,
  latencyMs: 42,
  detail: 'Endpoint reachable',
  models: [
    { id: 'model-a', contextWindow: 128_000, toolsSupported: true },
    { id: 'model-b', contextWindow: 32_000, toolsSupported: false },
  ],
};

function callUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function callBody(init?: RequestInit): Record<string, unknown> {
  return (typeof init?.body === 'string' ? JSON.parse(init.body) : {}) as Record<string, unknown>;
}

function mockSettingsFetch(initial: ConfigSnapshot) {
  let state = structuredClone(initial);
  const handleConfig = (url: string, method: string, body: Record<string, unknown>): Response | null => {
    if (/(?:^|\/)config$/.test(url) && method === 'GET') return jsonResp(state);
    if (url.endsWith('config/general') && method === 'PATCH') {
      state = applyGeneralPatch(state, body);
      return jsonResp({ general: state.general });
    }
    if (url.endsWith('config/providers/test') && method === 'POST') return jsonResp(TEST_PROVIDER_RESP);
    if (/config\/providers\/[^/]+$/.test(url) && method === 'PUT') {
      const id = decodeURIComponent(url.split('/').pop()!);
      state = applyProviderPut(state, id, body);
      return jsonResp({ provider: state.providers.find((p) => p.id === id) });
    }
    if (/config\/extensions\/[^/]+$/.test(url) && method === 'PATCH') {
      const name = decodeURIComponent(url.split('/').pop()!);
      state = applyExtensionPatch(state, name, body);
      return jsonResp({ extension: state.extensions.find((e) => e.name === name) });
    }
    if (url.endsWith('config/onboarding/complete') && method === 'POST') {
      state = { ...state, onboardingNeeded: false };
      return jsonResp({ onboardingNeeded: false });
    }
    return null;
  };

  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = (typeof init?.body === 'string' ? JSON.parse(init.body) : {}) as Record<string, unknown>;
    const cfgResp = handleConfig(url, method, body);
    if (cfgResp) return cfgResp;
    if (/(?:^|\/)extensions$/.test(url) && method === 'GET') return jsonResp(SAMPLE_GRAPH);
    if (url.includes('extensions/search') && method === 'GET') {
      return jsonResp({
        results: [{ name: '@acme/quack-ext-weather', version: '1.2.0', author: 'acme', description: 'Weather forecast tools' }],
      });
    }
    if (url.endsWith('extensions/install') && method === 'POST') return jsonResp({ installed: 'weather', ...SAMPLE_GRAPH }, 201);
    if (url.endsWith('version') && method === 'GET') return jsonResp({ commit: 'abcdef123456', builtAt: '2026-01-01T00:00:00Z' });
    return jsonResp({});
  });
}

describe('SecretInput', () => {
  it('renders paired source+value row, enforces write-only Stored mode with no reveal button, and supports Env/File live status', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <SecretInput
        label="API key"
        current={{ source: 'stored', hint: '••••a4f2', updatedAt: '2026-01-01T00:00:00Z' }}
        onSave={onSave}
      />,
    );

    const sourceSelect = screen.getByLabelText('API key source') as HTMLSelectElement;
    const input = screen.getByLabelText('API key') as HTMLInputElement;
    expect(sourceSelect.value).toBe('stored');
    expect(input.type).toBe('password');
    expect(input.placeholder).toBe('••••a4f2 (enter new value to replace)');

    // Write-only: no reveal button, and Save appears only after edit.
    expect(screen.queryByRole('button', { name: /reveal|show/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'sk-new-secret-value' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ source: 'stored', value: 'sk-new-secret-value' }));

    fireEvent.click(screen.getByRole('button', { name: 'Clear API key' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(null));

    rerender(
      <SecretInput
        label="API key"
        current={{ source: 'env', key: 'MY_API_KEY', resolved: true, updatedAt: '2026-01-01T00:00:00Z' }}
        onSave={onSave}
      />,
    );
    expect(screen.getByText('Set')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'OTHER_API_KEY' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ source: 'env', key: 'OTHER_API_KEY' }));

    rerender(
      <SecretInput
        label="API key"
        current={{ source: 'file', key: '/run/secrets/api_key', resolved: false, updatedAt: '2026-01-01T00:00:00Z' }}
        onSave={onSave}
      />,
    );
    expect(screen.getByText('Missing')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: '/run/secrets/new_key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ source: 'file', key: '/run/secrets/new_key' }));
  });

  it('clears value, swaps DOM input node on source switch, and sets password-manager ignore attributes', () => {
    const onChange = vi.fn();
    render(<SecretInput label="Token" onChange={onChange} />);

    const sourceSelect = screen.getByLabelText('Token source') as HTMLSelectElement;
    const storedInput = screen.getByLabelText('Token') as HTMLInputElement;
    expect(storedInput.getAttribute('autocorrect')).toBe('off');
    expect(storedInput.getAttribute('autocapitalize')).toBe('off');
    expect(storedInput.hasAttribute('data-1p-ignore')).toBe(true);
    expect(storedInput.getAttribute('data-lpignore')).toBe('true');
    expect(storedInput.getAttribute('data-bwignore')).toBe('true');

    fireEvent.change(storedInput, { target: { value: 'sk-draft-secret' } });
    expect(storedInput.value).toBe('sk-draft-secret');

    fireEvent.change(sourceSelect, { target: { value: 'env' } });
    const envInput = screen.getByLabelText('Token') as HTMLInputElement;
    expect(envInput).not.toBe(storedInput);
    expect(envInput.value).toBe('');
    expect(envInput.type).toBe('text');
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });
});

describe('SettingsPage', () => {
  it('supports global search across buckets (env var & hidden Advanced field) and auto-expands target fold', async () => {
    mockSettingsFetch(makeSnapshot());
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search settings' })).toBeInTheDocument());

    const searchBox = screen.getByRole('searchbox', { name: 'Search settings' });

    fireEvent.change(searchBox, { target: { value: 'QUACK_EXA_API_KEY' } });
    const listbox = screen.getByRole('listbox', { name: 'Matching settings' });
    expect(within(listbox).getByText(/exa — Search API key/)).toBeInTheDocument();
    expect(within(listbox).getByText('Extensions')).toBeInTheDocument();

    fireEvent.change(searchBox, { target: { value: 'Request timeout' } });
    const advOption = within(screen.getByRole('listbox', { name: 'Matching settings' })).getByRole('button', {
      name: /Request timeout/i,
    });
    expect(advOption).toHaveTextContent('Advanced');
    fireEvent.click(advOption);

    await waitFor(() => expect(screen.getByLabelText(/Request timeout \(ms\)/)).toBeInTheDocument());
    expect(screen.getByText('Advanced').closest('details')).toHaveAttribute('open');
  });

  it('switches across all 6 categories directly via desktop rail and mobile select without scrolling strip', async () => {
    const fetchMock = mockSettingsFetch(makeSnapshot());
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByRole('navigation', { name: 'Settings categories' })).toBeInTheDocument());

    const rail = screen.getByRole('navigation', { name: 'Settings categories' });
    const mobilePicker = screen.getByRole('combobox', { name: 'Settings section' }) as HTMLSelectElement;
    expect(within(mobilePicker).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'General', 'Models & Providers', 'Extensions', 'Permissions & Safety', 'Secrets & Security', 'System',
    ]);
    expect(screen.queryByRole('navigation', { name: 'Settings sections' })).not.toBeInTheDocument();

    expect(screen.getByRole('combobox', { name: /Default model/i })).toBeInTheDocument();

    fireEvent.change(mobilePicker, { target: { value: 'models' } });
    expect(await screen.findByText('Local Server')).toBeInTheDocument();

    fireEvent.click(within(rail).getByRole('button', { name: 'Extensions' }));
    expect(await screen.findByText('Web search integration')).toBeInTheDocument();

    fireEvent.click(within(rail).getByRole('button', { name: 'Permissions & Safety' }));
    const radios = (await screen.findAllByRole('radio')) as HTMLInputElement[];
    expect(radios[0]!.value).toBe('auto');
    expect(radios[0]!.checked).toBe(true);
    expect(radios[1]!.value).toBe('ask');
    fireEvent.click(radios[1]!);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('config/general'), expect.objectContaining({ method: 'PATCH' })),
    );

    fireEvent.click(within(rail).getByRole('button', { name: 'Secrets & Security' }));
    expect(await screen.findByText('Key file')).toBeInTheDocument();
    expect(screen.queryByText('/var/lib/quack/master.key')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rotate key' })).toBeDisabled();
    expect(screen.getByText(/rotated externally/i)).toBeInTheDocument();
    expect(screen.getByText('Local Server API key')).toBeInTheDocument();

    fireEvent.click(within(rail).getByRole('button', { name: 'System' }));
    expect(await screen.findByRole('button', { name: 'Run setup wizard' })).toBeInTheDocument();
  });

  it('adds, tests, imports models, and saves a provider in Models & Providers', async () => {
    const fetchMock = mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/models" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add provider' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    fireEvent.click(screen.getByRole('button', { name: 'Local OpenAI-compatible' }));
    fireEvent.change(screen.getByLabelText('Provider ID'), { target: { value: 'ollama' } });
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Ollama Local' } });

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(screen.getByText('Connected')).toHaveAttribute('title', '42 ms'));
    expect(screen.getByText(/2 models discovered/)).toBeInTheDocument();
    expect(screen.getByText(/do not report tool calling support|does not report tool calling support/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Import 2 discovered models' }));
    expect(screen.getByText('model-a')).toBeInTheDocument();

    const addButtons = screen.getAllByRole('button', { name: 'Add provider' });
    fireEvent.click(addButtons[addButtons.length - 1]!);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('config/providers/ollama'), expect.objectContaining({ method: 'PUT' })),
    );
    await waitFor(() => expect(screen.getByText('Ollama Local')).toBeInTheDocument());
  });

  it('supports unified Extensions Installed (schema form), Browse search/install, and Graph sub-tabs', async () => {
    const fetchMock = mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/extensions" />);
    await waitFor(() => expect(screen.getByText('exa')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Filter extensions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Needs setup' }));
    expect(screen.getByText('exa')).toBeInTheDocument();
    expect(screen.queryByText('memory')).not.toBeInTheDocument();

    // Collapsing the filter panel shows a removable active filter chip.
    fireEvent.click(screen.getByRole('button', { name: 'Filter extensions (1 active)' }));
    expect(screen.getByRole('button', { name: 'Remove filter: Needs setup' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
    fireEvent.change(screen.getByPlaceholderText('Enter secret'), { target: { value: 'exa-secret-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('config/extensions/exa'), expect.objectContaining({ method: 'PATCH' })),
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Browse' }));
    await waitFor(() => expect(screen.getByText('@acme/quack-ext-weather')).toBeInTheDocument());
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search extension packages' }), { target: { value: 'weather' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('extensions/search?q=weather'), expect.anything()),
    );

    const weatherRow = screen.getByText('@acme/quack-ext-weather').closest('li')!;
    fireEvent.click(within(weatherRow).getByRole('button', { name: 'Install' }));
    expect(within(weatherRow).getByText(/Runs server-side code/i)).toBeInTheDocument();
    expect(within(weatherRow).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('extensions/install'), expect.anything());

    fireEvent.click(within(weatherRow).getByRole('button', { name: 'Confirm install' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('extensions/install'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ spec: '@acme/quack-ext-weather@1.2.0', load: true }),
        }),
      ),
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Graph' }));
    await waitFor(() => expect(screen.getByRole('img', { name: 'Extension dependency graph' })).toBeInTheDocument());
  });

  it('handles malformed percent-encoding and prototype-key hashes without crashing', async () => {
    mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/extensions/%ZZ" />);
    await waitFor(() => expect(screen.getByText('Web search integration')).toBeInTheDocument());
    cleanup();

    mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/toString" />);
    await waitFor(() => expect(screen.getByRole('combobox', { name: /Default model/i })).toBeInTheDocument());
  });

  it('omits provider id when testing an existing provider whose baseUrl origin changed', async () => {
    const fetchMock = mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/models" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Configure' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://other.example/v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

    await waitFor(() => expect(screen.getByText('Connected')).toHaveAttribute('title', '42 ms'));
    const testCall = fetchMock.mock.calls.find(([input]) => callUrl(input).endsWith('config/providers/test'));
    expect(testCall).toBeDefined();
    const sentBody = callBody(testCall![1]);
    expect(sentBody.id).toBeUndefined();
    expect(sentBody.baseUrl).toBe('https://other.example/v1');
  });

  it('supports deep-link hash routing to a nested extension and advanced field with breadcrumbs', async () => {
    mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/extensions/exa?field=extensions.exa.timeoutMs" />);
    await waitFor(() => expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeInTheDocument());

    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('Settings/Extensions/exa');
    expect(screen.getByText('Advanced').closest('details')).toHaveAttribute('open');
  });
});

describe('OnboardingWizard', () => {
  it('walks through all 5 steps: requires Test before Next, defaults permissions to Auto, and completes onboarding', async () => {
    const initial = makeSnapshot({ onboardingNeeded: true, providers: [], general: { defaultPermissions: 'auto' } });
    const fetchMock = mockSettingsFetch(initial);
    const onSnapshot = vi.fn();
    const onComplete = vi.fn();

    render(<OnboardingWizard snapshot={initial} onSnapshot={onSnapshot} onComplete={onComplete} />);

    expect(screen.getByText('Step 1 of 5')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(screen.getByText('Connected')).toHaveAttribute('title', '42 ms'));
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('Step 2 of 5')).toBeInTheDocument());

    expect(screen.getByText('local/model-a')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('Step 3 of 5')).toBeInTheDocument());

    const autoRadio = screen.getByDisplayValue('auto') as HTMLInputElement;
    expect(autoRadio.checked).toBe(true);
    expect(screen.queryByText(/Appearance|Notifications/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('Step 4 of 5')).toBeInTheDocument());

    const exaRow = screen.getByText('exa').closest('li')!;
    fireEvent.click(within(exaRow).getByRole('button', { name: 'Skip' }));
    expect(within(exaRow).getByText('Skipped')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('Step 5 of 5')).toBeInTheDocument());

    expect(screen.getByText(/Doctor tracks any skipped/i)).toBeInTheDocument();
    expect(screen.getByText('local/model-a')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Quack' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('config/onboarding/complete'),
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'content-type': 'application/json' }),
          body: '{}',
        }),
      ),
    );
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('clears plaintext apiKeyDraft after saving Step 1 and shows saved SecretRef when navigating back', async () => {
    const initial = makeSnapshot({ onboardingNeeded: true, providers: [], general: { defaultPermissions: 'auto' } });
    const fetchMock = mockSettingsFetch(initial);

    function StatefulWizard() {
      const [snap, setSnap] = useState(initial);
      return <OnboardingWizard snapshot={snap} onSnapshot={setSnap} onComplete={vi.fn()} />;
    }

    render(<StatefulWizard />);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-onboard-secret-9999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('Step 2 of 5')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.getByText('Step 1 of 5')).toBeInTheDocument());

    const apiKeyInput = screen.getByLabelText('API key') as HTMLInputElement;
    expect(apiKeyInput.value).toBe('');
    expect(apiKeyInput.placeholder).toContain('••••9999');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('Step 2 of 5')).toBeInTheDocument());

    const putCalls = fetchMock.mock.calls.filter(([input, init]) => callUrl(input).endsWith('config/providers/local') && init?.method === 'PUT');
    expect(putCalls).toHaveLength(2);
    expect(callBody(putCalls[0]![1]).apiKey).toEqual({ source: 'stored', value: 'sk-onboard-secret-9999' });
    expect(callBody(putCalls[1]![1]).apiKey).toBeUndefined();
  });
});
