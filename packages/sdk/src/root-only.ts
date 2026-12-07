import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';

const toolNames = new Set<string>();
const extensions = new WeakSet<Extension>();

/** Marks a tool as belonging only to the root conversation so child conversations (subagents) omit it by name. */
export function rootOnlyTool<T extends ToolRegistration>(tool: T): T {
  toolNames.add(tool.name);
  return tool;
}

/** Marks an extension as belonging only to the root conversation so child conversations (subagents) omit it. */
export function rootOnlyExtension<T extends Extension>(extension: T): T {
  extensions.add(extension);
  return extension;
}

export const isRootOnlyTool = (tool: ToolRegistration): boolean => toolNames.has(tool.name);
export const isRootOnlyExtension = (extension: Extension): boolean => extensions.has(extension);
