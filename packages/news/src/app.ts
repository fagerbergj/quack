import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkedSettings, createMcpHandler, submitToSession, type App, type AppContext, type TriggerActionResult } from '@quack/sdk';
import { openNewsDb } from './db.ts';
import { createNewsRouter } from './routes.ts';
import { createNewsRunner, type DispatchRunFn } from './runner.ts';
import { newsMcpTools } from './tools.ts';
import { validateProfileUpdate, validateSourceCreate } from './validate.ts';

export type NewsApp = App & { waitIdle(): Promise<void>; stop(): Promise<void> };
export type NewsAppOverrides = {
  sourceFetch?: typeof fetch;
  dispatchRun?: DispatchRunFn;
  now?: () => number;
  principalOf?: (req: IncomingMessage) => string | undefined;
  staleRunMs?: number;
};

export function newsSettingsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) return ['news settings must be an object'];
  return [];
}

type AutoRow = { id?: string; label?: string; cron?: string; action?: string; sessionKey?: string; enabled?: boolean; nextRun?: string | null };

async function lookupLinkedAutomation(peerFetch: AppContext['peerFetch']): Promise<{ automationId: string; automationLabel: string; nextScheduledRunAt: string | null } | undefined> {
  const res = await peerFetch('automations')('http://automations/');
  if (!res.ok) return undefined;
  const body = (await res.json()) as { automations?: AutoRow[] };
  const list = Array.isArray(body.automations) ? body.automations : [];
  const hit = list.find((a) => a.sessionKey === 'news:curator' || a.sessionKey === 'news:reports' || a.action === 'news.run' || a.id?.startsWith('news'));
  if (!hit?.id) return undefined;
  return {
    automationId: hit.id,
    automationLabel: hit.label || hit.cron || hit.id,
    nextScheduledRunAt: typeof hit.nextRun === 'string' ? hit.nextRun : null,
  };
}

function buildRunPrompt(opts: Parameters<DispatchRunFn>[0]): string {
  const scope = opts.sourceIds?.length
    ? `source_ids=${JSON.stringify(opts.sourceIds)}`
    : `force_all_sources=${Boolean(opts.forceAllSources)}`;
  const note = opts.note?.trim() ? ` Focus note: ${opts.note.trim()}` : '';
  return `Run a News Report curation pass for run_id="${opts.run.id}" (${scope}).${note}`;
}

function createSessionDispatcher(distributorUrl: string, doFetch: typeof fetch): DispatchRunFn {
  const baseUrl = distributorUrl.replace(/\/+$/, '');
  return async (opts) => {
    const res = await submitToSession(
      baseUrl,
      {
        key: opts.sessionKey,
        agent: 'quack',
        title: 'News Report',
        requestId: `news-run:${opts.run.id}`,
        skills: ['news-curator'],
        input: buildRunPrompt(opts),
        whenBusy: 'followUp',
        wait: false,
      },
      doFetch,
    );
    if (!res.ok) throw new Error(`Failed to wake ${opts.sessionKey} session (HTTP ${res.status})`);
  };
}

/** Creates the in-process `/apps/news/*` app with SQLite storage, source adapters, agentic curator runner, and MCP tools. */
export function createNewsApp(
  ctx: Pick<AppContext, 'settings' | 'dbPath' | 'distributorUrl' | 'fetch' | 'env' | 'emit' | 'peerFetch'>,
  overrides: NewsAppOverrides = {},
): NewsApp {
  checkedSettings<Record<string, unknown> | undefined>('news', ctx.settings, newsSettingsProblems);
  const now = overrides.now ?? Date.now;
  const db = openNewsDb(ctx.dbPath);
  const runner = createNewsRunner({
    db,
    adapterOpts: {
      ...(overrides.sourceFetch && { fetch: overrides.sourceFetch }),
      githubToken: ctx.env.QUACK_NEWS_GITHUB_TOKEN,
      hfToken: ctx.env.QUACK_NEWS_HF_TOKEN,
      now,
    },
    dispatchRun: overrides.dispatchRun ?? createSessionDispatcher(ctx.distributorUrl, ctx.fetch),
    emit: ctx.emit,
    now,
    staleRunMs: overrides.staleRunMs,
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
      pollCandidates: (opts) => runner.pollCandidates(defaultPrincipal, opts),
      publishReport: (input) => runner.publishReport(defaultPrincipal, input),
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
    const note = typeof params.note === 'string' ? params.note : null;
    const run = runner.startRun(defaultPrincipal, {
      triggeredBy: 'automations',
      automationId,
      sourceIds,
      forceAllSources: Boolean(params.forceAllSources),
      note,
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
