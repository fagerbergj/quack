import { Catalog, MessageProcessor } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { STRICT_VALIDATION } from '@a2ui/web_core/validation';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { arr, obj, opt, str, unknown } from '@earendil-works/pi-schema';
import { sealContent, type ArtifactKind } from '@quack/sdk';
import { extendA2uiBasicCatalog, QUACK_A2UI_CATALOG_ID } from '@quack/sdk/a2ui';

export const A2UI_BASIC_CATALOG_ID = QUACK_A2UI_CATALOG_ID;
export const DEFAULT_SURFACE_ID = 'dashboard';

const quackDashboardCatalog = Catalog.fromJson(extendA2uiBasicCatalog(basicCatalog.toJson()) as never, '1.0');

export type A2uiWireMessage = Record<string, unknown> & { version: '1.0' };

export type A2uiSurfaceDocument = {
  title: string;
  surfaceId: string;
  messages: A2uiWireMessage[];
};

export type BuildA2uiSurfaceInput = {
  title: string;
  surfaceId?: string;
  components: Array<Record<string, unknown>>;
  data?: Record<string, unknown>;
};

const SAFE_URL_RE = /^(?:https?:\/\/|#\/)/i;

/** Wraps agent-supplied components and optional data into a standard A2UI v1.0 wire envelope. */
export function buildA2uiSurface(input: BuildA2uiSurfaceInput): A2uiSurfaceDocument {
  const surfaceId = input.surfaceId?.trim() || DEFAULT_SURFACE_ID;
  const messages: A2uiWireMessage[] = [
    { version: '1.0', createSurface: { surfaceId, catalogId: A2UI_BASIC_CATALOG_ID } },
    { version: '1.0', updateComponents: { surfaceId, components: input.components } },
  ];
  if (input.data !== undefined) {
    messages.push({ version: '1.0', updateDataModel: { surfaceId, path: '/', value: input.data } });
  }
  return { title: input.title.trim() || 'Dashboard', surfaceId, messages };
}

function collectChildRefs(comp: Record<string, unknown>): string[] {
  const refs: string[] = [];
  if (typeof comp.child === 'string') refs.push(comp.child);
  if (Array.isArray(comp.children)) {
    for (const id of comp.children) if (typeof id === 'string') refs.push(id);
  } else if (comp.children && typeof comp.children === 'object') {
    const cid = (comp.children as { componentId?: unknown }).componentId;
    if (typeof cid === 'string') refs.push(cid);
  }
  if (Array.isArray(comp.tabs)) {
    for (const tab of comp.tabs) {
      if (tab && typeof tab === 'object' && typeof (tab as { child?: unknown }).child === 'string') {
        refs.push((tab as { child: string }).child);
      }
    }
  }
  return refs;
}

function checkUnsafeUrls(value: unknown, path: string, problems: string[]): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => checkUnsafeUrls(v, `${path}[${i}]`, problems));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'url' && typeof v === 'string' && v.trim() && !SAFE_URL_RE.test(v.trim())) {
      problems.push(`${path}.url has disallowed URL scheme "${v}" (only http://, https://, and #/ are allowed)`);
    } else if (v && typeof v === 'object') {
      checkUnsafeUrls(v, `${path}.${k}`, problems);
    }
  }
}

const ALLOWED_ACTIONS = new Set(['gmail_archive', 'gmail_mark_read', 'gmail_trash', 'ask_quack', 'open_url']);

function hasContextValue(ctx: Record<string, unknown>, key: string): boolean {
  const v = ctx[key];
  if (typeof v === 'string') return v.trim().length > 0;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const objVal = v as Record<string, unknown>;
  return (
    (typeof objVal['@path'] === 'string' && objVal['@path'].trim().length > 0) ||
    (typeof objVal.path === 'string' && objVal.path.trim().length > 0) ||
    (typeof objVal.call === 'string' && objVal.call.trim().length > 0)
  );
}

const GMAIL_ACTIONS = new Set(['gmail_archive', 'gmail_mark_read', 'gmail_trash']);

function checkActionContext(owner: string, name: string, ctx: Record<string, unknown>, problems: string[]): void {
  if (GMAIL_ACTIONS.has(name)) {
    if (!hasContextValue(ctx, 'account') || (!hasContextValue(ctx, 'threadId') && !hasContextValue(ctx, 'messageId'))) {
      problems.push(`component "${owner}" action "${name}" requires context.account and context.threadId or context.messageId`);
    }
    return;
  }
  if (name === 'ask_quack' && !hasContextValue(ctx, 'prompt')) {
    problems.push(`component "${owner}" action "ask_quack" requires context.prompt`);
  } else if (name === 'open_url' && !hasContextValue(ctx, 'url')) {
    problems.push(`component "${owner}" action "open_url" requires context.url`);
  }
}

function checkSingleAction(owner: string, action: Record<string, unknown>, problems: string[]): void {
  const ev = action.event;
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;
  const event = ev as { name?: unknown; context?: unknown };
  const name = typeof event.name === 'string' ? event.name.trim() : '';
  if (!ALLOWED_ACTIONS.has(name)) {
    problems.push(`component "${owner}" uses unsupported action "${name}" (allowed: ${[...ALLOWED_ACTIONS].join(', ')})`);
    return;
  }
  const ctx = event.context && typeof event.context === 'object' && !Array.isArray(event.context)
    ? (event.context as Record<string, unknown>)
    : {};
  checkActionContext(owner, name, ctx, problems);
}

