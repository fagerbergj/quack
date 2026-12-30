import type { Context } from '@earendil-works/chord/context';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import {
  appEndpoint,
  badRequest,
  captureCrawl4aiScreenshot,
  isPlainObject,
  mapLimit,
  VISUAL_VIEWPORT_DIMS,
  wrapSandboxHtml,
  type VisualColorScheme,
  type VisualViewport,
} from '@quack/sdk';

export type PreviewViewport = VisualViewport;
export type PreviewColorScheme = VisualColorScheme;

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

const VALID_VIEWPORTS = new Set<PreviewViewport>(['desktop', 'mobile']);
const VALID_SCHEMES = new Set<PreviewColorScheme>(['light', 'dark']);
const MAX_PREVIEW_HTML_BYTES = 256 * 1024;
const RENDER_CONCURRENCY = 2;

export const wrapPreviewHtml = (rawHtml: string, scheme: PreviewColorScheme): string => wrapSandboxHtml(rawHtml, scheme);

/** Validates optional `extensions.mockups.settings` values. */
export function mockupSettingsProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return ['mockups settings must be an object'];
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (key !== 'visualRendererUrl') problems.push(`unknown mockups setting "${key}"`);
  }
  const url = raw.visualRendererUrl;
  if (url !== undefined && url !== '') {
    if (typeof url !== 'string') problems.push('visualRendererUrl must be a string');
    else {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') problems.push('visualRendererUrl must use http:// or https://');
      } catch {
        problems.push('visualRendererUrl must be a valid http(s) URL');
      }
    }
  }
  return problems;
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

/** Parses and bounds a `POST /render` request body. */
export function parseRenderRequest(raw: unknown): PreviewRenderRequest {
  if (!isPlainObject(raw)) throw badRequest('request body must be a JSON object');
  const html = typeof raw.html === 'string' ? raw.html.trim() : '';
  if (!html) throw badRequest('html must be a non-empty string');
  if (Buffer.byteLength(html, 'utf8') > MAX_PREVIEW_HTML_BYTES) {
    throw badRequest(`html exceeds ${MAX_PREVIEW_HTML_BYTES} byte limit`);
  }
  return {
    html,
    viewports: parseEnumList(raw.viewports, VALID_VIEWPORTS, ['desktop', 'mobile'], 'viewports'),
    colorSchemes: parseEnumList(raw.colorSchemes, VALID_SCHEMES, ['light', 'dark'], 'colorSchemes'),
  };
}

/** Renders HTML screenshots across viewports and themes through a remote Crawl4AI service. */
export async function renderPreviewScreenshots(
  req: PreviewRenderRequest,
  opts: { rendererUrl: string; token?: string; fetch?: typeof fetch; signal?: AbortSignal },
): Promise<PreviewCapture[]> {
  const jobs: Array<{ wrapped: string; viewport: PreviewViewport; colorScheme: PreviewColorScheme }> = [];
  for (const colorScheme of req.colorSchemes) {
    const wrapped = wrapSandboxHtml(req.html, colorScheme);
    for (const viewport of req.viewports) jobs.push({ wrapped, viewport, colorScheme });
  }
  return mapLimit(jobs, RENDER_CONCURRENCY, async ({ wrapped, viewport, colorScheme }) => ({
    viewport,
    colorScheme,
    mimeType: 'image/png' as const,
    data: await captureCrawl4aiScreenshot({
      baseUrl: opts.rendererUrl,
      html: wrapped,
      viewport,
      token: opts.token,
      doFetch: opts.fetch,
      waitSeconds: 0.15,
      signal: opts.signal,
    }),
  }));
}

const previewParams = obj({
  path: opt(str({ minLength: 1, description: 'Workspace-relative HTML file to render (e.g. "artifacts/mockup.html")' })),
  html: opt(str({ minLength: 1, description: 'Inline self-contained HTML document (use either path or html)' })),
  viewports: opt(arr(oneOf(['desktop', 'mobile'] as const), { minItems: 1, maxItems: 2, description: 'Viewports to capture (default: ["desktop", "mobile"])' })),
  colorSchemes: opt(arr(oneOf(['light', 'dark'] as const), { minItems: 1, maxItems: 2, description: 'Themes to capture (default: ["light", "dark"])' })),
}, { open: true });

const errResult = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

async function resolvePreviewHtml(args: { html?: string; path?: string }, api: ToolExecutionApi, ctx: Context): Promise<{ html?: string; error?: string }> {
  const inline = typeof args.html === 'string' ? args.html.trim() : '';
  if (inline) return { html: inline };
  const filePath = typeof args.path === 'string' ? args.path.trim() : '';
  if (!filePath) return { error: 'Provide either "path" (workspace HTML file) or inline "html".' };
  const read = await api.env?.readTextFile(filePath, ctx);
  if (!read?.ok) return { error: `Could not read "${filePath}": ${read?.error ?? 'workspace unavailable'}` };
  return read.value.trim() ? { html: read.value.trim() } : { error: `"${filePath}" is empty.` };
}

function formatCaptureOutput(captures: PreviewCapture[]): Array<TextContent | ImageContent> {
  const output: Array<TextContent | ImageContent> = [
    { type: 'text', text: `Rendered ${captures.length} preview screenshot(s). Inspect layout, hierarchy, dark-mode contrast, and 390px mobile overflow:` },
  ];
  for (const cap of captures) {
    const { width, height } = VISUAL_VIEWPORT_DIMS[cap.viewport];
    output.push({ type: 'text', text: `View: ${cap.viewport} (${width}x${height}), ${cap.colorScheme} theme` });
    output.push({ type: 'image', data: cap.data, mimeType: cap.mimeType });
  }
  return output;
}

/** Session tool that renders HTML via `/apps/mockups/render` and returns PNG images for visual self-verification. */
export function previewScreenshotTool(opts: { endpoint?: { url: string; token: string }; fetch?: typeof fetch } = {}) {
  return defineTool({
    name: 'preview_screenshot',
    description: 'Render a self-contained HTML file or inline HTML document at desktop (1280x900) and mobile (390x844) in light and dark themes and return the PNG screenshots so you can visually inspect layout, alignment, dark mode, and mobile overflow before delivering.',
    parameters: previewParams,
    replay: 'safe',
    async execute(args, api, ctx) {
      const resolved = await resolvePreviewHtml(args, api, ctx);
      if (!resolved.html) return errResult(resolved.error!);
      let ep: { url: string; token: string };
      try {
        ep = opts.endpoint ?? appEndpoint('mockups');
      } catch (err) {
        return errResult(`Visual preview unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
      const res = await (opts.fetch ?? fetch)(`${ep.url}/render`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ep.token}` },
        body: JSON.stringify({
          html: resolved.html,
          ...(args.viewports && { viewports: args.viewports }),
          ...(args.colorSchemes && { colorSchemes: args.colorSchemes }),
        }),
        signal: ctx.abortSignal,
      });
      if (!res.ok) return errResult(`Visual preview failed (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}`);
      const captures = ((await res.json()) as { captures?: PreviewCapture[] }).captures ?? [];
      return captures.length ? { output: formatCaptureOutput(captures) } : errResult('Visual preview returned no screenshots.');
    },
  });
}
