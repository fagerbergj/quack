import type { Context } from '@earendil-works/chord/context';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { defineExtension, defineTool, type Extension, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { arr, int, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appEndpoint, deferTools, MAX_STORED_SOURCE_CHARS, recordFetchedSource, VISUAL_VIEWPORT_DIMS } from '@quack/sdk';
import type { BrowserCapture, BrowserExtractResult, BrowserInteractLink, BrowserInteractResult } from './driver.ts';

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

const interactStepParams = obj({
  type: oneOf(['click', 'fill', 'select', 'press', 'scroll', 'wait', 'extract'] as const, {
    description: 'Action type to execute in order',
  }),
  selector: opt(str({ minLength: 1, description: 'CSS selector target (required for click, fill, select, extract; optional for press, scroll, wait)' })),
  value: opt(str({ description: 'Text or option value (required for fill and select)' })),
  key: opt(str({ minLength: 1, description: 'Keyboard key name such as "Enter" or "Tab" (required for press)' })),
  direction: opt(oneOf(['down', 'up', 'bottom', 'top'] as const, { description: 'Scroll direction for scroll steps (default: "down")' })),
  pixels: opt(int({ minimum: 1, maximum: 50_000, description: 'Scroll distance in pixels for scroll up/down (default: 800)' })),
  ms: opt(int({ minimum: 0, maximum: 15_000, description: 'Wait duration in ms (max 15000; selector wait max 10000)' })),
}, { open: true });

const interactParams = obj({
  url: str({ minLength: 1, description: 'Public http(s) URL to open before running interactive steps' }),
  steps: arr(interactStepParams, { minItems: 1, maxItems: 15, description: 'Ordered list of 1-15 typed browser actions' }),
  maxChars: opt(int({ minimum: 1, maximum: 100_000, description: 'Maximum Markdown characters to return (default: 30000)' })),
}, { open: true });

const MAX_LINKS_FOOTER_CHARS = 2_000;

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

async function postBrowserJson<T>(
  opts: BrowserToolOptions,
  path: string,
  body: Record<string, unknown>,
  label: string,
  signal: AbortSignal | undefined,
): Promise<{ data?: T; error?: string }> {
  const { ep, error } = resolveEndpoint(opts);
  if (!ep) return { error };
  const res = await (opts.fetch ?? fetch)(`${ep.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ep.token}` },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) return { error: `${label} failed (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}` };
  return { data: (await res.json()) as T };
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
      const { data, error } = await postBrowserJson<{ captures?: BrowserCapture[] }>(
        opts,
        '/screenshot',
        {
          ...target.body,
          ...(args.viewports && { viewports: args.viewports }),
          ...(args.colorSchemes && { colorSchemes: args.colorSchemes }),
          ...(args.waitSeconds !== undefined && { waitSeconds: args.waitSeconds }),
          ...(args.waitFor && { waitFor: args.waitFor }),
        },
        'Browser screenshot',
        ctx.abortSignal,
      );
      if (error) return errResult(error);
      const captures = data?.captures ?? [];
      return captures.length ? { output: formatCaptures(captures) } : errResult('Browser screenshot returned no images.');
    },
  });
}

function recordBrowserPage(
  api: ToolExecutionApi,
  ctx: Context,
  askedUrl: string,
  data: Pick<BrowserExtractResult, 'url' | 'markdown' | 'chars'>,
  maxChars: number | undefined,
) {
  const finalUrl = data.url || askedUrl;
  return recordFetchedSource(api, ctx, {
    url: finalUrl,
    ...(finalUrl !== askedUrl && { asked: askedUrl }),
    text: data.markdown,
    chars: data.chars,
    maxChars,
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
      const { data, error } = await postBrowserJson<BrowserExtractResult>(
        opts,
        '/extract',
        { url: args.url, maxChars: MAX_STORED_SOURCE_CHARS },
        'Browser fetch',
        ctx.abortSignal,
      );
      if (error || !data) return errResult(error ?? 'Browser fetch returned no data.');
      const recorded = await recordBrowserPage(api, ctx, args.url, data, args.maxChars);
      return { output: [{ type: 'text', text: recorded.formatted }] };
    },
  });
}

function formatLinksFooter(links: readonly BrowserInteractLink[] | undefined): string {
  if (!links?.length) return '';
  const lines: string[] = [];
  let used = 0;
  for (const link of links.slice(0, 25)) {
    const line = link.text ? `- ${link.text}: ${link.href}` : `- ${link.href}`;
    if (used + line.length + 1 > MAX_LINKS_FOOTER_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length ? `\n\nLinks:\n${lines.join('\n')}` : '';
}

/** Session tool that runs typed multi-step browser actions via `/apps/browser/interact` and stores extracted Markdown as a `[sN]` source. */
export function browserInteractTool(opts: BrowserToolOptions = {}) {
  return defineTool({
    name: 'browser_interact',
    description: 'Run 1-15 typed browser actions (click, fill, select, press, scroll, wait, extract) on a public web page and return extracted Markdown prefixed with a [sN] source id for read_source and report citations. Use for paginated docs, tabs/accordions, or interactive filters where static browser_fetch is not enough.',
    parameters: interactParams,
    replay: 'safe',
    async execute(args, api, ctx) {
      const { data, error } = await postBrowserJson<BrowserInteractResult>(
        opts,
        '/interact',
        { url: args.url, steps: args.steps, maxChars: MAX_STORED_SOURCE_CHARS },
        'Browser interact',
        ctx.abortSignal,
      );
      if (error || !data) return errResult(error ?? 'Browser interact returned no data.');
      const recorded = await recordBrowserPage(api, ctx, args.url, data, args.maxChars);
      return { output: [{ type: 'text', text: `${recorded.formatted}${formatLinksFooter(data.links)}` }] };
    },
  });
}

/** Session-side browser extension registering `browser_screenshot`, `browser_fetch`, and `browser_interact` (deferred when configured). */
export function browserSessionExtensions(opts: BrowserToolOptions & { deferred?: boolean } = {}): Extension[] {
  const tools = [
    browserScreenshotTool(opts) as unknown as ToolRegistration,
    browserFetchTool(opts) as unknown as ToolRegistration,
    browserInteractTool(opts) as unknown as ToolRegistration,
  ];
  return [defineExtension({ name: 'browser', tools: deferTools(tools, opts.deferred) })];
}
