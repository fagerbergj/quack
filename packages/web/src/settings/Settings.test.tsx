import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonRes } from '../test-harness.ts';
import type { ConfigSnapshot, ExtensionGraphResponse, ProviderConfigView, SecretRef } from './api.ts';
import { OnboardingWizard } from './OnboardingWizard.tsx';
import { SecretInput } from './SecretInput.tsx';
import { SettingsPage } from './SettingsPage.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', window.location.pathname);
});

const makeSnapshot = (overrides: Partial<ConfigSnapshot> = {}): ConfigSnapshot => ({
  onboardingNeeded: false,
  general: { defaultModel: 'local/alpha-model', fallbackModel: undefined, defaultPermissions: 'auto' },
  providers: [{
    id: 'local', name: 'Local Server', baseUrl: 'http://localhost:11434/v1', api: 'openai-completions',
    models: { 'alpha-model': { contextWindow: 128_000 } }, hide: [],
    apiKey: { source: 'stored', hint: '••••a4f2', updatedAt: '2026-01-01T00:00:00Z' }, updatedAt: '2026-01-01T00:00:00Z',
  }],
  extensions: [
    {
      name: 'exa', description: 'Web search integration', loaded: true,
      schema: [
        { key: 'apiKey', label: 'Search API key', kind: 'secret', required: true, envVar: 'QUACK_EXA_API_KEY', aliases: ['web-search-token'] },
        { key: 'timeoutMs', label: 'Request timeout (ms)', kind: 'number', section: 'advanced', default: 5000, description: 'Maximum request wait time' },
      ],
      values: { timeoutMs: 5000 }, secrets: {}, missingRequired: ['apiKey'],
    },
    {
      name: 'memory', description: 'Long-term session memory', loaded: true,
      schema: [{ key: 'retentionDays', label: 'Retention days', kind: 'number', default: 30 }],
      values: { retentionDays: 30 }, secrets: {}, missingRequired: [],
    },
  ],
  secrets: [{ scope: 'provider:local', key: 'apiKey', label: 'Local Server API key', usedBy: 'Local Server', ref: { source: 'stored', hint: '••••a4f2', updatedAt: '2026-01-01T00:00:00Z' } }],
  masterKey: { source: 'file', keyVersion: 2, path: '/var/lib/quack/master.key' },
  ...overrides,
});

const nodeOf = (name: string, description: string) => ({
  name, source: 'builtin' as const, state: 'loaded' as const, description,
  requires: [], optional: [], peers: [], dependents: [], blockedBy: [], missingDeps: [],
  hasApp: true, hasSession: true, hasWorkflows: false, deployment: false, emits: [], listen: [], actions: [],
});

const SAMPLE_GRAPH: ExtensionGraphResponse = {
  nodes: [nodeOf('exa', 'Web search integration'), nodeOf('memory', 'Long-term session memory')],
  edges: [], loadOrder: ['memory', 'exa'], problems: [],
};

const TEST_PROVIDER_RESP = {
  ok: true, latencyMs: 42, detail: 'Endpoint reachable',
  models: [{ id: 'model-a', contextWindow: 128_000, toolsSupported: true }, { id: 'model-b', contextWindow: 32_000, toolsSupported: false }],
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
        if (ref) secrets[k] = ref; else delete secrets[k];
      }
      const missingRequired = ext.schema.filter((f) => f.required && (f.kind === 'secret' ? !secrets[f.key] : values[f.key] === undefined)).map((f) => f.key);
      return { ...ext, values, secrets, missingRequired };
    }),
  };
}

function applyProviderPut(state: ConfigSnapshot, id: string, body: Record<string, unknown>): ConfigSnapshot {
  const nextProv: ProviderConfigView = {
    id, name: (body.name as string | undefined) ?? id, baseUrl: body.baseUrl as string, api: body.api as string | undefined,
    capacity: (body.capacity as number | null | undefined) ?? undefined,
    models: (body.models as ProviderConfigView['models'] | undefined) ?? {},
    hide: (body.hide as string[] | undefined) ?? [], apiKey: toSecretRef(body.apiKey), updatedAt: '2026-01-02T00:00:00Z',
  };
  return { ...state, providers: [...state.providers.filter((p) => p.id !== id), nextProv] };
}

