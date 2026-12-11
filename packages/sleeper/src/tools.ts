import { appMcpExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';

const SLEEPER_JOBS = ['lineup', 'waivers', 'trends', 'digest', 'trade-finder', 'history'] as const;

export const SLEEPER_MCP_INFO: readonly McpToolInfo[] = [
  {
    name: 'sleeper_info',
    description: 'Return the configured Sleeper fantasy football league id, current NFL week, and upcoming scheduled job runs.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'sleeper_snapshots',
    description: 'List stored league snapshot dates for the configured Sleeper league, or read a specific snapshot by YYYY-MM-DD date.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Optional YYYY-MM-DD snapshot date to read; omit to list recent snapshot dates' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max snapshot dates to list (default 14)' },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'sleeper_run_job',
    description: 'Start an on-demand Sleeper analysis job (lineup, waivers, trends, digest, trade-finder, or history) for the configured league and optional NFL week.',
    inputSchema: {
      type: 'object',
      properties: {
        job: { type: 'string', enum: [...SLEEPER_JOBS], description: 'Job to run: lineup, waivers, trends, digest, trade-finder, or history' },
        week: { type: 'integer', minimum: 1, description: 'Optional NFL week number (defaults to current Sleeper week)' },
      },
      required: ['job'],
      additionalProperties: true,
    },
    annotations: { destructiveHint: true },
  },
];

export type SleeperRouteCall = (method: string, path: string) => Promise<[number, unknown]>;

/** Builds the MCP tool definitions served by `/apps/sleeper/mcp`. */
export function sleeperMcpTools(callRoute: SleeperRouteCall): McpToolDef[] {
  const [infoMeta, snapshotsMeta, runJobMeta] = SLEEPER_MCP_INFO;

  async function configuredLeague(): Promise<{ ok: true; league: string } | { ok: false; text: string }> {
    const [status, body] = await callRoute('GET', '/');
    const league = (body as { league?: string } | null)?.league;
    if (status !== 200 || !league) return { ok: false, text: (body as { detail?: string } | null)?.detail ?? 'No Sleeper league configured.' };
    return { ok: true, league };
  }

  return [
    {
      ...infoMeta!,
      async execute() {
        const leagueRes = await configuredLeague();
        if (!leagueRes.ok) return { text: leagueRes.text, isError: true };
        const [schedStatus, schedBody] = await callRoute('GET', '/schedule');
        if (schedStatus !== 200) return { text: `Sleeper league: ${leagueRes.league} (upcoming schedule unavailable)` };
        const { week, runs } = schedBody as { week?: number; runs?: Array<{ job: string; at: string }> };
        const runLines = (runs ?? []).map((r) => `- ${r.job}: ${r.at}`);
        return { text: [`Sleeper league: ${leagueRes.league} | week=${week ?? 'unknown'}`, ...(runLines.length ? ['Upcoming runs:', ...runLines] : ['No upcoming runs scheduled.'])].join('\n') };
      },
    },
    {
      ...snapshotsMeta!,
      async execute(args) {
        const leagueRes = await configuredLeague();
        if (!leagueRes.ok) return { text: leagueRes.text, isError: true };
        const league = encodeURIComponent(leagueRes.league);
        const date = typeof args.date === 'string' && args.date.trim() ? args.date.trim() : undefined;
        if (date) {
          const [status, body] = await callRoute('GET', `/leagues/${league}/snapshots/${encodeURIComponent(date)}`);
          if (status !== 200) return { text: (body as { detail?: string } | null)?.detail ?? `No snapshot for ${date}.`, isError: true };
          return { text: JSON.stringify(body) };
        }
        const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? args.limit : 14;
        const [status, body] = await callRoute('GET', `/leagues/${league}/snapshots?pageSize=${limit}`);
        if (status !== 200) return { text: (body as { detail?: string } | null)?.detail ?? 'Failed to list snapshots.', isError: true };
        const snaps = ((body as { snapshots?: Array<{ date: string }> }).snapshots ?? []).map((s) => s.date);
        return { text: snaps.length ? `Snapshots for league ${leagueRes.league}:\n${snaps.map((d) => `- ${d}`).join('\n')}` : `No snapshots recorded yet for league ${leagueRes.league}.` };
      },
    },
    {
      ...runJobMeta!,
      async execute(args) {
        const job = typeof args.job === 'string' ? args.job.trim() : '';
        if (!job) return { text: 'job is required.', isError: true };
        const qs = new URLSearchParams();
        if (typeof args.week === 'number' && Number.isInteger(args.week)) qs.set('week', String(args.week));
        const suffix = qs.toString() ? `?${qs}` : '';
        const [status, body] = await callRoute('POST', `/jobs/${encodeURIComponent(job)}/runs${suffix}`);
        if (status >= 400) return { text: (body as { detail?: string } | null)?.detail ?? `Sleeper job ${job} failed (HTTP ${status}).`, isError: true };
        const key = (body as { sessionKey?: string }).sessionKey ?? '';
        return { text: `Started Sleeper ${job} job (session: ${key}).` };
      },
    },
  ];
}

/** Session extension exposing Sleeper MCP tools (deferred by default). */
export function sleeperSessionExtensions(opts?: { deferred?: boolean; endpoint?: { url: string; token: string }; fetch?: typeof fetch }) {
  return appMcpExtension('sleeper', SLEEPER_MCP_INFO, opts);
}
