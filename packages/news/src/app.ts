import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkedSettings, createMcpHandler, submitToSession, type App, type AppContext, type TriggerActionResult } from '@quack/sdk';
import { createLlmCurator, type CuratorFn } from './curator.ts';
import { openNewsDb } from './db.ts';
import { NEWS_REPORT_KIND } from './report.ts';
import { createNewsRouter } from './routes.ts';
import { createNewsRunner, type PublishArtifactFn } from './runner.ts';
import { newsMcpTools } from './tools.ts';
import type { NewsReportArtifact, NewsSettings } from './types.ts';
import { validateProfileUpdate, validateSourceCreate } from './validate.ts';
import { NEWS_PUBLISH_WORKFLOW } from './workflow.ts';

export type NewsApp = App & { waitIdle(): Promise<void>; stop(): Promise<void> };
export type NewsAppOverrides = {
  sourceFetch?: typeof fetch;
  llmFetch?: typeof fetch;
  curate?: CuratorFn;
  now?: () => number;
  principalOf?: (req: IncomingMessage) => string | undefined;
};

export function newsSettingsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) return ['news settings must be an object'];
  const s = raw as Record<string, unknown>;
  const probs: string[] = [];
  if (s.curatorModel !== undefined && (typeof s.curatorModel !== 'string' || !s.curatorModel.includes('/'))) {
    probs.push('news.curatorModel must be a "provider/model" reference');
  }
  return probs;
}

type AutoRow = { id?: string; label?: string; cron?: string; action?: string; enabled?: boolean; nextRun?: string | null };

async function lookupLinkedAutomation(peerFetch: AppContext['peerFetch']): Promise<{ automationId: string; automationLabel: string; nextScheduledRunAt: string | null } | undefined> {
  const res = await peerFetch('automations')('http://automations/');
  if (!res.ok) return undefined;
  const body = (await res.json()) as { automations?: AutoRow[] };
  const list = Array.isArray(body.automations) ? body.automations : [];
  const hit = list.find((a) => a.action === 'news.run' || a.id?.startsWith('news'));
  if (!hit?.id) return undefined;
  return {
    automationId: hit.id,
    automationLabel: hit.label || hit.cron || hit.id,
    nextScheduledRunAt: typeof hit.nextRun === 'string' ? hit.nextRun : null,
  };
}

function reportSessionKey(principal: string): string {
  if (!principal || principal === 'tailnet') return 'news:reports';
  const slug = principal.replace(/^person:/, '').replace(/[^A-Za-z0-9._-]+/g, '-');
  return `news:reports-${slug || 'user'}`;
}

function createArtifactPublisher(distributorUrl: string, doFetch: typeof fetch): PublishArtifactFn {
  const baseUrl = distributorUrl.replace(/\/+$/, '');
  return async (principal: string, artifact: NewsReportArtifact) => {
    const key = reportSessionKey(principal);
    const res = await submitToSession(
      baseUrl,
      {
        key,
        workflow: NEWS_PUBLISH_WORKFLOW,
        title: `${artifact.title} v${artifact.version}`,
        requestId: `news-report:${artifact.reportId}`,
        input: JSON.stringify(artifact),
        wait: true,
      },
      doFetch,
    );
    if (!res.ok) return { artifactId: `${key}/${NEWS_REPORT_KIND}`, artifactVersion: null };
    const body = (await res.json().catch(() => null)) as { answer?: string } | null;
    const parsed = body?.answer ? (JSON.parse(body.answer) as { seal?: { version?: number } }) : null;
    const version = typeof parsed?.seal?.version === 'number' ? parsed.seal.version : null;
    return {
      artifactId: version !== null ? `${key}/${NEWS_REPORT_KIND}/${version}` : `${key}/${NEWS_REPORT_KIND}`,
      artifactVersion: version,
    };
  };
}

