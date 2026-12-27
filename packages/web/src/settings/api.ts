import type {
  ConfigCategory, ConfigFieldDef, ConfigSnapshot, ExtensionConfigView, ProviderApi,
  ProviderConfigView, ProviderModelDef, ProviderTestResult, SecretRef, SecretRegistryEntry, SecretWrite,
} from '@quack/sdk/config-schema';
import { createClient } from '../api.ts';
import {
  getExtensionsGraph, installExtension, loadExtension, removeExtension, unloadExtension,
  type ExtensionGraphResponse, type ExtensionNode,
} from '../extensions-ui/api.ts';

export type {
  ConfigCategory, ConfigFieldDef, ConfigSnapshot, ExtensionConfigView, ExtensionGraphResponse,
  ExtensionNode, ProviderApi, ProviderConfigView, ProviderModelDef, ProviderTestResult,
  SecretRef, SecretRegistryEntry, SecretWrite,
};

export { getExtensionsGraph, installExtension as downloadExtension, loadExtension, removeExtension, unloadExtension };

export type GeneralPatch = { defaultModel?: string | null; fallbackModel?: string | null; defaultPermissions?: 'auto' | 'ask' };
export type ProviderWritePayload = {
  name?: string; baseUrl: string; api?: string; apis?: ProviderApi[];
  capacity?: number | null; models?: Record<string, ProviderModelDef>; hide?: string[]; apiKey?: SecretWrite;
};
export type ProviderTestPayload = { id?: string; baseUrl: string; api?: string; apiKey?: SecretWrite };
export type ExtensionConfigPatch = { values?: Record<string, unknown>; secrets?: Record<string, SecretWrite> };
export type ExtensionSearchResult = {
  name: string; version: string; description: string; spec?: string;
  author?: string; date?: string; links?: Record<string, unknown>;
};

const cfg = createClient('config');
const ext = createClient('extensions');

export const getConfig = () => cfg.get<ConfigSnapshot>('');
const refresh = (req: Promise<unknown>): Promise<ConfigSnapshot> => req.then(getConfig);

export const patchGeneral = (patch: GeneralPatch) => refresh(cfg.patch('general', patch));
export const upsertProvider = (id: string, body: ProviderWritePayload) => refresh(cfg.put(`providers/${encodeURIComponent(id)}`, body));
export const deleteProvider = (id: string) => refresh(cfg.del(`providers/${encodeURIComponent(id)}`));
export const testProvider = (body: ProviderTestPayload) => cfg.post<ProviderTestResult>('providers/test', body);
export const patchExtensionConfig = (name: string, patch: ExtensionConfigPatch) => refresh(cfg.patch(`extensions/${encodeURIComponent(name)}`, patch));
export const patchSecret = (scope: string, key: string, secret: SecretWrite): Promise<ConfigSnapshot> => {
  const path = `secrets/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`;
  return refresh(secret === null ? cfg.del(path) : cfg.put(path, secret));
};
export const rotateMasterKey = () => refresh(cfg.post('rotate-key', {}));
export const completeOnboarding = () => refresh(cfg.post('onboarding/complete', {}));

export async function searchExtensions(query: string): Promise<ExtensionSearchResult[]> {
  const raw = await ext.get<unknown>('search', { q: query.trim() || undefined });
  if (Array.isArray(raw)) return raw as ExtensionSearchResult[];
  if (raw && typeof raw === 'object') {
    const obj = raw as { results?: unknown; packages?: unknown };
    if (Array.isArray(obj.results)) return obj.results as ExtensionSearchResult[];
    if (Array.isArray(obj.packages)) return obj.packages as ExtensionSearchResult[];
  }
  return [];
}
