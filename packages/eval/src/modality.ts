import type { ArtifactKind, EvalCase, Modality, RenderModality } from './types.ts';

function isUiHtml(text: string, htmlKey = false): boolean {
  const trimmed = text.trimStart().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html') || (trimmed.includes('<style') && trimmed.includes('<div'))) {
    return true;
  }
  return htmlKey && trimmed.startsWith('<') && trimmed.includes('>');
}

function isA2uiJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  return trimmed.includes('"surfaceUpdate"') || trimmed.includes('"createSurface"') || trimmed.includes('"updateComponents"') || trimmed.includes('"beginRendering"') || trimmed.includes('"a2ui"');
}

function hasAny(text: string, needles: readonly string[]): boolean {
  return needles.some((n) => text.includes(n));
}

function hasAnyTag(tags: string[], needles: readonly string[]): boolean {
  return needles.some((n) => tags.includes(n));
}

type ModalityResult = { kind: ArtifactKind; renderModality: RenderModality; modality: Modality; mediaType: string };
type ModalitySignals = { key: string; tags: string[]; title: string; raw: string };

const MODALITY_RULES: Array<{ match: (s: ModalitySignals) => boolean; result: (s: ModalitySignals) => ModalityResult }> = [
  {
    match: ({ key, tags, raw }) => key.includes('a2ui') || tags.includes('a2ui') || isA2uiJson(raw),
    result: () => ({ kind: 'a2ui', renderModality: 'a2ui', modality: 'ui', mediaType: 'application/json' }),
  },
  {
    // Vision inspection cases evaluate a UI screenshot in prose/JSON — never wrap text reports in an HTML iframe.
    match: ({ key, tags, raw }) => tags.includes('vision') && !isUiHtml(raw, hasAny(key, ['mockup', 'html'])),
    result: () => ({ kind: 'analysis', renderModality: 'text', modality: 'analysis', mediaType: 'text/markdown' }),
  },
  {
    match: ({ key, tags, raw }) => {
      const uiTagged = hasAny(key, ['mockup', 'html']) || hasAnyTag(tags, ['ui', 'mockup', 'mockups', 'ui-mockup']);
      return isUiHtml(raw, uiTagged) || (uiTagged && !raw.trim());
    },
    result: ({ key }) => ({ kind: key.includes('mockup') ? 'mockup' : 'html', renderModality: 'html', modality: 'ui', mediaType: 'text/html' }),
  },
  {
    match: ({ key, tags }) => /(?:^|[._-])review(?:$|[._-])/.test(key) || hasAnyTag(tags, ['review', 'code-review', 'pr-review']),
    result: () => ({ kind: 'markdown', renderModality: 'text', modality: 'code', mediaType: 'text/markdown' }),
  },
  {
    match: ({ key, tags, title, raw }) => hasAny(key, ['code', 'diff']) || tags.includes('code') || title.includes('code') || /^```[\w-]*\n/.test(raw.trim()),
    result: () => ({ kind: 'code', renderModality: 'code', modality: 'code', mediaType: 'text/plain' }),
  },
  {
    match: ({ key, tags }) => hasAny(key, ['research', 'report', 'analysis']) || hasAnyTag(tags, ['analysis', 'research']),
    result: () => ({ kind: 'analysis', renderModality: 'text', modality: 'analysis', mediaType: 'text/markdown' }),
  },
];

/** Classifies a case's output modality from metadata, artifact keys, or raw content. */
export function inferModality(evalCase?: EvalCase, artifactKey?: string, rawContent?: string): ModalityResult {
  const signals: ModalitySignals = {
    key: (artifactKey ?? '').toLowerCase(),
    tags: (evalCase?.tags ?? []).map((t) => t.toLowerCase()),
    title: (evalCase?.title ?? '').toLowerCase(),
    raw: rawContent ?? '',
  };
  for (const rule of MODALITY_RULES) {
    if (rule.match(signals)) return rule.result(signals);
  }
  return { kind: hasAny(signals.raw, ['# ', '**']) ? 'markdown' : 'text', renderModality: 'text', modality: 'prose', mediaType: 'text/markdown' };
}

const escapeHtml = (s: string): string =>
  s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]!));

const strOf = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function lookupPath(root: unknown, rawPath: string): unknown {
  const parts = rawPath.replace(/^\/+/, '').split('/').filter(Boolean);
  let cur: unknown = root;
  for (const part of parts) {
    if (!isObj(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function applyDataUpdate(target: Record<string, unknown>, rawPath: string, value: unknown): void {
  const parts = rawPath.replace(/^\/+/, '').split('/').filter(Boolean);
  if (!parts.length) {
    if (isObj(value)) Object.assign(target, value);
    return;
  }
  let cur: Record<string, unknown> = target;
  for (const part of parts.slice(0, -1)) {
    if (!isObj(cur[part])) cur[part] = {};
    cur = cur[part] as Record<string, unknown>;
  }
  cur[parts.at(-1)!] = value;
}

function resolveBoundString(v: unknown, dataModel: Record<string, unknown>, scope: unknown): string {
  let resolved: unknown = v;
  if (isObj(v)) {
    if (typeof v.literalString === 'string') return v.literalString.trim();
    const p = typeof v['@path'] === 'string' ? v['@path'] : typeof v.path === 'string' ? v.path : '';
    if (!p) return '';
    resolved = p.startsWith('/') ? lookupPath(dataModel, p) : (lookupPath(scope, p) ?? lookupPath(dataModel, p));
  }
  if (typeof resolved === 'string') return resolved.trim();
  return typeof resolved === 'number' || typeof resolved === 'boolean' ? String(resolved) : '';
}

function collectA2uiMessages(raw: unknown): { title: string; messages: unknown[] } {
  if (Array.isArray(raw)) return { title: '', messages: raw };
  if (isObj(raw)) {
    const title = strOf(raw.title);
    if (Array.isArray(raw.messages)) return { title, messages: raw.messages };
    return { title, messages: [raw] };
  }
  return { title: '', messages: [] };
}

function extractA2uiComponents(raw: unknown): { title: string; components: Array<Record<string, unknown>>; dataModel: Record<string, unknown> } {
  const { title, messages } = collectA2uiMessages(raw);
  const components: Array<Record<string, unknown>> = [];
  const dataModel: Record<string, unknown> = isObj(raw) && isObj(raw.data) ? { ...raw.data } : {};
  for (const msg of messages) {
    if (!isObj(msg)) continue;
    const update = isObj(msg.surfaceUpdate) ? msg.surfaceUpdate : isObj(msg.updateComponents) ? msg.updateComponents : msg;
    if (Array.isArray(update.components)) {
      for (const c of update.components) if (isObj(c)) components.push(c);
    }
    const dm = isObj(msg.updateDataModel) ? msg.updateDataModel : isObj(msg.dataModelUpdate) ? msg.dataModelUpdate : undefined;
    if (dm) applyDataUpdate(dataModel, strOf(dm.path), dm.value);
  }
  return { title, components, dataModel };
}

function unwrapComp(comp: Record<string, unknown>): { type: string; props: Record<string, unknown> } {
  if (typeof comp.component === 'string') return { type: comp.component, props: comp };
  const entry = Object.entries(comp).find(([k, v]) => k !== 'id' && isObj(v));
  return entry ? { type: entry[0], props: entry[1] as Record<string, unknown> } : { type: 'Block', props: comp };
}

type RefRenderer = (id: unknown) => string;
type ListRenderer = (refs: unknown) => string;
type StrResolver = (v: unknown) => string;

const LEAF_RENDERERS: Record<string, (props: Record<string, unknown>, renderRef: RefRenderer, str: StrResolver) => string> = {
  Divider: () => '<hr class="a2ui-div" />',
  Callout: (props, renderRef, str) => {
    const title = escapeHtml(str(props.title) || str(props.label));
    const body = escapeHtml(str(props.body) || str(props.text));
    const tone = escapeHtml(str(props.tone) || 'info');
    const child = renderRef(props.child);
    return `<div class="a2ui-callout a2ui-tone-${tone}">${title ? `<div class="a2ui-ctitle">${title}</div>` : ''}${body ? `<p class="a2ui-text">${body}</p>` : ''}${child ? `<div style="margin-top:8px">${child}</div>` : ''}</div>`;
  },
  StatTile: (props, _, str) => {
    const label = escapeHtml(str(props.label) || str(props.title));
    const val = escapeHtml(str(props.value));
    const detail = escapeHtml(str(props.detail));
    return `<div class="a2ui-stat"><div class="a2ui-tag">${label}</div><div class="a2ui-val">${val}</div>${detail ? `<div class="a2ui-muted">${detail}</div>` : ''}</div>`;
  },
  EventRow: (props, renderRef, str) => {
    const title = escapeHtml(str(props.title) || str(props.label));
    const when = [str(props.day), str(props.time)].filter(Boolean).join(' ');
    const sub = [str(props.location), str(props.meta), str(props.note), str(props.detail), str(props.account)].filter(Boolean).join(' — ');
    const child = renderRef(props.child);
    return `<div class="a2ui-rowcard"><div class="a2ui-rowhead"><strong>${title}</strong>${when ? `<span class="a2ui-muted">${escapeHtml(when)}</span>` : ''}</div>${sub ? `<div class="a2ui-muted">${escapeHtml(sub)}</div>` : ''}${child ? `<div style="margin-top:6px">${child}</div>` : ''}</div>`;
  },
  EmailRow: (props, _, str) => {
    const sender = escapeHtml(str(props.sender) || 'Sender');
    const subj = escapeHtml(str(props.subject));
    const body = escapeHtml(str(props.summary) || str(props.body));
    const time = escapeHtml(str(props.time));
    return `<div class="a2ui-rowcard"><div class="a2ui-rowhead"><strong>${sender}</strong>${time ? `<span class="a2ui-muted">${time}</span>` : ''}</div>${subj ? `<div class="a2ui-subj">${subj}</div>` : ''}${body ? `<div class="a2ui-muted">${body}</div>` : ''}</div>`;
  },
  Button: (props, renderRef, str) => {
    const inner = renderRef(props.child) || escapeHtml(str(props.label) || str(props.title)) || 'Action';
    return `<button type="button" class="a2ui-btn">${inner}</button>`;
  },
  Text: (props, _, str) => `<p class="a2ui-text">${escapeHtml(str(props.text) || str(props.body) || str(props.title))}</p>`,
  Heading: (props, _, str) => `<p class="a2ui-ctitle">${escapeHtml(str(props.text) || str(props.title))}</p>`,
};

function renderA2uiLeaf(type: string, props: Record<string, unknown>, renderRef: RefRenderer, str: StrResolver): string {
  const fn = LEAF_RENDERERS[type];
  if (fn) return fn(props, renderRef, str);
  const title = escapeHtml(str(props.title) || str(props.label));
  const body = escapeHtml(str(props.body) || str(props.text) || str(props.summary));
  return `<div class="a2ui-card"><span class="a2ui-tag">${escapeHtml(type)}</span>${title ? `<div><strong>${title}</strong></div>` : ''}${body ? `<div class="a2ui-muted">${body}</div>` : ''}</div>`;
}

const CONTAINER_RENDERERS: Record<string, (props: Record<string, unknown>, renderRef: RefRenderer, renderList: ListRenderer, str: StrResolver) => string> = {
  Column: (props, _, renderList) => `<div class="a2ui-col">${renderList(props.children)}</div>`,
  List: (props, _, renderList) => `<div class="a2ui-col">${renderList(props.children)}</div>`,
  Row: (props, _, renderList) => `<div class="a2ui-row">${renderList(props.children)}</div>`,
  Grid: (props, _, renderList) => {
    const cols = typeof props.columns === 'number' && props.columns >= 2 && props.columns <= 4 ? props.columns : 2;
    return `<div class="a2ui-grid a2ui-grid-${cols}">${renderList(props.children)}</div>`;
  },
  Card: (props, renderRef, renderList) => `<div class="a2ui-card">${renderRef(props.child) || renderList(props.children)}</div>`,
  Details: (props, renderRef, renderList, str) => {
    const sum = escapeHtml(str(props.summary) || str(props.title) || 'Details');
    const openAttr = props.open === true ? ' open' : '';
    return `<details${openAttr} class="a2ui-card"><summary class="a2ui-ctitle">${sum}</summary><div class="a2ui-col" style="margin-top:8px">${renderRef(props.child) || renderList(props.children)}</div></details>`;
  },
  Tabs: (props, renderRef, _, str) => {
    const tabs = Array.isArray(props.tabs) ? props.tabs.filter(isObj) : [];
    return `<div class="a2ui-col">${tabs.map((t) => `<section class="a2ui-tabsec"><h3 class="a2ui-sec">${escapeHtml(str(t.title) || 'Section')}</h3>${renderRef(t.child)}</section>`).join('')}</div>`;
  },
};

function renderTemplateChildList(
  refs: Record<string, unknown>,
  byId: ReadonlyMap<string, Record<string, unknown>>,
  seen: Set<string>,
  dataModel: Record<string, unknown>,
  scope: unknown,
): string {
  const cid = strOf(refs.componentId);
  if (!cid) return '';
  const path = strOf(refs.path);
  const tmpl = byId.get(cid);
  const items = path ? (path.startsWith('/') ? lookupPath(dataModel, path) : (lookupPath(scope, path) ?? lookupPath(dataModel, path))) : undefined;
  if (Array.isArray(items)) {
    if (!items.length) return '<div class="a2ui-muted">No items</div>';
    if (tmpl) return items.map((item) => renderA2uiNode(tmpl, byId, new Set(seen), dataModel, item)).join('');
  }
  return `<div class="a2ui-muted">Template items (${escapeHtml(path || cid)})</div>`;
}

function renderA2uiNode(
  comp: Record<string, unknown>,
  byId: ReadonlyMap<string, Record<string, unknown>>,
  seen: Set<string>,
  dataModel: Record<string, unknown>,
  scope?: unknown,
): string {
  const id = strOf(comp.id);
  if (id && seen.has(id)) return '';
  if (id) seen.add(id);
  const str: StrResolver = (v) => resolveBoundString(v, dataModel, scope);
  const renderRef: RefRenderer = (ref) => {
    const cid = typeof ref === 'string' ? ref : isObj(ref) ? strOf(ref.id) : '';
    const child = cid ? byId.get(cid) : undefined;
    return child ? renderA2uiNode(child, byId, seen, dataModel, scope) : '';
  };
  const renderList: ListRenderer = (refs) => {
    if (Array.isArray(refs)) return refs.map(renderRef).join('');
    if (!isObj(refs)) return '';
    if (Array.isArray(refs.explicitList)) return refs.explicitList.map(renderRef).join('');
    return renderTemplateChildList(refs, byId, seen, dataModel, scope);
  };
  const { type, props } = unwrapComp(comp);
  const container = CONTAINER_RENDERERS[type];
  return container ? container(props, renderRef, renderList, str) : renderA2uiLeaf(type, props, renderRef, str);
}

function renderA2uiStyle(dark: boolean): string {
  const bg = dark ? '#111318' : '#fafaf9';
  const surf = dark ? '#181b22' : '#ffffff';
  const soft = dark ? '#1e222b' : '#f4f4f2';
  const border = dark ? '#2b303b' : '#e7e5e4';
  const ink = dark ? '#e7e9ee' : '#1c1917';
  const muted = dark ? '#9ca3af' : '#6b7280';
  return `<style>*{box-sizing:border-box}body{margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif;background:${bg};color:${ink};font-size:13.5px}.a2ui-wrap,.a2ui-col{display:flex;flex-direction:column;gap:10px}.a2ui-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.a2ui-grid{display:grid;gap:10px;grid-template-columns:repeat(2,minmax(0,1fr))}@media(min-width:520px){.a2ui-grid-3{grid-template-columns:repeat(3,minmax(0,1fr))}.a2ui-grid-4{grid-template-columns:repeat(4,minmax(0,1fr))}}.a2ui-title{margin:0 0 2px;font-size:16px;font-weight:700}.a2ui-sec{margin:4px 0 6px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${muted}}.a2ui-card,.a2ui-stat,.a2ui-rowcard,.a2ui-callout{padding:11px 13px;border-radius:14px;border:1px solid ${border};background:${surf}}.a2ui-callout{background:${soft}}.a2ui-tone-info{border-color:#3b82f680}.a2ui-tone-warning{border-color:#f59e0b80}.a2ui-tone-danger{border-color:#ef444480}.a2ui-ctitle{font-weight:600;margin-bottom:3px}.a2ui-tag{font-size:11px;font-weight:600;color:${muted};text-transform:uppercase;letter-spacing:.04em}.a2ui-val{font-size:20px;font-weight:700;margin:2px 0}.a2ui-rowhead{display:flex;justify-content:space-between;gap:8px;align-items:baseline}.a2ui-subj{font-weight:500;margin-top:2px}.a2ui-muted{font-size:12px;color:${muted};margin-top:2px;line-height:1.4}.a2ui-text{margin:0;line-height:1.5}.a2ui-div{border:0;border-top:1px solid ${border};margin:4px 0}.a2ui-btn{display:inline-block;padding:5px 11px;border-radius:8px;border:1px solid ${border};background:${soft};color:inherit;font-size:12.5px}</style>`;
}

/** Renders an A2UI JSON payload into a calm, sandbox-safe HTML preview document. */
export function renderA2uiPreviewHtml(rawJson: string, theme?: string | null): string {
  const style = renderA2uiStyle(theme === 'dark');
  try {
    const { title, components, dataModel } = extractA2uiComponents(JSON.parse(rawJson));
    if (components.length > 0) {
      const byId = new Map<string, Record<string, unknown>>();
      for (const c of components) {
        const id = strOf(c.id);
        if (id) byId.set(id, c);
      }
      const seen = new Set<string>();
      const root = byId.get('root');
      const bodyHtml = root
        ? renderA2uiNode(root, byId, seen, dataModel)
        : components.map((c) => renderA2uiNode(c, byId, seen, dataModel)).join('');
      const heading = title ? `<h2 class="a2ui-title">${escapeHtml(title)}</h2>` : '';
      return wrapSandboxHtml(`${style}<main class="a2ui-wrap" data-a2ui-preview="true">${heading}${bodyHtml}</main>`, theme);
    }
  } catch {
    // Fall through to structured source view when A2UI JSON is malformed.
  }
  return wrapSandboxHtml(`${style}<div class="a2ui-card"><span class="a2ui-tag">A2UI Source</span><pre style="margin:6px 0 0;white-space:pre-wrap;font-family:ui-monospace,monospace;font-size:12px">${escapeHtml(rawJson)}</pre></div>`, theme);
}

function emulateColorSchemeCss(html: string, themeAttr: 'light' | 'dark'): string {
  const matchTheme = themeAttr;
  const otherTheme = themeAttr === 'dark' ? 'light' : 'dark';
  const matchRe = new RegExp(`\\(\\s*prefers-color-scheme\\s*:\\s*${matchTheme}\\s*\\)`, 'gi');
  const otherRe = new RegExp(`\\(\\s*prefers-color-scheme\\s*:\\s*${otherTheme}\\s*\\)`, 'gi');
  return html.replace(/<style(\b[^>]*)>([\s\S]*?)<\/style>/gi, (_, attrs: string, css: string) =>
    `<style${attrs}>${css.replace(matchRe, '(min-width: 0px)').replace(otherRe, '(max-width: -1px)')}</style>`,
  );
}

/** Wraps HTML artifact content with a strict CSP meta tag and optional light/dark theme emulation. */
export function wrapSandboxHtml(rawHtml: string, theme?: string | null): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />`;
  const themeAttr = theme === 'dark' ? 'dark' : 'light';
  const themeCss = `<style>:root{color-scheme:${themeAttr};}</style>`;
  const themeShim = theme === 'dark' || theme === 'light'
    ? `<script>(function(){var orig=window.matchMedia;window.matchMedia=function(q){var m=/prefers-color-scheme\\s*:\\s*(dark|light)/i.exec(String(q));if(m){var ok=m[1].toLowerCase()==='${themeAttr}';return{matches:ok,media:q,onchange:null,addListener:function(){},removeListener:function(){},addEventListener:function(){},removeEventListener:function(){},dispatchEvent:function(){return false;}};}return orig?orig.call(window,q):{matches:false,media:q};};})();</script>`
    : '';
  const themed = theme === 'dark' || theme === 'light' ? emulateColorSchemeCss(rawHtml, themeAttr) : rawHtml;
  if (/<head[\s>]/i.test(themed)) {
    return themed
      .replace(/<html([^>]*)>/i, (_, attrs: string) => `<html${attrs.replace(/\sdata-theme="[^"]*"/i, '')} data-theme="${themeAttr}">`)
      .replace(/<head([^>]*)>/i, `<head$1>\n${cspMeta}\n${themeCss}${themeShim ? `\n${themeShim}` : ''}`);
  }
  return `<!doctype html><html lang="en" data-theme="${themeAttr}"><head><meta charset="utf-8">${cspMeta}${themeCss}${themeShim}</head><body>${themed}</body></html>`;
}
