import type { ExtensionGraphView, ExtensionNodeView, PluginGraphEdge } from '@quack/sdk';
import { apiFetch, json } from '../api.ts';

export type ExtensionEdge = PluginGraphEdge;
export type ExtensionNode = ExtensionNodeView;
export type ExtensionGraphResponse = ExtensionGraphView;

export type InstallExtensionResponse = ExtensionGraphResponse & { installed: string };

const postJson = <T>(path: string, body: unknown) =>
  apiFetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => json<T>(r));

export const getExtensionsGraph = () => apiFetch('extensions').then((r) => json<ExtensionGraphResponse>(r));

export const loadExtension = (name: string, includeDeps = true) =>
  postJson<ExtensionGraphResponse>(`extensions/${encodeURIComponent(name)}/load`, { includeDeps });

export const unloadExtension = (name: string, cascade = false) =>
  postJson<ExtensionGraphResponse>(`extensions/${encodeURIComponent(name)}/unload`, { cascade });

export const installExtension = (spec: string, load = true) =>
  postJson<InstallExtensionResponse>('extensions/install', { spec, load });

export const removeExtension = (name: string, cascade = false) =>
  apiFetch(`extensions/${encodeURIComponent(name)}${cascade ? '?cascade=true' : ''}`, { method: 'DELETE' })
    .then((r) => json<ExtensionGraphResponse>(r));