const callUrl = (input: string | URL | Request) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
const callBody = (init?: RequestInit) => (typeof init?.body === 'string' ? JSON.parse(init.body) : {}) as Record<string, unknown>;

function mockSettingsFetch(initial: ConfigSnapshot) {
  let state = structuredClone(initial);
  const handleConfig = (url: string, method: string, body: Record<string, unknown>): Response | null => {
    if (/(?:^|\/)config$/.test(url) && method === 'GET') return jsonRes(state);
    if (url.endsWith('config/general') && method === 'PATCH') {
      const defaultModel = body.defaultModel !== undefined ? ((body.defaultModel as string | null) ?? undefined) : state.general.defaultModel;
      const defaultPermissions = (body.defaultPermissions as 'auto' | 'ask' | undefined) ?? state.general.defaultPermissions;
      state = { ...state, general: { ...state.general, defaultModel, defaultPermissions } };
      return jsonRes({ general: state.general });
    }
    if (url.endsWith('config/providers/test') && method === 'POST') return jsonRes(TEST_PROVIDER_RESP);
    if (/config\/providers\/[^/]+$/.test(url) && method === 'PUT') {
      const id = decodeURIComponent(url.split('/').pop()!);
      state = applyProviderPut(state, id, body);
      return jsonRes({ provider: state.providers.find((p) => p.id === id) });
    }
    if (/config\/extensions\/[^/]+$/.test(url) && method === 'PATCH') {
      const name = decodeURIComponent(url.split('/').pop()!);
      state = applyExtensionPatch(state, name, body);
      return jsonRes({ extension: state.extensions.find((e) => e.name === name) });
    }
    if (url.endsWith('config/onboarding/complete') && method === 'POST') {
      state = { ...state, onboardingNeeded: false };
      return jsonRes({ onboardingNeeded: false });
    }
    return null;
  };

  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = callUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = callBody(init);
    const cfgResp = handleConfig(url, method, body);
    if (cfgResp) return cfgResp;
    if (/(?:^|\/)extensions$/.test(url) && method === 'GET') return jsonRes(SAMPLE_GRAPH);
    if (url.includes('extensions/search') && method === 'GET') return jsonRes({ results: [{ name: '@acme/quack-ext-weather', version: '1.2.0', author: 'acme', description: 'Weather forecast tools' }] });
    if (url.endsWith('extensions/install') && method === 'POST') return jsonRes({ installed: 'weather', ...SAMPLE_GRAPH }, 201);
    if (/extensions\/[^/]+(?:\?|$)/.test(url) && method === 'DELETE') return jsonRes(SAMPLE_GRAPH);
    if (url.endsWith('version') && method === 'GET') return jsonRes({ commit: 'abcdef123456', builtAt: '2026-01-01T00:00:00Z' });
    return jsonRes({});
  });
}

