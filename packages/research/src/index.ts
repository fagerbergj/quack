import { defineExtension, type Extension, type ToolRegistration } from '@earendil-works/pi-durable';
import { judged } from '@quack/judge';
import { artifactsExtension, deferredFromConfig, deferTools } from '@quack/sdk';
import { reportDeclaration, reportInputs, reportKind, researchRubric } from './report.ts';
import { readSourceTool, webFetchTool, webSearchTool, type ResearchConfig } from './tools.ts';

export { inputsOf, parseReport, recordedReportInputs, reportDeclaration, reportInputs, reportKind, researchRubric, validateReport } from './report.ts';
export { isPublicAddress, safeGet } from './net.ts';
export {
  formatResults,
  htmlToText,
  recordFetchedSource,
  sourcePath,
  SourcesDoc,
  sourceText,
  type Found,
  type ResearchConfig,
  type SourceRecord,
} from './tools.ts';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Problems with an agent's `extensions.research`; extra legacy keys are ignored so pinned snapshots from before #2060 still load. */
export function researchConfigProblems(config: unknown): string[] {
  if (config === undefined) return [];
  if (!isObject(config)) return ['research must be an object'];
  const problems: string[] = [];
  if (config.report !== undefined && typeof config.report !== 'boolean') problems.push('research.report must be a boolean');
  if (config.deferred !== undefined && typeof config.deferred !== 'boolean') problems.push('research.deferred must be a boolean');
  if (config.exaUrl !== undefined && (typeof config.exaUrl !== 'string' || !/^https?:\/\//.test(config.exaUrl))) problems.push('research.exaUrl must be an http(s) URL');
  if (config.maxFetchBytes !== undefined && (!Number.isInteger(config.maxFetchBytes) || (config.maxFetchBytes as number) <= 0)) problems.push('research.maxFetchBytes must be a positive integer');
  return problems;
}

/** The research extension's session half: source tools, the fetch log, and (unless `report: false`) the judged report artifact. */
export function researchSessionExtensions(config: ResearchConfig = {}, deps: { isPublic?: (ip: string) => boolean; inputs?: ReturnType<typeof reportInputs> } = {}): Extension[] {
  const defer = deferredFromConfig(config);
  const base = [webSearchTool(config), webFetchTool(config, deps.isPublic), readSourceTool()] as unknown as ToolRegistration[];
  const tools = defineExtension({ name: 'research', tools: deferTools(base, defer) });
  if (config.report === false) return [tools];
  judged(reportKind.kind, { rubric: researchRubric, declaration: reportDeclaration, inputs: deps.inputs ?? reportInputs(), optional: defer });
  return [tools, artifactsExtension([reportKind], { deferred: defer })];
}
export { manifest } from './manifest.ts';