/** Creates the in-process `/apps/news/*` app with SQLite storage, source adapters, curator runner, and MCP tools. */
export function createNewsApp(
  ctx: Pick<AppContext, 'settings' | 'dbPath' | 'distributorUrl' | 'fetch' | 'deployment' | 'env' | 'emit' | 'peerFetch'>,
  overrides: NewsAppOverrides = {},
): NewsApp {
  const settings = checkedSettings<NewsSettings | undefined>('news', ctx.settings, newsSettingsProblems) ?? {};
  const now = overrides.now ?? Date.now;
  const db = openNewsDb(ctx.dbPath);
  const curate = overrides.curate ?? createLlmCurator({
    curatorModel: settings.curatorModel,
    deployment: ctx.deployment,
    env: ctx.env,
    fetch: overrides.llmFetch ?? fetch,
  });
  const runner = createNewsRunner({
    db,
    adapterOpts: {
      ...(overrides.sourceFetch && { fetch: overrides.sourceFetch }),
      githubToken: ctx.env.QUACK_NEWS_GITHUB_TOKEN,
      hfToken: ctx.env.QUACK_NEWS_HF_TOKEN,
      now,
    },
    curate,
    publishArtifact: createArtifactPublisher(ctx.distributorUrl, ctx.fetch),
    emit: ctx.emit,
    now,
  });

  const defaultPrincipal = 'tailnet';
  const runValidated = <T, R>(
    check: { value?: T; errors: Array<{ field: string; message: string }> },
    apply: (v: T, iso: string) => R,
  ): { ok: true; value: R } | { ok: false; error: string } => (
    check.errors.length || !check.value
      ? { ok: false, error: check.errors.map((e) => `${e.field}: ${e.message}`).join('; ') }
      : { ok: true, value: apply(check.value, new Date(now()).toISOString()) }
  );
  const mcp = createMcpHandler({
    name: 'quack-news',
    version: '1.0.0',
    tools: newsMcpTools({
      listSources: () => db.listSources(defaultPrincipal, { limit: 100 }).items,
      addSource: (input) => {
        const res = runValidated(validateSourceCreate(input as unknown as Record<string, unknown>), (v, ts) => db.createSource(defaultPrincipal, v, ts));
        return res.ok ? { ok: true, source: res.value } : res;
      },
      startRun: (opts) => runner.startRun(defaultPrincipal, { triggeredBy: 'manual', ...opts }),
      latestReport: () => {
        const report = db.listReports(defaultPrincipal, { limit: 1 }).items[0];
        const items = report ? db.listItems(defaultPrincipal, { disposition: 'curated', reportId: report.id, limit: 50 }).items : [];
        return { report, items };
      },
      updateInterests: (update) => {
        const ts = new Date(now()).toISOString();
        const cur = db.getInterestProfile(defaultPrincipal, ts);
        const merged = {
          interests: update.interests ?? cur.interests,
          exclusions: update.exclusions ?? cur.exclusions,
          categories: update.categories ?? cur.categories,
        };
        const res = runValidated(validateProfileUpdate(merged as unknown as Record<string, unknown>), (v, at) => db.replaceInterestProfile(defaultPrincipal, v, at));
        return res.ok ? { ok: true, profile: res.value } : res;
      },
    }),
  });

  const router = createNewsRouter({
    db,
    runner,
    now,
    proxySecret: ctx.env.QUACK_PROXY_SECRET,
    principalOf: overrides.principalOf,
    fetchAutomationLink: () => lookupLinkedAutomation(ctx.peerFetch),
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://news');
    if (url.pathname === '/mcp') return mcp(req, res);
    await router(req, res);
  }

  async function invokeAction(name: string, params: Record<string, unknown>): Promise<TriggerActionResult> {
    if (name !== 'run') return { ok: false, status: 404, detail: `unknown news action: ${name}` };
    const sourceIds = Array.isArray(params.sourceIds) ? params.sourceIds.filter((x): x is string => typeof x === 'string') : undefined;
    const automationId = typeof params.automationId === 'string' ? params.automationId : null;
    const run = runner.startRun(defaultPrincipal, {
      triggeredBy: 'automations',
      automationId,
      sourceIds,
      forceAllSources: Boolean(params.forceAllSources),
    });
    return { ok: true, status: 202, data: { runId: run.id, status: run.status } };
  }

  return {
    handle,
    invokeAction,
    waitIdle: () => runner.waitIdle(),
    stop: async () => { await runner.waitIdle(); db.close(); },
  };
}
