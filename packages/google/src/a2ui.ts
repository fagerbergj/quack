import { Catalog, MessageProcessor } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { STRICT_VALIDATION } from '@a2ui/web_core/validation';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { arr, obj, opt, str, unknown } from '@earendil-works/pi-schema';
import { isPlainObject, sealContent, type ArtifactKind } from '@quack/sdk';
import { extendA2uiBasicCatalog, QUACK_A2UI_CATALOG_ID } from '@quack/sdk/a2ui';

export const A2UI_DASHBOARD_CATALOG_ID = QUACK_A2UI_CATALOG_ID;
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
    { version: '1.0', createSurface: { surfaceId, catalogId: A2UI_DASHBOARD_CATALOG_ID } },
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
  if (!isPlainObject(v)) return false;
  return (['@path', 'path', 'call'] as const).some((k) => typeof v[k] === 'string' && v[k].trim().length > 0);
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
  if ('functionCall' in action && action.functionCall !== undefined) {
    problems.push(`component "${owner}" must use an allowlisted action.event (not action.functionCall)`);
    return;
  }
  const ev = action.event;
  if (!isPlainObject(ev)) return;
  const name = typeof ev.name === 'string' ? ev.name.trim() : '';
  if (!ALLOWED_ACTIONS.has(name)) {
    problems.push(`component "${owner}" uses unsupported action "${name}" (allowed: ${[...ALLOWED_ACTIONS].join(', ')})`);
    return;
  }
  checkActionContext(owner, name, isPlainObject(ev.context) ? ev.context : {}, problems);
}

const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CALLOUT_BODY_MAX = 220;

function checkContentHygiene(c: Record<string, unknown>, owner: string, problems: string[]): void {
  const type = typeof c.component === 'string' ? c.component : '';
  if (type === 'Callout' && typeof c.body === 'string') {
    const body = c.body.trim();
    if (body.length > CALLOUT_BODY_MAX) {
      problems.push(`component "${owner}" (Callout): body must be a concise 1-2 sentence single-topic note (<= ${CALLOUT_BODY_MAX} chars, got ${body.length}); move longer details into a collapsed Details block or separate EventRow/EmailRow items`);
    }
    const nonEmptyLines = body.split('\n').filter((line) => line.trim());
    if (/\n\s*\n/.test(body) || nonEmptyLines.length > 2) {
      problems.push(`component "${owner}" (Callout): body must stay a single-topic note without multiple paragraphs or lists; split unrelated items or move extra context into Details`);
    }
  }
  if (type === 'StatTile') {
    for (const field of ['label', 'detail'] as const) {
      if (typeof c[field] === 'string' && c[field].includes('·')) {
        problems.push(`component "${owner}" (StatTile): ${field} must not join facts with middots ("·"); keep it to one short phrase`);
      }
    }
  }
}

function checkComponentSchema(c: Record<string, unknown>, idx: number, problems: string[]): void {
  const id = typeof c.id === 'string' ? c.id : '';
  const type = typeof c.component === 'string' ? c.component : '';
  const label = id || `#${idx}`;
  if (!id || !SAFE_ID_RE.test(id)) {
    problems.push(`component "${label}": id must match [A-Za-z_][A-Za-z0-9_]* (use underscores or camelCase, no hyphens)`);
  }
  const api = type ? quackDashboardCatalog.components.get(type) : undefined;
  if (!api) {
    problems.push(`component "${label}": unknown component "${type}"`);
    return;
  }
  const props = { ...c };
  delete props.id;
  delete props.component;
  const res = api.schema.safeParse(props);
  if (!res.success) {
    const details = res.error.issues.map((i) => `${i.path.length ? i.path.join('.') : 'root'}: ${i.message}`).join('; ');
    problems.push(`component "${label}" (${type}): ${details}`);
  }
}

function checkComponentGraph(messages: A2uiWireMessage[], problems: string[], alreadyReported: ReadonlySet<string>): void {
  const comps: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    const upd = msg.updateComponents as { components?: unknown } | undefined;
    if (Array.isArray(upd?.components)) {
      for (const c of upd.components) if (c && typeof c === 'object') comps.push(c as Record<string, unknown>);
    }
  }
  const ids = new Set(comps.map((c) => (typeof c.id === 'string' ? c.id : '')).filter(Boolean));
  if (!ids.has('root')) problems.push('surface must include a component with id "root"');
  comps.forEach((c, idx) => {
    const owner = typeof c.id === 'string' ? c.id : '?';
    if (!alreadyReported.has(owner)) checkComponentSchema(c, idx, problems);
    for (const ref of collectChildRefs(c)) {
      if (!ids.has(ref)) problems.push(`component "${owner}" references missing child "${ref}"`);
    }
    if (isPlainObject(c.action)) checkSingleAction(owner, c.action, problems);
    checkContentHygiene(c, owner, problems);
  });
}

// Coupled to @a2ui/web_core's strict component validation message; a2ui.test.ts asserts single reporting if upstream rewords it.
const REPORTED_COMP_RE = /Validation failed for component '[^']+' \(([^)]+)\)/;

