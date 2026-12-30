import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { defineTool } from '@earendil-works/pi-durable';
import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appEndpoint, badRequest, isPlainObject, mapLimit } from '@quack/sdk';

export type PreviewViewport = 'desktop' | 'mobile';
export type PreviewColorScheme = 'light' | 'dark';

export type PreviewCapture = {
  viewport: PreviewViewport;
  colorScheme: PreviewColorScheme;
  mimeType: 'image/png';
  data: string;
};

export type PreviewRenderRequest = {
  html: string;
  viewports: PreviewViewport[];
  colorSchemes: PreviewColorScheme[];
};

const VIEWPORT_SIZE: Record<PreviewViewport, { width: number; height: number }> = {
  desktop: { width: 1280, height: 900 },
  mobile: { width: 390, height: 844 },
};
const VALID_VIEWPORTS = new Set<PreviewViewport>(['desktop', 'mobile']);
const VALID_SCHEMES = new Set<PreviewColorScheme>(['light', 'dark']);
const MAX_PREVIEW_HTML_BYTES = 256 * 1024;
const RENDER_TIMEOUT_MS = 30_000;
const RENDER_CONCURRENCY = 2;

const CSP_TAG = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />`;

/** Validates optional `extensions.mockups.settings` values. */
export function mockupSettingsProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return ['mockups settings must be an object'];
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (key !== 'visualRendererUrl') problems.push(`unknown mockups setting "${key}"`);
  }
  if (raw.visualRendererUrl !== undefined && raw.visualRendererUrl !== '') {
    if (typeof raw.visualRendererUrl !== 'string') {
      problems.push('visualRendererUrl must be a string');
    } else {
      try {
        const u = new URL(raw.visualRendererUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') problems.push('visualRendererUrl must use http:// or https://');
      } catch {
        problems.push('visualRendererUrl must be a valid http(s) URL');
      }
    }
  }
  return problems;
}

/** Parses and bounds a `POST /render` request body. */
export function parseRenderRequest(raw: unknown): PreviewRenderRequest {
  if (!isPlainObject(raw)) throw badRequest('request body must be a JSON object');
  const html = typeof raw.html === 'string' ? raw.html.trim() : '';
  if (!html) throw badRequest('html must be a non-empty string');
  if (Buffer.byteLength(html, 'utf8') > MAX_PREVIEW_HTML_BYTES) {
    throw badRequest(`html exceeds ${MAX_PREVIEW_HTML_BYTES} byte limit`);
  }
  const viewports = parseEnumList(raw.viewports, VALID_VIEWPORTS, ['desktop', 'mobile'], 'viewports');
  const colorSchemes = parseEnumList(raw.colorSchemes, VALID_SCHEMES, ['light', 'dark'], 'colorSchemes');
  return { html, viewports, colorSchemes };
}

function parseEnumList<T extends string>(raw: unknown, allowed: ReadonlySet<T>, fallback: T[], field: string): T[] {
  if (raw === undefined) return fallback;
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest(`${field} must be a non-empty array`);
  const out: T[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !allowed.has(item as T)) throw badRequest(`invalid ${field} entry "${String(item)}"`);
    if (!out.includes(item as T)) out.push(item as T);
  }
  return out;
}

function applyThemeMedia(html: string, scheme: PreviewColorScheme): string {
  const other: PreviewColorScheme = scheme === 'dark' ? 'light' : 'dark';
  const activeRe = new RegExp(`\\(\\s*prefers-color-scheme\\s*:\\s*${scheme}\\s*\\)`, 'gi');
  const inactiveRe = new RegExp(`\\(\\s*prefers-color-scheme\\s*:\\s*${other}\\s*\\)`, 'gi');
  return html.replace(/<style(\b[^>]*)>([\s\S]*?)<\/style>/gi, (_, attrs: string, css: string) =>
    `<style${attrs}>${css.replace(activeRe, '(min-width: 0px)').replace(inactiveRe, '(max-width: -1px)')}</style>`,
  );
}

/** Wraps HTML with strict CSP and explicit light/dark theme + media-query emulation. */
export function wrapPreviewHtml(rawHtml: string, scheme: PreviewColorScheme): string {
  const themed = applyThemeMedia(rawHtml, scheme);
  const headInject = `${CSP_TAG}\n<style>:root{color-scheme:${scheme};}</style>`;
  if (/<head[\s>]/i.test(themed)) {
    return themed
      .replace(/<html([^>]*)>/i, (_, attrs: string) => `<html${attrs.replace(/\sdata-theme="[^"]*"/i, '')} data-theme="${scheme}">`)
      .replace(/<head([^>]*)>/i, `<head$1>\n${headInject}`);
  }
  return `<!doctype html><html lang="en" data-theme="${scheme}"><head><meta charset="utf-8">${headInject}</head><body>${themed}</body></html>`;
}

