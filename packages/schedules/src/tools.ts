import { appMcpExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';

export type SchedulesMcpDeps = {
  list: () => Array<{ id: string; agent?: string; workflow?: string; sessionKey: string; cron?: string; tz?: string; times?: string[]; nextRun: string | null; lastRun: string | null }>;
  register: (id: string, body: Record<string, unknown>) => { status: number; body: unknown };
  remove: (id: string) => boolean;
};

export const SCHEDULES_MCP_INFO: readonly McpToolInfo[] = [
  {
    name: 'schedules_list',
    description: 'List configured and registered scheduled jobs with their agent, sessionKey, cron/times, and next/last run timestamps.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'schedules_upsert',
    description: 'Create or update a scheduled job by id (recurring cron + optional tz, or one-shot ISO times array) targeting an agent and sessionKey.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Unique schedule identifier (e.g. "morning-check")' },
        agent: { type: 'string', description: 'Agent name to run (e.g. "quack"; mutually exclusive with workflow)' },
        workflow: { type: 'string', description: 'Contributed workflow id to run (e.g. "sleeper.lineup"; mutually exclusive with agent)' },
        sessionKey: { type: 'string', description: 'Target session key (e.g. "home:main" or "briefing:morning")' },
        input: { type: 'string', description: 'Prompt message submitted when the schedule fires' },
        cron: { type: 'string', description: '5-field cron expression (mutually exclusive with times)' },
        tz: { type: 'string', description: 'Optional IANA timezone for cron (e.g. "America/Chicago")' },
        times: { type: 'array', items: { type: 'string' }, description: 'Explicit ISO-8601 fire times (mutually exclusive with cron)' },
        deadline: { type: 'string', description: 'Optional ISO-8601 timestamp after which delayed occurrences are skipped as missed' },
      },
      required: ['id', 'sessionKey', 'input'],
      additionalProperties: true,
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'schedules_delete',
    description: 'Delete a scheduled job by id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Schedule id to delete' } },
      required: ['id'],
      additionalProperties: true,
    },
    annotations: { destructiveHint: true },
  },
];

/** Builds the MCP tool definitions served by `/apps/schedules/mcp`. */
export function schedulesMcpTools(deps: SchedulesMcpDeps): McpToolDef[] {
  const [listInfo, upsertInfo, deleteInfo] = SCHEDULES_MCP_INFO;
  return [
    {
      ...listInfo!,
      async execute() {
        const items = deps.list();
        if (!items.length) return { text: 'No schedules configured.' };
        const lines = items.map((s) => {
          const when = s.cron ? `cron="${s.cron}"${s.tz ? ` tz=${s.tz}` : ''}` : `times=${(s.times ?? []).join(',')}`;
          const target = s.workflow ? `workflow=${s.workflow}` : `agent=${s.agent}`;
          return `- ${s.id} | ${target} | session=${s.sessionKey} | ${when} | next=${s.nextRun ?? 'none'} | last=${s.lastRun ?? 'never'}`;
        });
        return { text: lines.join('\n') };
      },
    },
    {
      ...upsertInfo!,
      async execute(args) {
        const id = typeof args.id === 'string' ? args.id.trim() : '';
        if (!id) return { text: 'id must be a non-empty string.', isError: true };
        const body: Record<string, unknown> = {};
        for (const key of ['agent', 'workflow', 'sessionKey', 'input', 'cron', 'tz', 'times', 'deadline']) {
          if (args[key] !== undefined) body[key] = args[key];
        }
        try {
          const res = deps.register(id, body);
          return { text: `${res.status === 201 ? 'Created' : 'Updated'} schedule "${id}": ${JSON.stringify(res.body)}` };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    {
      ...deleteInfo!,
      async execute(args) {
        const id = typeof args.id === 'string' ? args.id.trim() : '';
        if (!id) return { text: 'id must be a non-empty string.', isError: true };
        return deps.remove(id) ? { text: `Deleted schedule "${id}".` } : { text: `No schedule found with id "${id}".`, isError: true };
      },
    },
  ];
}

/** Session extension exposing Schedules MCP tools (deferred by default; mutations gated by person approval). */
export function schedulesSessionExtensions(opts?: { deferred?: boolean; endpoint?: { url: string; token: string }; fetch?: typeof fetch }) {
  return appMcpExtension('schedules', SCHEDULES_MCP_INFO, opts);
}