/** Validates a serialized A2uiSurfaceDocument with @a2ui/web_core STRICT_VALIDATION, graph checks, and safe URL checks. */
export function validateA2uiSurface(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ['surface payload is not valid JSON'];
  }
  if (!isPlainObject(parsed)) return ['surface payload must be a JSON object'];
  const doc = parsed as Partial<A2uiSurfaceDocument>;
  if (typeof doc.title !== 'string' || !doc.title.trim()) return ['title must be a non-empty string'];
  if (!Array.isArray(doc.messages) || doc.messages.length === 0) return ['messages must be a non-empty A2UI v1.0 message array'];

  const problems: string[] = [];
  const alreadyReported = new Set<string>();
  const processor = new MessageProcessor([quackDashboardCatalog, basicCatalog], undefined, {
    validationConfig: STRICT_VALIDATION,
    reportErrorsOnly: true,
    errorHandler: (err) => {
      const e = err as { error?: { path?: string; message?: string } };
      const msg = e.error?.message ?? 'A2UI validation failed';
      const idMatch = REPORTED_COMP_RE.exec(msg);
      if (idMatch?.[1]) alreadyReported.add(idMatch[1]);
      problems.push(e.error?.path ? `${e.error.path}: ${msg}` : msg);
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
  checkComponentGraph(doc.messages, problems, alreadyReported);
  checkUnsafeUrls(doc.messages, 'messages', problems);
  return [...new Set(problems)];
}

const RENDER_UI_DESC = [
  'Render an interactive A2UI v1.0 dashboard as a sealed artifact.',
  'STRICT RULES: (1) Every component needs an "id" matching [A-Za-z_][A-Za-z0-9_]* (NO hyphens; must include id:"root").',
  '(2) Do NOT pass extra keys like gap, style, or spacing.',
  '(3) Multi-child containers take "children":[...]: Column, Row, List, Grid (columns: 2|3|4).',
  '(4) Single-child containers take "child":"id": Card, Details (summary, child, open?), Callout (title, body?, tone?, child?), EventRow (day, time, title, location?, meta?, note?, badge?, tone?, child?), Tabs (tabs:[{title, child}]), Button (child, variant?:"default"|"primary"|"borderless", action:{event:{name, context}}).',
  '(5) Rich leaf components (no child boilerplate needed): StatTile (label, value, detail?, tone?), Badge (text, tone?), Text (text, variant?:"body"|"caption"), EmailRow (sender, subject, summary?, time?, account, threadId, badge?, tone?, replyPrompt?, replyLabel?, actions?:["archive","mark_read","trash"]).',
  '(6) Content discipline: Callout.body MUST be a concise 1–2 sentence single-topic note (<= 220 chars, no multi-paragraph walls or combined unrelated topics); put longer context in a collapsed Details block or separate EventRow/EmailRow items. Keep StatTile label/detail short (<= 24 chars) with NO middots ("·").',
  'Allowed tones: neutral, accent, info, success, warning, danger.',
  'Button event names & required context: gmail_archive|gmail_mark_read|gmail_trash ({account, threadId}), ask_quack ({prompt}), open_url ({url}).',
  'Example: [{"id":"root","component":"Column","children":["stats","tabs"]},{"id":"stats","component":"Grid","columns":4,"children":["s1"]},{"id":"s1","component":"StatTile","label":"Today","value":"1","detail":"6:00 PM","tone":"accent"},{"id":"tabs","component":"Tabs","tabs":[{"title":"Agenda","child":"ev1"},{"title":"Inbox","child":"m1"}]},{"id":"ev1","component":"EventRow","day":"Today","time":"6:00 PM","title":"Dinner"},{"id":"m1","component":"EmailRow","sender":"Alex","subject":"Checking in","account":"me@gmail.com","threadId":"t1","replyPrompt":"Draft a reply to Alex"}]',
].join(' ');

function serializeA2uiInput(input: unknown): string {
  if (!isPlainObject(input)) {
    throw new Error('a2ui.surface content must be a JSON object with { title, components, data?, surfaceId? } or a full A2UI document.');
  }
  if (Array.isArray(input.messages)) return JSON.stringify(input);
  if (typeof input.title !== 'string' || !Array.isArray(input.components)) {
    throw new Error('a2ui.surface content requires string "title" and array "components".');
  }
  const components = input.components.filter(isPlainObject);
  const data = isPlainObject(input.data) ? input.data : undefined;
  const surfaceId = typeof input.surfaceId === 'string' ? input.surfaceId : undefined;
  return JSON.stringify(buildA2uiSurface({ title: input.title, surfaceId, components, data }));
}

export const A2UI_SURFACE_KIND: ArtifactKind = {
  kind: 'a2ui.surface',
  path: '',
  description: 'Interactive A2UI v1.0 dashboard surface rendered inline and on #/google.',
  schema: `Pass content: { title, components, data?, surfaceId? }.\n${RENDER_UI_DESC}`,
  serialize: serializeA2uiInput,
  validate: validateA2uiSurface,
  summarize(raw) {
    const doc = JSON.parse(raw) as { title?: string };
    return typeof doc.title === 'string' ? doc.title : 'A2UI dashboard';
  },
};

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
      const content = serializeA2uiInput(args);
      const problems = validateA2uiSurface(content);
      if (problems.length) {
        return {
          output: [{ type: 'text' as const, text: `A2UI surface invalid; fix and retry:\n- ${problems.join('\n- ')}` }],
          isError: true,
        };
      }
      const { artifact } = await sealContent(api, A2UI_SURFACE_KIND, content, ctx);
      return { output: [{ type: 'text' as const, text: `Rendered A2UI surface "${artifact.summary ?? 'A2UI dashboard'}" (${A2UI_SURFACE_KIND.kind} v${artifact.version}).` }] };
    },
  }) as ToolRegistration;
}
