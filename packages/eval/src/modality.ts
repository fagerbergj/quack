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
  return trimmed.includes('"surfaceUpdate"') || trimmed.includes('"beginRendering"') || trimmed.includes('"a2ui"');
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
    // Vision/defect inspection cases evaluate a UI screenshot in prose/JSON — never wrap text reports in an HTML iframe.
    match: ({ key, tags, raw }) => hasAnyTag(tags, ['vision', 'defects']) && !isUiHtml(raw, hasAny(key, ['mockup', 'html'])),
    result: () => ({ kind: 'analysis', renderModality: 'text', modality: 'analysis', mediaType: 'text/markdown' }),
  },
  {
    match: ({ key, tags, raw }) => {
      const htmlKey = hasAny(key, ['mockup', 'html']);
      if (isUiHtml(raw, htmlKey)) return true;
      const uiTagged = htmlKey || hasAnyTag(tags, ['ui', 'mockup', 'mockups', 'ui-mockup']);
      return uiTagged && !raw.trim();
    },
    result: ({ key }) => ({ kind: key.includes('mockup') ? 'mockup' : 'html', renderModality: 'html', modality: 'ui', mediaType: 'text/html' }),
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

function renderA2uiComponent(comp: Record<string, unknown>): string {
  const entry = Object.entries(comp).find(([k]) => k !== 'id' && typeof comp[k] === 'object' && comp[k] !== null);
  const type = typeof comp.component === 'string' ? comp.component : (entry?.[0] ?? 'Block');
  const props = (entry ? entry[1] : comp) as Record<string, unknown>;
  const rawText = typeof props.text === 'string' ? props.text : typeof props.label === 'string' ? props.label : typeof props.title === 'string' ? props.title : '';
  const text = escapeHtml(rawText);
  if (type === 'Button') return `<button type="button" class="a2ui-btn">${text || 'Action'}</button>`;
  if (type === 'Text' || type === 'Heading') return `<p class="a2ui-text">${text}</p>`;
  return `<div class="a2ui-card"><span class="a2ui-tag">${escapeHtml(type)}</span>${text ? `<div>${text}</div>` : ''}</div>`;
}

function extractA2uiComponents(raw: unknown): Array<Record<string, unknown>> {
  const msgs = Array.isArray(raw) ? raw : [raw];
  const out: Array<Record<string, unknown>> = [];
  for (const msg of msgs) {
    if (!msg || typeof msg !== 'object') continue;
    const rec = msg as Record<string, unknown>;
    const update = (rec.surfaceUpdate ?? rec.updateComponents ?? rec) as Record<string, unknown>;
    if (Array.isArray(update.components)) {
      for (const c of update.components) if (c && typeof c === 'object') out.push(c as Record<string, unknown>);
    }
  }
  return out;
}

/** Renders an A2UI JSON payload into a calm, sandbox-safe HTML preview document. */
export function renderA2uiPreviewHtml(rawJson: string, theme?: string | null): string {
  const dark = theme === 'dark';
  const style = `<style>body{margin:0;padding:16px;font-family:system-ui,sans-serif;background:${dark ? '#111318' : '#fafaf9'};color:${dark ? '#e7e9ee' : '#1c1917'}}.a2ui-wrap{display:flex;flex-direction:column;gap:10px}.a2ui-card{padding:12px;border-radius:10px;border:1px solid ${dark ? '#2b303b' : '#e7e5e4'};background:${dark ? '#181b22' : '#fff'}}.a2ui-tag{display:inline-block;font-size:11px;font-weight:600;opacity:.65;margin-bottom:4px}.a2ui-text{margin:0;line-height:1.5}.a2ui-btn{display:inline-block;padding:6px 12px;border-radius:8px;border:1px solid ${dark ? '#3c4352' : '#d6d3d1'};background:${dark ? '#232834' : '#f5f5f4'};color:inherit;font-size:13px}</style>`;
  try {
    const components = extractA2uiComponents(JSON.parse(rawJson));
    if (components.length > 0) {
      return wrapSandboxHtml(`${style}<main class="a2ui-wrap" data-a2ui-preview="true">${components.map(renderA2uiComponent).join('')}</main>`, theme);
    }
  } catch {
    // Fall through to structured source view when A2UI JSON is malformed.
  }
  return wrapSandboxHtml(`${style}<div class="a2ui-card"><span class="a2ui-tag">A2UI Source</span><pre style="margin:6px 0 0;white-space:pre-wrap;font-family:ui-monospace,monospace;font-size:12px">${escapeHtml(rawJson)}</pre></div>`, theme);
}

/** Wraps HTML artifact content with a strict CSP meta tag and optional light/dark theme attribute. */
export function wrapSandboxHtml(rawHtml: string, theme?: string | null): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />`;
  const themeAttr = theme === 'dark' ? 'dark' : 'light';
  const themeCss = `<style>:root{color-scheme:${themeAttr};}</style>`;
  if (/<head[\s>]/i.test(rawHtml)) {
    return rawHtml
      .replace(/<html([^>]*)>/i, (_, attrs: string) => `<html${attrs.replace(/\sdata-theme="[^"]*"/i, '')} data-theme="${themeAttr}">`)
      .replace(/<head([^>]*)>/i, `<head$1>\n${cspMeta}\n${themeCss}`);
  }
  return `<!doctype html><html lang="en" data-theme="${themeAttr}"><head><meta charset="utf-8">${cspMeta}${themeCss}</head><body>${rawHtml}</body></html>`;
}
