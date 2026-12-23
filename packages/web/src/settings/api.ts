import type {
  ConfigCategory,
  ConfigFieldDef,
  ConfigSnapshot,
  ExtensionConfigView,
  ProviderApi,
  ProviderConfigView,
  ProviderModelDef,
  ProviderTestResult,
  SecretRef,
  SecretRegistryEntry,
  SecretWrite,
} from '@quack/sdk/config-schema';
import { apiFetch, json } from '../api.ts';
import {
  getExtensionsGraph,
  installExtension,
  loadExtension,
  removeExtension,
  unloadExtension,
  type ExtensionGraphResponse,
  type ExtensionNode,
} from '../extensions-ui/api.ts';

export type {
  ConfigCategory,
  ConfigFieldDef,
  ConfigSnapshot,
  ExtensionConfigView,
  ExtensionGraphResponse,
  ExtensionNode,
  ProviderApi,
  ProviderConfigView,
  ProviderModelDef,
  ProviderTestResult,
  SecretRef,
  SecretRegistryEntry,
  SecretWrite,
};

export {
  getExtensionsGraph,
  installExtension as downloadExtension,
  loadExtension,
  removeExtension,
  unloadExtension,
};

export type GeneralPatch = {
  defaultModel?: string | null;
  fallbackModel?: string | null;
  defaultPermissions?: 'auto' | 'ask';
};

export type ProviderWritePayload = {
  name?: string;
  baseUrl: string;
  api?: string;
  apis?: ProviderApi[];
  capacity?: number | null;
  models?: Record<string, ProviderModelDef>;
  hide?: string[];
  apiKey?: SecretWrite;
};

export type ProviderTestPayload = {
  id?: string;
  baseUrl: string;
  api?: string;
  apiKey?: SecretWrite;
};

export type ExtensionConfigPatch = {
  values?: Record<string, unknown>;
  secrets?: Record<string, SecretWrite>;
};

export type ExtensionSearchResult = {
  name: string;
  version: string;
  description: string;
  spec?: string;
  author?: string;
  date?: string;
  links?: Record<string, unknown>;
};

const sendJson = <T>(path: string, method: string, body?: unknown): Promise<T> => {
  const payload = body === undefined && method === 'POST' ? {} : body;
  return apiFetch(path, {
    method,
    ...(payload !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) } : {}),
  }).then((r) => json<T>(r));
};

export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const getConfig = () => apiFetch('config').then((r) => json<ConfigSnapshot>(r));

const mutateAndRefresh = async (path: string, method: string, body?: unknown): Promise<ConfigSnapshot> => {
  await sendJson<unknown>(path, method, body);
  return getConfig();
};

export const patchGeneral = (patch: GeneralPatch) => mutateAndRefresh('config/general', 'PATCH', patch);

export const upsertProvider = (id: string, body: ProviderWritePayload) =>
  mutateAndRefresh(`config/providers/${encodeURIComponent(id)}`, 'PUT', body);

export const deleteProvider = (id: string) =>
  mutateAndRefresh(`config/providers/${encodeURIComponent(id)}`, 'DELETE');

export const testProvider = (body: ProviderTestPayload) =>
  sendJson<ProviderTestResult>('config/providers/test', 'POST', body);

export const patchExtensionConfig = (name: string, patch: ExtensionConfigPatch) =>
  mutateAndRefresh(`config/extensions/${encodeURIComponent(name)}`, 'PATCH', patch);

export const patchSecret = (scope: string, key: string, secret: SecretWrite): Promise<ConfigSnapshot> => {
  const path = `config/secrets/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`;
  return secret === null ? mutateAndRefresh(path, 'DELETE') : mutateAndRefresh(path, 'PUT', secret);
};

export const rotateMasterKey = () => mutateAndRefresh('config/rotate-key', 'POST', {});

export const completeOnboarding = () => mutateAndRefresh('config/onboarding/complete', 'POST', {});

export async function searchExtensions(query: string): Promise<ExtensionSearchResult[]> {
  const q = query.trim();
  const path = q ? `extensions/search?q=${encodeURIComponent(q)}` : 'extensions/search';
  const raw = await apiFetch(path).then((r) => json<unknown>(r));
  if (Array.isArray(raw)) return raw as ExtensionSearchResult[];
  if (raw && typeof raw === 'object') {
    const obj = raw as { results?: unknown; packages?: unknown };
    if (Array.isArray(obj.results)) return obj.results as ExtensionSearchResult[];
    if (Array.isArray(obj.packages)) return obj.packages as ExtensionSearchResult[];
  }
  return [];
}
