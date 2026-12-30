import {
  captureCrawl4aiScreenshot,
  extractCrawl4aiMarkdown,
  mapLimit,
  wrapSandboxHtml,
  type VisualColorScheme,
  type VisualViewport,
} from '@quack/sdk';
import type { BrowserDriverKind, BrowserSettings } from './policy.ts';

export type BrowserCapture = {
  viewport: VisualViewport;
  colorScheme: VisualColorScheme;
  mimeType: 'image/png';
  data: string;
};

export type BrowserScreenshotRequest = {
  html?: string;
  url?: string;
  viewports: VisualViewport[];
  colorSchemes: VisualColorScheme[];
  waitSeconds?: number;
  waitFor?: string;
};

export type BrowserExtractRequest = {
  url: string;
  maxChars: number;
};

export type BrowserExtractResult = {
  url: string;
  markdown: string;
  chars: number;
  truncated: boolean;
};

/** Pluggable browser execution backend (Crawl4AI today; extensible to stateful Playwright/CDP drivers). */
export type BrowserDriver = {
  readonly name: BrowserDriverKind;
  screenshot(req: BrowserScreenshotRequest, signal?: AbortSignal): Promise<BrowserCapture[]>;
  extractMarkdown(req: BrowserExtractRequest, signal?: AbortSignal): Promise<BrowserExtractResult>;
};

const RENDER_CONCURRENCY = 2;

/** Creates a stateless Crawl4AI-backed `BrowserDriver` for visual screenshots and JS-rendered Markdown extraction. */
export function createCrawl4aiDriver(opts: {
  url: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): BrowserDriver {
  const baseUrl = opts.url.trim().replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  return {
    name: 'crawl4ai',
    async screenshot(req, signal) {
      const jobs: Array<{ target: string; viewport: VisualViewport; colorScheme: VisualColorScheme }> = [];
      if (req.html !== undefined) {
        for (const colorScheme of req.colorSchemes) {
          const target = `raw:${wrapSandboxHtml(req.html, colorScheme)}`;
          for (const viewport of req.viewports) jobs.push({ target, viewport, colorScheme });
        }
      } else {
        const scheme: VisualColorScheme = req.colorSchemes[0] ?? 'light';
        for (const viewport of req.viewports) jobs.push({ target: req.url!, viewport, colorScheme: scheme });
      }
      const waitSeconds = req.waitSeconds ?? (req.html !== undefined ? 0.15 : 0.5);
      return mapLimit(jobs, RENDER_CONCURRENCY, async ({ target, viewport, colorScheme }) => ({
        viewport,
        colorScheme,
        mimeType: 'image/png' as const,
        data: await captureCrawl4aiScreenshot({
          baseUrl,
          target,
          viewport,
          token: opts.token,
          doFetch,
          timeoutMs,
          waitSeconds,
          waitFor: req.waitFor,
          signal,
        }),
      }));
    },
    async extractMarkdown(req, signal) {
      const full = await extractCrawl4aiMarkdown({
        baseUrl,
        url: req.url,
        token: opts.token,
        doFetch,
        timeoutMs,
        signal,
      });
      const truncated = full.length > req.maxChars;
      return {
        url: req.url,
        markdown: truncated ? full.slice(0, req.maxChars) : full,
        chars: full.length,
        truncated,
      };
    },
  };
}

/** Builds the configured `BrowserDriver`, or returns undefined when no backend URL is set. */
export function resolveBrowserDriver(
  settings: BrowserSettings | undefined,
  env: Record<string, string | undefined>,
  fetchImpl?: typeof fetch,
): BrowserDriver | undefined {
  const url = (settings?.url ?? env.CRAWL4AI_URL ?? '').trim();
  if (!url) return undefined;
  return createCrawl4aiDriver({ url, token: env.CRAWL4AI_API_TOKEN, fetch: fetchImpl });
}
