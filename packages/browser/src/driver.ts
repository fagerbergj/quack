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
  finalUrl?: string;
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
  finalUrl?: string;
};

export type BrowserProbeResult = {
  reachable: boolean;
  latencyMs?: number;
  version?: string;
  error?: string;
};

/** Pluggable browser execution backend (Crawl4AI today; extensible to stateful Playwright/CDP drivers). */
export type BrowserDriver = {
  readonly name: BrowserDriverKind;
  screenshot(req: BrowserScreenshotRequest, signal?: AbortSignal): Promise<BrowserCapture[]>;
  extractMarkdown(req: BrowserExtractRequest, signal?: AbortSignal): Promise<BrowserExtractResult>;
  probe?(signal?: AbortSignal): Promise<BrowserProbeResult>;
};

const RENDER_CONCURRENCY = 2;
const PROBE_TIMEOUT_MS = 4_000;

async function probeCrawl4aiHealth(
  baseUrl: string,
  token: string | undefined,
  doFetch: typeof fetch,
  now: () => number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BrowserProbeResult> {
  const t0 = now();
  const headers: Record<string, string> = { accept: 'application/json' };
  if (token?.trim()) headers.authorization = `Bearer ${token.trim()}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const res = await doFetch(`${baseUrl}/health`, { method: 'GET', headers, signal: combined });
    const latencyMs = Math.max(0, Math.round(now() - t0));
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).trim().slice(0, 140);
      return { reachable: false, latencyMs, error: text ? `HTTP ${res.status}: ${text}` : `HTTP ${res.status}` };
    }
    const data = (await res.json().catch(() => undefined)) as { version?: unknown } | undefined;
    const version = typeof data?.version === 'string' && data.version.trim() ? data.version.trim() : undefined;
    return { reachable: true, latencyMs, ...(version && { version }) };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(now() - t0));
    return { reachable: false, latencyMs, error: (err instanceof Error ? err.message : String(err)).slice(0, 140) };
  }
}

/** Creates a stateless Crawl4AI-backed `BrowserDriver` for visual screenshots and JS-rendered Markdown extraction. */
export function createCrawl4aiDriver(opts: {
  url: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  probeTimeoutMs?: number;
  now?: () => number;
}): BrowserDriver {
  const baseUrl = opts.url.trim().replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const probeTimeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const now = opts.now ?? Date.now;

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
        for (const viewport of req.viewports) jobs.push({ target: req.url!, viewport, colorScheme: 'light' });
      }
      const waitSeconds = req.waitSeconds ?? (req.html !== undefined ? 0.15 : 0.5);
      return mapLimit(jobs, RENDER_CONCURRENCY, async ({ target, viewport, colorScheme }) => {
        const res = await captureCrawl4aiScreenshot({
          baseUrl,
          target,
          viewport,
          token: opts.token,
          doFetch,
          timeoutMs,
          waitSeconds,
          waitFor: req.waitFor,
          signal,
        });
        return { viewport, colorScheme, mimeType: 'image/png' as const, data: res.base64, ...(res.finalUrl && { finalUrl: res.finalUrl }) };
      });
    },
    async extractMarkdown(req, signal) {
      const res = await extractCrawl4aiMarkdown({
        baseUrl,
        url: req.url,
        token: opts.token,
        doFetch,
        timeoutMs,
        signal,
      });
      const truncated = res.markdown.length > req.maxChars;
      return {
        url: res.finalUrl ?? req.url,
        markdown: truncated ? res.markdown.slice(0, req.maxChars) : res.markdown,
        chars: res.markdown.length,
        truncated,
        ...(res.finalUrl && { finalUrl: res.finalUrl }),
      };
    },
    probe(signal) {
      return probeCrawl4aiHealth(baseUrl, opts.token, doFetch, now, probeTimeoutMs, signal);
    },
  };
}

/** Builds the configured `BrowserDriver`, or returns undefined when no backend URL is set. */
export function resolveBrowserDriver(
  settings: BrowserSettings | undefined,
  env: Record<string, string | undefined>,
  fetchImpl?: typeof fetch,
  now?: () => number,
): BrowserDriver | undefined {
  const url = settings?.url?.trim() || env.CRAWL4AI_URL?.trim() || '';
  if (!url) return undefined;
  return createCrawl4aiDriver({ url, token: env.CRAWL4AI_API_TOKEN, fetch: fetchImpl, now });
}