/** Renders HTML screenshots across viewports and themes through a remote Crawl4AI service. */
export async function renderPreviewScreenshots(
  req: PreviewRenderRequest,
  opts: { rendererUrl: string; token?: string; fetch?: typeof fetch; signal?: AbortSignal },
): Promise<PreviewCapture[]> {
  const baseUrl = opts.rendererUrl.trim().replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const jobs: Array<{ wrapped: string; viewport: PreviewViewport; colorScheme: PreviewColorScheme }> = [];
  for (const colorScheme of req.colorSchemes) {
    const wrapped = wrapPreviewHtml(req.html, colorScheme);
    for (const viewport of req.viewports) jobs.push({ wrapped, viewport, colorScheme });
  }
  return mapLimit(jobs, RENDER_CONCURRENCY, async ({ wrapped, viewport, colorScheme }) => {
    const { width, height } = VIEWPORT_SIZE[viewport];
    const timeout = AbortSignal.timeout(RENDER_TIMEOUT_MS);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.token?.trim()) headers.authorization = `Bearer ${opts.token.trim()}`;
    const res = await doFetch(`${baseUrl}/crawl`, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        urls: [`raw:${wrapped}`],
        browser_config: { type: 'BrowserConfig', params: { headless: true, text_mode: false, viewport_width: width, viewport_height: height } },
        crawler_config: { type: 'CrawlerRunConfig', params: { screenshot: true, screenshot_wait_for: 0.15, cache_mode: 'bypass' } },
      }),
    });
    if (!res.ok) throw new Error(`visual renderer HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const payload = (await res.json()) as { results?: Array<{ success?: boolean; screenshot?: string; error_message?: string }> };
    const first = payload.results?.[0];
    if (!first?.success || !first.screenshot) {
      throw new Error(`visual renderer failed: ${first?.error_message ?? 'missing screenshot'}`);
    }
    return { viewport, colorScheme, mimeType: 'image/png' as const, data: first.screenshot };
  });
}

const previewParams = obj({
  path: opt(str({ minLength: 1, description: 'Workspace-relative HTML file to render (e.g. "artifacts/mockup.html")' })),
  html: opt(str({ minLength: 1, description: 'Inline self-contained HTML document (use either path or html)' })),
  viewports: opt(arr(oneOf(['desktop', 'mobile'] as const), { minItems: 1, maxItems: 2, description: 'Viewports to capture (default: ["desktop", "mobile"])' })),
  colorSchemes: opt(arr(oneOf(['light', 'dark'] as const), { minItems: 1, maxItems: 2, description: 'Themes to capture (default: ["light", "dark"])' })),
}, { open: true });

const errResult = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

/** Session tool that renders HTML via `/apps/mockups/render` and returns PNG images for visual self-verification. */
export function previewScreenshotTool(opts: { endpoint?: { url: string; token: string }; fetch?: typeof fetch } = {}) {
  return defineTool({
    name: 'preview_screenshot',
    description: 'Render a self-contained HTML file or inline HTML document at desktop (1280x900) and mobile (390x844) in light and dark themes and return the PNG screenshots so you can visually inspect layout, alignment, dark mode, and mobile overflow before delivering.',
    parameters: previewParams,
    replay: 'safe',
    async execute(args, api, ctx) {
      let html = typeof args.html === 'string' ? args.html.trim() : '';
      if (!html && typeof args.path === 'string' && args.path.trim()) {
        const read = await api.env?.readTextFile(args.path.trim(), ctx);
        if (!read?.ok) return errResult(`Could not read "${args.path}": ${read?.error ?? 'workspace unavailable'}`);
        html = read.value.trim();
      }
      if (!html) return errResult('Provide either "path" (workspace HTML file) or inline "html".');

      let ep: { url: string; token: string };
      try {
        ep = opts.endpoint ?? appEndpoint('mockups');
      } catch (err) {
        return errResult(`Visual preview unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }

      const doFetch = opts.fetch ?? fetch;
      const res = await doFetch(`${ep.url}/render`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ep.token}` },
        body: JSON.stringify({
          html,
          ...(args.viewports && { viewports: args.viewports }),
          ...(args.colorSchemes && { colorSchemes: args.colorSchemes }),
        }),
        signal: ctx.abortSignal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        return errResult(`Visual preview failed (HTTP ${res.status}): ${detail.slice(0, 300)}`);
      }
      const data = (await res.json()) as { captures?: PreviewCapture[] };
      const captures = data.captures ?? [];
      if (!captures.length) return errResult('Visual preview returned no screenshots.');

      const output: Array<TextContent | ImageContent> = [
        { type: 'text', text: `Rendered ${captures.length} preview screenshot(s). Inspect layout, hierarchy, dark-mode contrast, and 390px mobile overflow:` },
      ];
      for (const cap of captures) {
        const { width, height } = VIEWPORT_SIZE[cap.viewport];
        output.push({ type: 'text', text: `View: ${cap.viewport} (${width}x${height}), ${cap.colorScheme} theme` });
        output.push({ type: 'image', data: cap.data, mimeType: cap.mimeType });
      }
      return { output };
    },
  });
}
