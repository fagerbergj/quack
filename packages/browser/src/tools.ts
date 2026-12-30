import type { Context } from '@earendil-works/chord/context';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { defineExtension, defineTool, type Extension, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { arr, int, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appEndpoint, deferTools, MAX_STORED_SOURCE_CHARS, recordFetchedSource, VISUAL_VIEWPORT_DIMS } from '@quack/sdk';
import type { BrowserCapture, BrowserExtractResult } from './driver.ts';

export type BrowserToolOptions = {
  endpoint?: { url: string; token: string };
  fetch?: typeof fetch;
};

const screenshotParams = obj({
  path: opt(str({ minLength: 1, description: 'Workspace-relative HTML file to render (e.g. "artifacts/mockup.html")' })),
  html: opt(str({ minLength: 1, description: 'Inline self-contained HTML document' })),
  url: opt(str({ minLength: 1, description: 'Public http(s) URL to render and capture' })),
  viewports: opt(arr(oneOf(['desktop', 'mobile'] as const), { minItems: 1, maxItems: 2, description: 'Viewports to capture (default: ["desktop", "mobile"])' })),
  colorSchemes: opt(arr(oneOf(['light', 'dark'] as const), { minItems: 1, maxItems: 2, description: 'Themes for HTML renders (default: ["light", "dark"])' })),
  waitSeconds: opt(num({ minimum: 0, maximum: 10, description: 'Optional settle delay in seconds before capture' })),
  waitFor: opt(str({ minLength: 1, description: 'Optional CSS selector to wait for before capture' })),
}, { open: true });

const fetchParams = obj({
  url: str({ minLength: 1, description: 'Public http(s) URL to render in a headless browser and extract as Markdown' }),
  maxChars: opt(int({ minimum: 1, maximum: 100_000, description: 'Maximum Markdown characters to return (default: 30000)' })),
}, { open: true });

const errResult = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

function resolveEndpoint(opts: BrowserToolOptions): { ep?: { url: string; token: string }; error?: string } {
  try {
    return { ep: opts.endpoint ?? appEndpoint('browser') };
  } catch (err) {
    return { error: `Browser extension unavailable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function resolveScreenshotTarget(
  args: { path?: string; html?: string; url?: string },
  api: ToolExecutionApi,
  ctx: Context,
): Promise<{ body?: Record<string, unknown>; error?: string }> {
  const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
  const inline = typeof args.html === 'string' && args.html.trim() ? args.html.trim() : undefined;
  const filePath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
  if ([url, inline, filePath].filter(Boolean).length !== 1) {
    return { error: 'Provide exactly one of "path", "html", or "url".' };
  }
  if (url) return { body: { url } };
  if (inline) return { body: { html: inline } };
  const read = await api.env?.readTextFile(filePath!, ctx);
  if (!read?.ok) return { error: `Could not read "${filePath}": ${read?.error ?? 'workspace unavailable'}` };
  const html = read.value.trim();
  return html ? { body: { html } } : { error: `"${filePath}" is empty.` };
}

function formatCaptures(captures: BrowserCapture[]): Array<TextContent | ImageContent> {
  const out: Array<TextContent | ImageContent> = [
    { type: 'text', text: `Captured ${captures.length} browser screenshot(s). Inspect layout, hierarchy, dark-mode contrast, and 390px mobile overflow:` },
  ];
  for (const cap of captures) {
    const { width, height } = VISUAL_VIEWPORT_DIMS[cap.viewport];
    out.push({ type: 'text', text: `View: ${cap.viewport} (${width}x${height}), ${cap.colorScheme} theme` });
    out.push({ type: 'image', data: cap.data, mimeType: cap.mimeType });
  }
  return out;
}

/** Session tool that captures headless browser screenshots via `/apps/browser/screenshot` and returns PNG images. */
export function browserScreenshotTool(opts: BrowserToolOptions = {}) {
  return defineTool({
    name: 'browser_screenshot',
    description: 'Capture real headless Chromium PNG screenshots of a workspace HTML file, inline HTML (supporting desktop 1280x900 and mobile 390x844 in light and dark themes), or a public URL (light theme only) so you can visually inspect the rendered UI.',
    parameters: screenshotParams,
    replay: 'safe',
    async execute(args, api, ctx) {
      const target = await resolveScreenshotTarget(args, api, ctx);
      if (!target.body) return errResult(target.error!);
      const { ep, error } = resolveEndpoint(opts);
      if (!ep) return errResult(error!);
      const res = await (opts.fetch ?? fetch)(`${ep.url}/screenshot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ep.token}` },
        body: JSON.stringify({
          ...target.body,
          ...(args.viewports && { viewports: args.viewports }),
          ...(args.colorSchemes && { colorSchemes: args.colorSchemes }),
          ...(args.waitSeconds !== undefined && { waitSeconds: args.waitSeconds }),
          ...(args.waitFor && { waitFor: args.waitFor }),
        }),
        signal: ctx.abortSignal,
      });
      if (!res.ok) return errResult(`Browser screenshot failed (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}`);
      const captures = ((await res.json()) as { captures?: BrowserCapture[] }).captures ?? [];
      return captures.length ? { output: formatCaptures(captures) } : errResult('Browser screenshot returned no images.');
    },
  });
}

/** Session tool that JS-renders a public web page via `/apps/browser/extract` and returns clean Markdown with a `[sN]` source id. */
export function browserFetchTool(opts: BrowserToolOptions = {}) {
  return defineTool({
    name: 'browser_fetch',
    description: 'Fetch and JavaScript-render a public web page in a headless browser and return clean extracted Markdown prefixed with a [sN] source id for read_source and report citations. Use for JS-heavy SPAs or docs where plain web_fetch returns an empty shell.',
    parameters: fetchParams,
    replay: 'safe',
    async execute(args, api, ctx) {
      const doFetch = opts.fetch ?? fetch;
      const proxy = !opts.endpoint ? process.env.QUACK_EVAL_FETCH_PROXY : undefined;
      if (proxy) {
        const res = await doFetch(`${proxy}?url=${encodeURIComponent(args.url)}`, { signal: ctx.abortSignal });
        if (!res.ok) return errResult(`Browser fetch failed (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}`);
        const recorded = await recordFetchedSource(api, ctx, { url: args.url, text: await res.text(), maxChars: args.maxChars });
        return { output: [{ type: 'text', text: recorded.formatted }] };
      }
      const { ep, error } = resolveEndpoint(opts);
      if (!ep) return errResult(error!);
      const res = await doFetch(`${ep.url}/extract`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ep.token}` },
        body: JSON.stringify({ url: args.url, maxChars: MAX_STORED_SOURCE_CHARS }),
        signal: ctx.abortSignal,
      });
      if (!res.ok) return errResult(`Browser fetch failed (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}`);
      const data = (await res.json()) as BrowserExtractResult;
      const finalUrl = data.url || args.url;
      const recorded = await recordFetchedSource(api, ctx, {
        url: finalUrl,
        ...(finalUrl !== args.url && { asked: args.url }),
        text: data.markdown,
        chars: data.chars,
        maxChars: args.maxChars,
      });
      return { output: [{ type: 'text', text: recorded.formatted }] };
    },
  });
}

/** Session-side browser extension registering `browser_screenshot` and `browser_fetch` (deferred when configured). */
export function browserSessionExtensions(opts: BrowserToolOptions & { deferred?: boolean } = {}): Extension[] {
  const tools = [
    browserScreenshotTool(opts) as unknown as ToolRegistration,
    browserFetchTool(opts) as unknown as ToolRegistration,
  ];
  return [defineExtension({ name: 'browser', tools: deferTools(tools, opts.deferred) })];
}
