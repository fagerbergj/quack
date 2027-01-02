import { appMcpExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';
import { AUTOMATION_FIELDS, parseScalarParams, type ActionParams, type EventTrigger, type RunNowResult } from './automation.ts';
import type { McpToolResult } from './sessions-lifecycle.ts';
import type { PauseState } from './store.ts';

export type AutomationsMcpDeps = {
  list: () => Array<{ id: string; enabled?: boolean; agent?: string; workflow?: string; action?: string; trust?: string; sessionKey?: string; skills?: string[]; cron?: string; tz?: string; times?: string[]; on?: EventTrigger; nextRun: string | null; lastRun: string | null }>;
  register: (id: string, body: Record<string, unknown>) => { status: number; body: unknown };
  remove: (id: string) => boolean;
  getPauseState: () => PauseState;
  pause: (reason?: string) => PauseState;
  resume: () => PauseState;
  runNow: (id: string, overrideParams?: ActionParams) => Promise<RunNowResult>;
  listSessions: (args: Record<string, unknown>) => Promise<McpToolResult>;
  organizeSessions: (args: Record<string, unknown>) => Promise<McpToolResult>;
};

export const AUTOMATIONS_MCP_INFO: readonly McpToolInfo[] = [
  {
    name: 'automations_list',
    description: 'List configured and registered automations (cron schedules, one-shot timers, and event triggers) with their target, schedule/trigger, and next/last run timestamps.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'automations_upsert',
    description: 'Create or update an automation by id (recurring cron + optional tz, one-shot ISO times array, or event trigger) targeting an agent, workflow, or action.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Unique automation identifier (e.g. "morning-check")' },
        agent: { type: 'string', description: 'Agent name to run (e.g. "quack"; mutually exclusive with workflow and action)' },
        workflow: { type: 'string', description: 'Contributed workflow id to run (e.g. "sleeper.lineup"; mutually exclusive with agent and action)' },
        action: { type: 'string', description: 'Deterministic app action id (e.g. "github.merge_pull_request"; mutually exclusive with agent and workflow)' },
        params: { type: 'object', description: 'Parameters object passed to action (string values support strict {{...}} templates)' },
        sessionKey: { type: 'string', description: 'Target session key (e.g. "home:main" or "briefing:morning")' },
        input: { type: 'string', description: 'Prompt message submitted when the automation fires' },
        skills: { type: 'array', items: { type: 'string' }, description: 'Optional skill names to activate structurally on the target session before submitting input (mutually exclusive with action)' },
        cron: { type: 'string', description: '5-field cron expression (mutually exclusive with times and on)' },
        tz: { type: 'string', description: 'Optional IANA timezone for cron (e.g. "America/Chicago")' },
        times: { type: 'array', items: { type: 'string' }, description: 'Explicit ISO-8601 fire times (mutually exclusive with cron and on)' },
        on: { type: 'object', description: 'Event trigger { event, match?, notMatch?, when?: { sessionExists?, maxRounds?, roundKey? } } (mutually exclusive with cron and times)' },
        trust: { type: 'string', description: 'Optional trust clamp ("public" or "private")' },
        enabled: { type: 'boolean', description: 'Set false to pause without deleting (default true)' },
        title: { type: 'string', description: 'Optional session title template' },
        whenBusy: { type: 'string', description: 'Busy-session behavior for event triggers: queue | steer | drop' },
        coalesceKey: { type: 'string', description: 'Optional coalescing key template for event triggers; replaces an older unread queued follow-up on the target session with the same key' },
        deadline: { type: 'string', description: 'Optional ISO-8601 timestamp after which delayed occurrences are skipped as missed' },
      },
      required: ['id'],
      additionalProperties: true,
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'automations_delete',
    description: 'Delete an automation by id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Automation id to delete' } },
      required: ['id'],
      additionalProperties: true,
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'automations_set_paused',
    description: 'Globally pause or resume automations without modifying individual rules; time-based schedules are suppressed while paused and matching event triggers are queued until resumed.',
    inputSchema: {
      type: 'object',
      properties: {
        paused: { type: 'boolean', description: 'True to pause all automations globally; false to resume.' },
        reason: { type: 'string', description: 'Optional reason recorded while paused.' },
      },
      required: ['paused'],
      additionalProperties: true,
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'automations_run_now',
    description: 'Run a scheduled automation immediately (ignoring pause/disabled state and without advancing its cron cursor); optional scalar params override action parameters for this run.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Scheduled automation id to run immediately' },
        params: { type: 'object', description: 'Optional scalar parameter overrides for action automations (e.g. { repo: "owner/repo", dryRun: true })' },
      },
      required: ['id'],
      additionalProperties: true,
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'sessions_list',
    description: 'List sessions with compact organization metadata (key, title, state, group, pinned, snoozedUntil, ticket, expectedDeliverables, labels, labelSuggestions, pendingAsks, lastActivity).',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Optional catalog query (e.g. "-state:archived", "pinned:true", "label:quack", "label:quack/prs")' },
        limit: { type: 'number', description: 'Maximum sessions to return (1-100, default 50)' },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'sessions_organize',
    description: 'Batch-organize up to 50 sessions (archive, unarchive, group, labels, pin/unpin, snooze, link ticket, or set expected deliverables).',
    inputSchema: {
      type: 'object',
      properties: {
        updates: {
          type: 'array',
          description: 'Up to 50 per-session metadata/archive updates',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', description: 'Session key to update' },
              archive: { type: 'boolean', description: 'Set true to archive (mutually exclusive with unarchive)' },
              unarchive: { type: 'boolean', description: 'Set true to unarchive (mutually exclusive with archive)' },
              group: { type: ['string', 'null'], description: 'Group name (<= 60 chars) or null/"" to clear' },
              labels: { type: ['array', 'null'], description: 'Hierarchical label paths or { path, source?, rule?, locked? } objects, or null to clear' },
              pinned: { type: 'boolean', description: 'Pin or unpin the session' },
              snoozedUntil: { type: ['string', 'null'], description: 'ISO-8601 snooze timestamp or null to clear' },
              ticket: { type: ['object', 'null'], description: 'Linked ticket { ref, url? } or null to clear' },
              expectedDeliverables: { type: ['array', 'null'], description: 'Expected deliverable kinds or { kind, ref?, url?, status?, deliveredAt? }, or null to clear' },
            },
            required: ['key'],
            additionalProperties: false,
          },
        },
      },
      required: ['updates'],
      additionalProperties: true,
    },
    annotations: { destructiveHint: true },
  },
];

