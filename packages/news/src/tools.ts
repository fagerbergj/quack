import type { Extension } from '@earendil-works/pi-durable';
import { arr, bool, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appMcpExtension, artifactsExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';
import { newsReportKind } from './report.ts';
import type { InterestProfile, InterestProfileUpdate, Item, Report, Run, Source, SourceCreate } from './types.ts';

const READ_ONLY = { readOnlyHint: true } as const;
const KINDS = ['rss', 'huggingface', 'git_releases', 'docker_tags'] as const;

export type NewsToolDeps = {
  listSources: () => Source[];
  addSource: (input: SourceCreate) => { ok: true; source: Source } | { ok: false; error: string };
  startRun: (opts: { sourceIds?: string[]; forceAllSources?: boolean }) => Run;
  latestReport: () => { report?: Report; items: Item[] };
  updateInterests: (update: InterestProfileUpdate) => { ok: true; profile: InterestProfile } | { ok: false; error: string };
};

const LIST_SOURCES_SCHEMA = obj({}, { open: true }) as unknown as Record<string, unknown>;

const ADD_SOURCE_SCHEMA = obj({
  kind: oneOf(KINDS),
  name: str({ minLength: 1, description: 'Display name for the source' }),
  config: obj({}, { open: true, description: 'Kind-specific source config (public HTTPS only)' }),
  description: opt(str({ description: 'Optional description' })),
}, { open: true }) as unknown as Record<string, unknown>;

const RUN_SCHEMA = obj({
  source_ids: opt(arr(str(), { description: 'Optional subset of source IDs to poll' })),
  force_all_sources: opt(bool({ description: 'Ignore per-source poll intervals when true' })),
}, { open: true }) as unknown as Record<string, unknown>;

const LATEST_REPORT_SCHEMA = obj({}, { open: true }) as unknown as Record<string, unknown>;

const UPDATE_INTERESTS_SCHEMA = obj({
  interests: opt(arr(str(), { description: 'Plain-English directives of what to surface' })),
  exclusions: opt(arr(str(), { description: 'Plain-English topics or patterns to skip' })),
  categories: opt(arr(obj({
    id: str({ description: 'Lowercase slug id' }),
    name: str({ description: 'Display name' }),
    guidance: opt(str({ description: 'Optional curator guidance' })),
    enabled: opt(bool({ description: 'Whether category is enabled' })),
  }, { open: true }))),
}, { open: true }) as unknown as Record<string, unknown>;

/** Pre-declared MCP tool descriptors shared between the session client and `/apps/news/mcp`. */
export const NEWS_TOOL_INFOS: readonly McpToolInfo[] = [
  { name: 'news_list_sources', description: 'List configured News Report sources and their sync health.', inputSchema: LIST_SOURCES_SCHEMA, annotations: READ_ONLY },
  { name: 'news_add_source', description: 'Add a new public HTTPS source (rss, huggingface, git_releases, or docker_tags).', inputSchema: ADD_SOURCE_SCHEMA },
  { name: 'news_run', description: 'Start a News Report source poll and curation run now.', inputSchema: RUN_SCHEMA },
  { name: 'news_latest_report', description: 'Return the latest published News Report digest and its curated items.', inputSchema: LATEST_REPORT_SCHEMA, annotations: READ_ONLY },
  { name: 'news_update_interests', description: 'Update the News Report interest profile; omitted fields preserve their existing values.', inputSchema: UPDATE_INTERESTS_SCHEMA },
];

function formatSources(sources: Source[]): string {
  if (!sources.length) return 'No News Report sources configured.';
  return sources.map((s) => `- ${s.id} [${s.kind}/${s.status}] ${s.name} (sync=${s.sync.status}, items=${s.itemCount})`).join('\n');
}

function formatLatestReport(data: { report?: Report; items: Item[] }): string {
  if (!data.report) return 'No News Report has been published yet.';
  const r = data.report;
  const lines = [
    `${r.title} v${r.version} (${r.generatedAt}) — ${r.keptCount} kept, ${r.filteredCount} filtered across ${r.sourcesChecked} sources`,
    r.summary,
    ...data.items.map((i) => `- [${i.categoryId ?? 'general'}] ${i.title} (${i.url})${i.whyItMatters ? `\n  Why: ${i.whyItMatters}` : ''}`),
  ];
  return lines.join('\n');
}

/** Builds executable MCP tool definitions for `/apps/news/mcp`. */
export function newsMcpTools(deps: NewsToolDeps): McpToolDef[] {
  return [
    {
      ...NEWS_TOOL_INFOS[0]!,
      execute: async () => ({ text: formatSources(deps.listSources()) }),
    },
    {
      ...NEWS_TOOL_INFOS[1]!,
      execute: async (args) => {
        const res = deps.addSource({
          kind: args.kind as SourceCreate['kind'],
          name: typeof args.name === 'string' ? args.name : '',
          description: typeof args.description === 'string' ? args.description : null,
          config: (args.config ?? {}) as SourceCreate['config'],
        });
        return res.ok ? { text: `Added source ${res.source.id} (${res.source.name}).` } : { text: res.error, isError: true };
      },
    },
    {
      ...NEWS_TOOL_INFOS[2]!,
      execute: async (args) => {
        const sourceIds = Array.isArray(args.source_ids) ? args.source_ids.filter((x): x is string => typeof x === 'string') : undefined;
        const run = deps.startRun({ sourceIds, forceAllSources: args.force_all_sources === true });
        return { text: `Started curation run ${run.id} (status=${run.status}, sources=${run.sourceIds.length}).` };
      },
    },
    {
      ...NEWS_TOOL_INFOS[3]!,
      execute: async () => ({ text: formatLatestReport(deps.latestReport()) }),
    },
    {
      ...NEWS_TOOL_INFOS[4]!,
      execute: async (args) => {
        const res = deps.updateInterests({
          interests: Array.isArray(args.interests) ? (args.interests as string[]) : undefined,
          exclusions: Array.isArray(args.exclusions) ? (args.exclusions as string[]) : undefined,
          categories: Array.isArray(args.categories) ? (args.categories as InterestProfileUpdate['categories']) : undefined,
        });
        return res.ok
          ? { text: `Updated interest profile (${res.profile.interests.length} interests, ${res.profile.exclusions.length} exclusions, ${res.profile.categories.length} categories).` }
          : { text: res.error, isError: true };
      },
    },
  ];
}

/** Session-process extensions for the news plugin: deferred MCP tools + `news.report` artifact support. */
export function newsSessionExtensions(opts: { deferred?: boolean } = {}): Extension[] {
  const deferred = opts.deferred ?? true;
  return [
    ...appMcpExtension('news', NEWS_TOOL_INFOS, { deferred }),
    artifactsExtension([newsReportKind], { deferred }),
  ];
}
