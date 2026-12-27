import type { ExtensionGraphView, ExtensionNodeView, PluginGraphEdge } from '@quack/sdk';
import { createClient, toQuery } from '../api.ts';

export type ExtensionEdge = PluginGraphEdge;
export type ExtensionNode = ExtensionNodeView;
export type ExtensionGraphResponse = ExtensionGraphView;
export type InstallExtensionResponse = ExtensionGraphResponse & { installed: string };

const client = createClient('extensions');

export const getExtensionsGraph = () => client.get<ExtensionGraphResponse>('');
export const loadExtension = (name: string, includeDeps = true) =>
  client.post<ExtensionGraphResponse>(`${encodeURIComponent(name)}/load`, { includeDeps });
export const unloadExtension = (name: string, cascade = false) =>
  client.post<ExtensionGraphResponse>(`${encodeURIComponent(name)}/unload`, { cascade });
export const installExtension = (spec: string, load = true) =>
  client.post<InstallExtensionResponse>('install', { spec, load });
export const removeExtension = (name: string, cascade = false) =>
  client.del<ExtensionGraphResponse>(`${encodeURIComponent(name)}${toQuery({ cascade: cascade || undefined })}`);