/** Builds the MCP tool definitions served by `/apps/automations/mcp`. */
export function automationsMcpTools(deps: AutomationsMcpDeps): McpToolDef[] {
  const [listInfo, upsertInfo, deleteInfo, setPausedInfo, runNowInfo, sessionsListInfo, sessionsOrganizeInfo] = AUTOMATIONS_MCP_INFO;
  return [
    {
      ...listInfo!,
      async execute() {
        const state = deps.getPauseState();
        const header = state.paused
          ? `Automations globally PAUSED${state.pausedAt ? ` since ${state.pausedAt}` : ''}${state.reason ? ` (${state.reason})` : ''}.`
          : undefined;
        const items = deps.list();
        if (!items.length) return { text: header ? `${header}\nNo automations configured.` : 'No automations configured.' };
        const lines = items.map((s) => {
          const when = s.on ? `on="${s.on.event}"` : s.cron ? `cron="${s.cron}"${s.tz ? ` tz=${s.tz}` : ''}` : `times=${(s.times ?? []).join(',')}`;
          const target = s.action ? `action=${s.action}` : s.workflow ? `workflow=${s.workflow}` : `agent=${s.agent}`;
          const sessionPart = s.sessionKey ? ` | session=${s.sessionKey}` : '';
          const flags = [...(s.enabled === false ? ['paused'] : []), ...(s.trust ? [`trust=${s.trust}`] : []), ...(s.skills?.length ? [`skills=${s.skills.join(',')}`] : [])];
          return `- ${s.id} | ${target}${sessionPart} | ${when}${flags.length ? ` | ${flags.join(' ')}` : ''} | next=${s.nextRun ?? 'none'} | last=${s.lastRun ?? 'never'}`;
        });
        return { text: header ? [header, ...lines].join('\n') : lines.join('\n') };
      },
    },
    {
      ...upsertInfo!,
      async execute(args) {
        const id = typeof args.id === 'string' ? args.id.trim() : '';
        if (!id) return { text: 'id must be a non-empty string.', isError: true };
        const body: Record<string, unknown> = {};
        for (const key of AUTOMATION_FIELDS) {
          if (args[key] !== undefined) body[key] = args[key];
        }
        try {
          const res = deps.register(id, body);
          return { text: `${res.status === 201 ? 'Created' : 'Updated'} automation "${id}": ${JSON.stringify(res.body)}` };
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
        return deps.remove(id) ? { text: `Deleted automation "${id}".` } : { text: `No automation found with id "${id}".`, isError: true };
      },
    },
    {
      ...setPausedInfo!,
      async execute(args) {
        if (typeof args.paused !== 'boolean') return { text: 'paused must be a boolean.', isError: true };
        if (args.reason !== undefined && typeof args.reason !== 'string') return { text: 'reason must be a string.', isError: true };
        if (args.paused) {
          const next = deps.pause(args.reason);
          return { text: `Automations paused${next.reason ? ` (${next.reason})` : ''}.` };
        }
        deps.resume();
        return { text: 'Automations resumed.' };
      },
    },
    {
      ...runNowInfo!,
      async execute(args) {
        const id = typeof args.id === 'string' ? args.id.trim() : '';
        if (!id) return { text: 'id must be a non-empty string.', isError: true };
        let params: ActionParams | undefined;
        try { params = parseScalarParams(args.params); } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
        const res = await deps.runNow(id, params);
        if ('error' in res) return { text: res.error, isError: true };
        const { body } = res;
        const parts = [body.detail, body.sessionKey && `session=${body.sessionKey}`, `occurrence=${body.occurrence}`].filter(Boolean);
        const summary = `${body.ok ? 'Ran' : 'Failed'} automation "${id}": ${parts.join(' | ')}`;
        return body.ok && res.status < 400 ? { text: summary } : { text: summary, isError: true };
      },
    },
    {
      ...sessionsListInfo!,
      execute: (args) => deps.listSessions(args),
    },
    {
      ...sessionsOrganizeInfo!,
      execute: (args) => deps.organizeSessions(args),
    },
  ];
}

/** Session extension exposing Automations MCP tools (deferred by default; mutations gated by person approval). */
export function automationsSessionExtensions(opts?: { deferred?: boolean; endpoint?: { url: string; token: string }; fetch?: typeof fetch }) {
  return appMcpExtension('automations', AUTOMATIONS_MCP_INFO, opts);
}
