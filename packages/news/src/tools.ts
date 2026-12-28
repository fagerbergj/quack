import type { Extension } from '@earendil-works/pi-durable';
import { arr, bool, int, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appMcpExtension, artifactsExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';
import { newsReportKind } from './report.ts';
import type {
  DiscoveredItemInput, InterestProfile, InterestProfileUpdate, Item, PollCandidatesResult,
  PublishDecisionInput, PublishReportInput, PublishReportResult, Report, Run, RunTrigger, Source, SourceCreate,
} from './types.ts';

const READ_ONLY = { readOnlyHint: true } as const;
const KINDS = ['rss', 'huggingface', 'git_releases', 'docker_tags'] as const;
const TRIGGERS = ['manual', 'automations'] as const;
const DISPOSITIONS = ['curated', 'filtered'] as const;

export type NewsToolDeps = {
  listSources: () => Source[];
  addSource: (input: SourceCreate) => { ok: true; source: Source } | { ok: false; error: string };
  startRun: (opts: { sourceIds?: string[]; forceAllSources?: boolean; note?: string | null }) => Run;
  pollCandidates: (opts: { runId?: string; sourceIds?: string[]; forceAllSources?: boolean; triggeredBy?: RunTrigger }) => Promise<PollCandidatesResult>;
  publishReport: (input: PublishReportInput) => Promise<PublishReportResult>;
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
  note: opt(str({ description: 'Optional focus note passed to the News Report curator session' })),
}, { open: true }) as unknown as Record<string, unknown>;

const POLL_CANDIDATES_SCHEMA = obj({
  run_id: opt(str({ description: 'Optional existing run ID when triggered by Run now or news_run' })),
  source_ids: opt(arr(str(), { description: 'Optional subset of source IDs to poll' })),
  force_all_sources: opt(bool({ description: 'Ignore per-source poll intervals when true' })),
  triggered_by: opt(oneOf(TRIGGERS)),
}, { open: true }) as unknown as Record<string, unknown>;

const DECISION_SCHEMA = obj({
  groupIndex: int({ minimum: 0, description: 'groupIndex from news_poll_candidates groups[]' }),
  disposition: oneOf(DISPOSITIONS),
  categoryId: opt(str({ description: 'Enabled category slug from profile.categories' })),
  title: opt(str({ description: 'Optional cleaned headline' })),
  summary: opt(str({ description: 'Optional verified summary from reading the source' })),
  whyItMatters: opt(str({ description: 'Concise 1-2 sentence takeaway explaining what changed and why it matters' })),
  skipRationale: opt(str({ description: 'Short reason why this candidate was filtered out' })),
  relevanceScore: opt(num({ minimum: 0, maximum: 1, description: 'Relevance score from 0.0 to 1.0' })),
}, { open: true });

const DISCOVERED_ITEM_SCHEMA = obj({
  title: str({ minLength: 1, description: 'Clear headline for an item discovered via web_search/web_fetch' }),
  url: str({ minLength: 1, description: 'Verified canonical public HTTPS URL' }),
  sourceName: opt(str({ description: 'Publisher or project name (e.g. "llama.cpp", "Anthropic")' })),
  categoryId: opt(str({ description: 'Enabled category slug from profile.categories' })),
  summary: opt(str({ description: 'Optional 1-2 sentence factual summary' })),
  whyItMatters: str({ minLength: 1, description: 'Concise 1-2 sentence takeaway explaining what changed and why it matters' }),
  publishedAt: opt(str({ description: 'Optional ISO-8601 publication timestamp' })),
  author: opt(str({ description: 'Optional author or organization' })),
  relevanceScore: opt(num({ minimum: 0, maximum: 1, description: 'Relevance score from 0.0 to 1.0' })),
}, { open: true });

