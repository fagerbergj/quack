import type { ArtifactKind, EvalCase, Modality, RenderModality } from './types.ts';

function isUiHtml(text: string): boolean {
  const trimmed = text.trimStart().toLowerCase();
  return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html') || (trimmed.includes('<style') && trimmed.includes('<div'));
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
    match: ({ key, tags, raw }) => hasAny(key, ['mockup', 'html']) || hasAnyTag(tags, ['ui', 'mockup']) || isUiHtml(raw),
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