function checkComponentGraph(messages: A2uiWireMessage[], problems: string[]): void {
  const comps: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    const upd = msg.updateComponents as { components?: unknown } | undefined;
    if (Array.isArray(upd?.components)) {
      for (const c of upd.components) if (c && typeof c === 'object') comps.push(c as Record<string, unknown>);
    }
  }
  const ids = new Set(comps.map((c) => (typeof c.id === 'string' ? c.id : '')).filter(Boolean));
  if (!ids.has('root')) problems.push('surface must include a component with id "root"');
  for (const c of comps) {
    const owner = typeof c.id === 'string' ? c.id : '?';
    for (const ref of collectChildRefs(c)) {
      if (!ids.has(ref)) problems.push(`component "${owner}" references missing child "${ref}"`);
    }
    if (c.action && typeof c.action === 'object' && !Array.isArray(c.action)) {
      checkSingleAction(owner, c.action as Record<string, unknown>, problems);
    }
  }
}

/** Validates a serialized A2uiSurfaceDocument with @a2ui/web_core STRICT_VALIDATION, graph checks, and safe URL checks. */
export function validateA2uiSurface(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ['surface payload is not valid JSON'];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ['surface payload must be a JSON object'];
  const doc = parsed as Partial<A2uiSurfaceDocument>;
  if (typeof doc.title !== 'string' || !doc.title.trim()) return ['title must be a non-empty string'];
  if (!Array.isArray(doc.messages) || doc.messages.length === 0) return ['messages must be a non-empty A2UI v1.0 message array'];

  const problems: string[] = [];
  const processor = new MessageProcessor([quackDashboardCatalog, basicCatalog], undefined, {
    validationConfig: STRICT_VALIDATION,
    reportErrorsOnly: true,
    errorHandler: (err) => {
      const e = err as { error?: { path?: string; message?: string } };
      problems.push(e.error?.path ? `${e.error.path}: ${e.error.message ?? 'validation failed'}` : (e.error?.message ?? 'A2UI validation failed'));
    },
  });
  try {
    processor.processMessages(doc.messages as never);
    if (processor.model.surfacesMap.size === 0) problems.push('messages did not create an A2UI surface');
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  } finally {
    processor.dispose();
  }
  checkComponentGraph(doc.messages, problems);
  checkUnsafeUrls(doc.messages, 'messages', problems);
  return problems;
}

export const A2UI_SURFACE_KIND: ArtifactKind = {
  kind: 'a2ui.surface',
  path: 'render_ui payload',
  validate: validateA2uiSurface,
  summarize(raw) {
    const doc = JSON.parse(raw) as { title?: string };
    return typeof doc.title === 'string' ? doc.title : 'A2UI dashboard';
  },
};

const RENDER_UI_DESC = [
  'Render an interactive A2UI v1.0 dashboard as a sealed artifact using Quack dashboard components',
  '(Grid, StatTile, Badge, Callout, EventRow, EmailRow, Details, Tabs, List, Column, Row, Card, Text, Button, Divider, Icon).',
  'Always include a component with id "root". Prefer StatTile, Callout, EventRow, EmailRow, and Details over raw emoji text cards.',
  'EmailRow includes built-in Archive/Mark read/Trash/Draft reply controls when given account, threadId, and optional replyPrompt.',
  'Standalone Button actions support: gmail_archive ({account, threadId}), gmail_mark_read ({account, threadId}),',
  'gmail_trash ({account, threadId}), ask_quack ({prompt}), and open_url ({url}).',
].join(' ');

/** Tool letting an agent validate and seal an interactive A2UI v1.0 surface directly into the session's artifacts. */
export function renderUiTool(): ToolRegistration {
  return defineTool({
    name: 'render_ui',
    description: RENDER_UI_DESC,
    parameters: obj({
      title: str({ description: 'Short dashboard title shown in the artifact header and summary' }),
      components: arr(unknown(), { description: 'Flat array of A2UI v1.0 components (must include id: "root")' }),
      data: opt(unknown({ description: 'Optional JSON object for the surface root data model (referenced via {"@path": "/..."})' })),
      surfaceId: opt(str({ description: 'Optional surface ID (defaults to "dashboard")' })),
    }, { open: true }),
    replay: 'safe',
    async execute(args, api, ctx) {
      const components = args.components.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)));
      const data = args.data && typeof args.data === 'object' && !Array.isArray(args.data) ? (args.data as Record<string, unknown>) : undefined;
      const doc = buildA2uiSurface({ title: args.title, surfaceId: args.surfaceId, components, data });
      const content = JSON.stringify(doc);
      const problems = validateA2uiSurface(content);
      if (problems.length) {
        return {
          output: [{ type: 'text' as const, text: `A2UI surface invalid; fix and retry:\n- ${problems.join('\n- ')}` }],
          isError: true,
        };
      }
      const { artifact } = await sealContent(api, A2UI_SURFACE_KIND, content, ctx);
      return { output: [{ type: 'text' as const, text: `Rendered A2UI surface "${doc.title}" (${A2UI_SURFACE_KIND.kind} v${artifact.version}).` }] };
    },
  }) as ToolRegistration;
}