const PUBLISH_REPORT_SCHEMA = obj({
  run_id: str({ minLength: 1, description: 'Run ID returned by news_poll_candidates' }),
  quiet: opt(bool({ description: 'Set true to finish the run quietly with 0 kept items and no published report' })),
  title: opt(str({ description: 'Report title (e.g. "News Report — Dec 28, 2026")' })),
  summary: opt(str({ description: '1-2 sentence plain-English digest summary' })),
  highlights: opt(arr(str(), { description: '0-5 crisp takeaway bullets' })),
  decisions: opt(arr(DECISION_SCHEMA, { description: 'Curation decisions for feed candidate groups' })),
  discovered_items: opt(arr(DISCOVERED_ITEM_SCHEMA, { description: 'High-signal items discovered via web_search/web_fetch outside configured feeds' })),
  artifact_version: opt(int({ minimum: 1, description: 'Optional sealed artifact version when already known' })),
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
  { name: 'news_run', description: 'Dispatch a new News Report curation run in the news:reports curator session.', inputSchema: RUN_SCHEMA },
  { name: 'news_poll_candidates', description: 'Poll configured sources, stage & merge candidates, and return them with interest profile, mutes, recent feedback, and pre-filter flags.', inputSchema: POLL_CANDIDATES_SCHEMA },
  { name: 'news_publish_report', description: 'Persist researched curation decisions and web-discovered items for a run, returning the canonical news.report payload for deliver_artifact (or finish quietly when quiet=true).', inputSchema: PUBLISH_REPORT_SCHEMA },
  { name: 'news_latest_report', description: 'Return the latest published News Report digest and its curated items.', inputSchema: LATEST_REPORT_SCHEMA, annotations: READ_ONLY },
  { name: 'news_update_interests', description: 'Update the News Report interest profile; omitted fields preserve their existing values.', inputSchema: UPDATE_INTERESTS_SCHEMA },
];

const strArray = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);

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

function parsePublishArgs(args: Record<string, unknown>): PublishReportInput {
  return {
    runId: typeof args.run_id === 'string' ? args.run_id.trim() : '',
    quiet: args.quiet === true,
    title: typeof args.title === 'string' ? args.title : undefined,
    summary: typeof args.summary === 'string' ? args.summary : undefined,
    highlights: strArray(args.highlights),
    decisions: Array.isArray(args.decisions) ? (args.decisions as PublishDecisionInput[]) : undefined,
    discoveredItems: Array.isArray(args.discovered_items) ? (args.discovered_items as DiscoveredItemInput[]) : undefined,
    artifactVersion: typeof args.artifact_version === 'number' ? args.artifact_version : undefined,
  };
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
        const run = deps.startRun({
          sourceIds: strArray(args.source_ids),
          forceAllSources: args.force_all_sources === true,
          note: typeof args.note === 'string' ? args.note : null,
        });
        return { text: `Dispatched curation run ${run.id} to news:reports (status=${run.status}, sources=${run.sourceIds.length}).` };
      },
    },
    {
      ...NEWS_TOOL_INFOS[3]!,
      execute: async (args) => {
        try {
          const triggeredBy = args.triggered_by === 'manual' || args.triggered_by === 'automations' ? args.triggered_by : undefined;
          const res = await deps.pollCandidates({
            runId: typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim() : undefined,
            sourceIds: strArray(args.source_ids),
            forceAllSources: args.force_all_sources === true,
            triggeredBy,
          });
          return { text: JSON.stringify(res, null, 2) };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    {
      ...NEWS_TOOL_INFOS[4]!,
      execute: async (args) => {
        const input = parsePublishArgs(args);
        if (!input.runId) return { text: 'run_id is required (call news_poll_candidates first).', isError: true };
        const res = await deps.publishReport(input);
        if (!res.ok) return { text: res.error, isError: true };
        return { text: JSON.stringify(res, null, 2) };
      },
    },
    {
      ...NEWS_TOOL_INFOS[5]!,
      execute: async () => ({ text: formatLatestReport(deps.latestReport()) }),
    },
    {
      ...NEWS_TOOL_INFOS[6]!,
      execute: async (args) => {
        const res = deps.updateInterests({
          interests: strArray(args.interests),
          exclusions: strArray(args.exclusions),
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
