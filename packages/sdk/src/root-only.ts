import type { Extension, ToolRegistration } from '@earendil-works/pi-durable';

const tools = new WeakSet<ToolRegistration>();
const extensions = new WeakSet<Extension>();

/** Marks a tool as belonging only to the root conversation so child conversations (subagents) omit it. */
export function rootOnlyTool<T extends ToolRegistration>(tool: T): T {
  tools.add(tool);
  return tool;
}

/** Marks an extension as belonging only to the root conversation so child conversations (subagents) omit it. */
export function rootOnlyExtension<T extends Extension>(extension: T): T {
  extensions.add(extension);
  return extension;
}

export const isRootOnlyTool = (tool: ToolRegistration): boolean => tools.has(tool);
export const isRootOnlyExtension = (extension: Extension): boolean => extensions.has(extension);