describe('SecretInput', () => {
  it('renders paired source+value row, enforces write-only Stored mode with no reveal button, and supports Env/File live status', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<SecretInput label="API key" current={{ source: 'stored', hint: '••••a4f2', updatedAt: '2026-01-01T00:00:00Z' }} onSave={onSave} />);
    const sourceSelect = screen.getByLabelText('API key source') as HTMLSelectElement;
    const input = screen.getByLabelText('API key') as HTMLInputElement;
    expect(sourceSelect.value).toBe('stored');
    expect(input.type).toBe('password');
    expect(input.placeholder).toBe('••••a4f2 (enter new value to replace)');
    expect(screen.queryByRole('button', { name: /reveal|show/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'sk-new-secret-value' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ source: 'stored', value: 'sk-new-secret-value' }));

    fireEvent.click(screen.getByRole('button', { name: 'Clear API key' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(null));

    rerender(<SecretInput label="API key" current={{ source: 'env', key: 'MY_API_KEY', resolved: true, updatedAt: '2026-01-01T00:00:00Z' }} onSave={onSave} />);
    expect(screen.getByText('Set')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'OTHER_API_KEY' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ source: 'env', key: 'OTHER_API_KEY' }));

    rerender(<SecretInput label="API key" current={{ source: 'file', key: '/run/secrets/api_key', resolved: false, updatedAt: '2026-01-01T00:00:00Z' }} onSave={onSave} />);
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
    const searchBox = await screen.findByRole('searchbox', { name: 'Search settings' });

    fireEvent.change(searchBox, { target: { value: 'QUACK_EXA_API_KEY' } });
    const list = screen.getByRole('list', { name: 'Matching settings' });
    expect(within(list).getByText(/exa — Search API key/)).toBeInTheDocument();
    expect(within(list).getByText('Extensions')).toBeInTheDocument();

    fireEvent.change(searchBox, { target: { value: 'Request timeout' } });
    const advOption = within(screen.getByRole('list', { name: 'Matching settings' })).getByRole('button', { name: /Request timeout/i });
    fireEvent.click(advOption);

    await screen.findByLabelText(/Request timeout \(ms\)/);
    expect(screen.getByText('Advanced').closest('details')).toHaveAttribute('open');
  });

  it('switches across all 6 categories directly via desktop rail and mobile select without scrolling strip', async () => {
    const fetchMock = mockSettingsFetch(makeSnapshot());
    render(<SettingsPage />);
    const rail = await screen.findByRole('navigation', { name: 'Settings categories' });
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
    const permGroup = await screen.findByRole('group', { name: 'Default permissions mode' });
    const autoBtn = within(permGroup).getByRole('button', { name: 'Auto' });
    const askBtn = within(permGroup).getByRole('button', { name: 'Ask' });
    expect(autoBtn).toHaveAttribute('aria-pressed', 'true');
    expect(askBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(askBtn);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('config/general'), expect.objectContaining({ method: 'PATCH' })));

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
    fireEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
    fireEvent.click(screen.getByRole('button', { name: 'Local OpenAI-compatible' }));
    fireEvent.change(screen.getByLabelText('Provider ID'), { target: { value: 'ollama' } });
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Ollama Local' } });

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(screen.getByText('Connected')).toHaveAttribute('title', '42 ms'));
    expect(screen.getByText(/2 models discovered/)).toBeInTheDocument();
    expect(screen.getByText(/do not report tool calling support|does not report tool calling support/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Import 2 discovered models' }));
    expect(screen.getByText('model-a')).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Add provider' }).at(-1)!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('config/providers/ollama'), expect.objectContaining({ method: 'PUT' })));
    expect(await screen.findByText('Ollama Local')).toBeInTheDocument();
  });

  it('supports unified Extensions Installed (schema form), Browse search/install, and Graph sub-tabs', async () => {
    const fetchMock = mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/extensions" />);
    await screen.findByText('exa');

    fireEvent.click(screen.getByRole('button', { name: 'Filter extensions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Needs setup' }));
    expect(screen.getByText('exa')).toBeInTheDocument();
    expect(screen.queryByText('memory')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Filter extensions (1 active)' }));
    expect(screen.getByRole('button', { name: 'Remove filter: Needs setup' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^exa/ }));
    fireEvent.change(screen.getByPlaceholderText('Enter secret'), { target: { value: 'exa-secret-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('config/extensions/exa'), expect.objectContaining({ method: 'PATCH' })));

    fireEvent.click(screen.getByRole('tab', { name: 'Browse' }));
    await screen.findByText('@acme/quack-ext-weather');
    expect(screen.getByRole('switch', { name: 'Load extension after installing' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search extension packages' }), { target: { value: 'weather' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('extensions/search?q=weather'), expect.anything()));

    const weatherRow = screen.getByText('@acme/quack-ext-weather').closest('li')!;
    fireEvent.click(within(weatherRow).getByRole('button', { name: 'Install' }));
    expect(within(weatherRow).getByText(/Runs server-side code/i)).toBeInTheDocument();
    expect(within(weatherRow).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('extensions/install'), expect.anything());

    fireEvent.click(within(weatherRow).getByRole('button', { name: 'Confirm install' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('extensions/install'), expect.objectContaining({ method: 'POST', body: JSON.stringify({ spec: '@acme/quack-ext-weather@1.2.0', load: true }) })));

    fireEvent.click(screen.getByRole('tab', { name: 'Graph' }));
    expect(await screen.findByRole('img', { name: 'Extension dependency graph' })).toBeInTheDocument();
  });

  it('handles malformed percent-encoding and prototype-key hashes without crashing', async () => {
    mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/extensions/%ZZ" />);
    expect(await screen.findByText('Web search integration')).toBeInTheDocument();
    cleanup();
    mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/toString" />);
    expect(await screen.findByRole('combobox', { name: /Default model/i })).toBeInTheDocument();
  });

  it('renders boolean schema fields as switches and gates downloaded extension removal behind ConfirmDialog', async () => {
    const snap = makeSnapshot({
      extensions: [
        {
          name: 'weather', description: 'Forecast tools', loaded: true,
          schema: [{ key: 'metric', label: 'Use metric units', kind: 'boolean', default: false }],
          values: { metric: false }, secrets: {}, missingRequired: [],
        },
      ],
    });
    const fetchMock = mockSettingsFetch(snap);
    const origImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (/(?:^|\/)extensions$/.test(callUrl(input)) && (!init?.method || init.method === 'GET')) {
        return jsonRes({
          ...SAMPLE_GRAPH,
          nodes: [{ ...nodeOf('weather', 'Forecast tools'), source: 'downloaded' as const }],
        });
      }
      return origImpl(input, init);
    });

    render(<SettingsPage initialHash="#/settings/extensions" />);
    fireEvent.click(await screen.findByRole('button', { name: /^weather/ }));
    const toggle = screen.getByRole('switch', { name: 'Use metric units' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('config/extensions/weather'),
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ values: { metric: true } }) }),
    ));

    fireEvent.click(screen.getByRole('button', { name: 'Actions for weather' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove “weather”?' });
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('extensions/weather'), expect.objectContaining({ method: 'DELETE' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove extension' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('extensions/weather'), expect.objectContaining({ method: 'DELETE' })));
  });

  it('omits provider id when testing an existing provider whose baseUrl origin changed', async () => {
    const fetchMock = mockSettingsFetch(makeSnapshot());
    render(<SettingsPage initialHash="#/settings/models" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Local Server/ }));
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
    const nav = await screen.findByRole('navigation', { name: 'Breadcrumb' });
    expect(nav).toHaveTextContent('Settings/Extensions/exa');
    expect(screen.getByText('Advanced').closest('details')).toHaveAttribute('open');
  });

  it('shows external env/file key health on collapsed provider rows and wraps failed test diagnostics below StatusStrip', async () => {
    const snap = makeSnapshot({
      providers: [
        {
          id: 'cloud', name: 'Cloud API', baseUrl: 'https://api.cloud.test/v1', api: 'openai-completions',
          models: { 'gpt-4o': {} }, hide: [],
          apiKey: { source: 'env', key: 'CLOUD_API_KEY', resolved: true, updatedAt: '2026-01-01T00:00:00Z' }, updatedAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'vault', name: 'Vault API', baseUrl: 'https://api.vault.test/v1', api: 'openai-completions',
          models: {}, hide: [],
          apiKey: { source: 'file', key: '/run/secrets/vault', resolved: false, updatedAt: '2026-01-01T00:00:00Z' }, updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    const longDiag = 'HTTP 401 Unauthorized from https://api.cloud.test/v1/models — verify CLOUD_API_KEY includes model read permissions';
    const fetchMock = mockSettingsFetch(snap);
    const origImpl = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (callUrl(input).endsWith('config/providers/test') && init?.method === 'POST') {
        return jsonRes({ ok: false, latencyMs: 88, detail: longDiag, models: [] });
      }
      return origImpl(input, init);
    });

    render(<SettingsPage initialHash="#/settings/models" />);
    const cloudRow = (await screen.findByText('Cloud API')).closest('li')!;
    expect(within(cloudRow).getByText('Env: CLOUD_API_KEY')).toBeInTheDocument();
    expect(within(cloudRow).getByRole('img', { name: 'Env: CLOUD_API_KEY (resolved)' })).toBeInTheDocument();

    const vaultRow = screen.getByText('Vault API').closest('li')!;
    expect(within(vaultRow).getByText('File: /run/secrets/vault')).toBeInTheDocument();
    expect(within(vaultRow).getByRole('img', { name: 'File: /run/secrets/vault (missing)' })).toBeInTheDocument();

    fireEvent.click(within(cloudRow).getByRole('button', { name: /^Cloud API/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Connection failed');
    expect(status).not.toHaveTextContent(longDiag);
    const detail = screen.getByText(longDiag);
    expect(detail.tagName).toBe('P');
  });
});

describe('OnboardingWizard', () => {
  it('walks through all 5 steps: requires Test before Next, defaults permissions to Auto, and completes onboarding', async () => {
    const initial = makeSnapshot({ onboardingNeeded: true, providers: [], general: { defaultPermissions: 'auto' } });
    const fetchMock = mockSettingsFetch(initial);
    const onComplete = vi.fn();
    render(<OnboardingWizard snapshot={initial} onSnapshot={vi.fn()} onComplete={onComplete} />);

    expect(screen.getByText('Step 1 of 5')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    const connected = await screen.findByText('Connected');
    expect(connected).toHaveAttribute('title', '42 ms');
    const nextBtn = screen.getByRole('button', { name: 'Next' });
    expect(nextBtn).toBeEnabled();
    expect(connected.compareDocumentPosition(nextBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(nextBtn);
    await screen.findByText('Step 2 of 5');
    const modelBtn = screen.getByRole('button', { name: /local\/model-a/ });
    expect(modelBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Step 3 of 5');
    const permGroup = screen.getByRole('group', { name: 'Permissions mode' });
    expect(within(permGroup).getByRole('button', { name: 'Auto' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText(/Appearance|Notifications/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Step 4 of 5');
    const exaRow = screen.getByText('exa').closest('li')!;
    fireEvent.click(within(exaRow).getByRole('button', { name: 'Skip' }));
    expect(within(exaRow).getByText('Skipped')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Step 5 of 5');
    expect(screen.getByText('http://localhost:11434/v1')).toBeInTheDocument();
    expect(screen.getByText('local/model-a')).toBeInTheDocument();
    expect(screen.getByText('exa')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Quack' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('config/onboarding/complete'), expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'content-type': 'application/json' }), body: '{}' })));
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
    await screen.findByText('Step 2 of 5');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await screen.findByText('Step 1 of 5');

    const apiKeyInput = screen.getByLabelText('API key') as HTMLInputElement;
    expect(apiKeyInput.value).toBe('');
    expect(apiKeyInput.placeholder).toContain('••••9999');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Step 2 of 5');
    const putCalls = fetchMock.mock.calls.filter(([input, init]) => callUrl(input).endsWith('config/providers/local') && init?.method === 'PUT');
    expect(putCalls).toHaveLength(2);
    expect(callBody(putCalls[0]![1]).apiKey).toEqual({ source: 'stored', value: 'sk-onboard-secret-9999' });
    expect(callBody(putCalls[1]![1]).apiKey).toBeUndefined();
  });
});
