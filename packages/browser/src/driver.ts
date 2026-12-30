import {
  captureCrawl4aiScreenshot,
  extractCrawl4aiMarkdown,
  isPlainObject,
  mapLimit,
  wrapSandboxHtml,
  type VisualColorScheme,
  type VisualViewport,
} from '@quack/sdk';
import { compileBrowserActions, compileCrawlHooks, totalWaitMs, type BrowserAction } from './interact.ts';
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

export type BrowserInteractLink = {
  href: string;
  text: string;
};

export type BrowserInteractRequest = {
  url: string;
  steps: BrowserAction[];
  maxChars: number;
};

export type BrowserInteractResult = {
  url: string;
  markdown: string;
  chars: number;
  truncated: boolean;
  stepsExecuted: number;
  links: BrowserInteractLink[];
  finalUrl?: string;
};

/** Pluggable browser execution backend (Crawl4AI today; extensible to stateful Playwright/CDP drivers). */
export type BrowserDriver = {
  readonly name: BrowserDriverKind;
  screenshot(req: BrowserScreenshotRequest, signal?: AbortSignal): Promise<BrowserCapture[]>;
  extractMarkdown(req: BrowserExtractRequest, signal?: AbortSignal): Promise<BrowserExtractResult>;
  interact?(req: BrowserInteractRequest, signal?: AbortSignal): Promise<BrowserInteractResult>;
  probe?(signal?: AbortSignal): Promise<BrowserProbeResult>;
};

const RENDER_CONCURRENCY = 2;
const PROBE_TIMEOUT_MS = 4_000;
const MAX_INTERACT_LINKS = 25;
const MAX_LINK_TEXT_CHARS = 120;
const INTERACT_TIMEOUT_HEADROOM_MS = 15_000;
const MAX_INTERACT_TIMEOUT_MS = 60_000;

type Crawl4aiRawRecord = {
  success?: boolean;
  url?: string;
  redirected_url?: string;
  markdown?: unknown;
  links?: { internal?: unknown[]; external?: unknown[] };
  js_execution_result?: unknown;
  error_message?: string;
};

function crawl4aiFetch(
  doFetch: typeof fetch,
  url: string,
  opts: { method: 'GET' | 'POST'; token?: string; body?: Record<string, unknown>; timeoutMs: number; signal?: AbortSignal },
): Promise<Response> {
  const headers: Record<string, string> = opts.method === 'POST' ? { 'content-type': 'application/json' } : { accept: 'application/json' };
  const tok = opts.token?.trim();
  if (tok) headers.authorization = `Bearer ${tok}`;
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  return doFetch(url, {
    method: opts.method,
    headers,
    ...(opts.body && { body: JSON.stringify(opts.body) }),
    signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
  });
}

function readInteractMarkdown(md: unknown): string | undefined {
  if (typeof md === 'string') return md;
  if (!isPlainObject(md)) return undefined;
  const fit = typeof md.fit_markdown === 'string' ? md.fit_markdown : '';
  return fit.trim() ? fit : typeof md.raw_markdown === 'string' ? md.raw_markdown : undefined;
}

function readInteractFinalUrl(rec: Crawl4aiRawRecord | undefined): string | undefined {
  const candidate = typeof rec?.redirected_url === 'string' && rec.redirected_url.trim() ? rec.redirected_url : rec?.url;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
}

function normalizeInteractLink(item: unknown, baseUrl: string): BrowserInteractLink | undefined {
  if (!isPlainObject(item) || typeof item.href !== 'string') return undefined;
  let href: string;
  try {
    const parsed = new URL(item.href.trim(), baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    href = parsed.toString();
  } catch {
    return undefined;
  }
  const rawLabel = typeof item.text === 'string' && item.text.trim() ? item.text : typeof item.title === 'string' ? item.title : '';
  return { href, text: rawLabel.replace(/\s+/g, ' ').trim().slice(0, MAX_LINK_TEXT_CHARS) };
}

function extractInteractLinks(rawLinks: Crawl4aiRawRecord['links'], baseUrl: string): BrowserInteractLink[] {
  const internal = Array.isArray(rawLinks?.internal) ? rawLinks.internal : [];
  const external = Array.isArray(rawLinks?.external) ? rawLinks.external : [];
  const seen = new Set<string>();
  const out: BrowserInteractLink[] = [];
  for (const item of [...internal, ...external]) {
    if (out.length >= MAX_INTERACT_LINKS) break;
    const link = normalizeInteractLink(item, baseUrl);
    if (!link || seen.has(link.href)) continue;
    seen.add(link.href);
    out.push(link);
  }
  return out;
}

function jsExecutionError(raw: unknown): string | undefined {
  if (!isPlainObject(raw)) return undefined;
  const results = Array.isArray(raw.results) ? raw.results : [];
  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    if (isPlainObject(item) && item.success === false) {
      const detail = typeof item.error === 'string' && item.error.trim() ? item.error.trim() : 'unknown error';
      return `step ${i + 1} failed: ${detail}`;
    }
  }
  if (raw.success === false) {
    return typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim() : 'script execution failed';
  }
  return undefined;
}

function toInteractResult(rec: Crawl4aiRawRecord | undefined, req: BrowserInteractRequest): BrowserInteractResult {
  const jsErr = jsExecutionError(rec?.js_execution_result);
  if (jsErr) throw new Error(`remote browser interact failed: ${jsErr}`);
  const markdown = rec?.success !== false ? readInteractMarkdown(rec?.markdown) : undefined;
  if (markdown === undefined) throw new Error(`remote browser interact failed: ${rec?.error_message ?? 'missing markdown in response'}`);
  const finalUrl = readInteractFinalUrl(rec);
  const resolvedUrl = finalUrl ?? req.url;
  const truncated = markdown.length > req.maxChars;
  return {
    url: resolvedUrl,
    markdown: truncated ? markdown.slice(0, req.maxChars) : markdown,
    chars: markdown.length,
    truncated,
    stepsExecuted: req.steps.length,
    links: extractInteractLinks(rec?.links, resolvedUrl),
    ...(finalUrl && { finalUrl }),
  };
}

async function runCrawl4aiInteract(
  baseUrl: string,
  token: string | undefined,
  doFetch: typeof fetch,
  baseTimeoutMs: number,
  req: BrowserInteractRequest,
  signal?: AbortSignal,
): Promise<BrowserInteractResult> {
  const hooks = compileCrawlHooks(req.steps);
  const timeoutMs = Math.min(MAX_INTERACT_TIMEOUT_MS, Math.max(baseTimeoutMs, totalWaitMs(req.steps) + INTERACT_TIMEOUT_HEADROOM_MS));
  let hooksDisabled = false;
  if (hooks) {
    const res = await crawl4aiFetch(doFetch, `${baseUrl}/crawl`, {
      method: 'POST',
      token,
      timeoutMs,
      signal,
      body: {
        urls: [req.url],
        crawler_config: { type: 'CrawlerRunConfig', params: { cache_mode: 'bypass' } },
        hooks: { hooks },
      },
    });
    if (res.status === 403) {
      hooksDisabled = true;
    } else {
      if (!res.ok) throw new Error(`remote browser interact HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
      const data = (await res.json()) as { results?: Crawl4aiRawRecord[] };
      return toInteractResult(data.results?.[0], req);
    }
  }
  const res = await crawl4aiFetch(doFetch, `${baseUrl}/execute_js`, {
    method: 'POST',
    token,
    timeoutMs,
    signal,
    body: { url: req.url, scripts: compileBrowserActions(req.steps) },
  });
  if (res.status === 403) {
    const hint = hooksDisabled
      ? 'set CRAWL4AI_EXECUTE_JS_ENABLED=true (or CRAWL4AI_HOOKS_ENABLED=true for scroll/wait hooks)'
      : 'set CRAWL4AI_EXECUTE_JS_ENABLED=true';
    throw new Error(`Crawl4AI /execute_js is disabled (HTTP 403); ${hint} on Crawl4AI to enable interactive actions`);
  }
  if (!res.ok) throw new Error(`remote browser interact HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return toInteractResult((await res.json()) as Crawl4aiRawRecord, req);
}

async function probeCrawl4aiHealth(
  baseUrl: string,
  token: string | undefined,
  doFetch: typeof fetch,
  now: () => number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BrowserProbeResult> {
  const t0 = now();
  try {
    const res = await crawl4aiFetch(doFetch, `${baseUrl}/health`, { method: 'GET', token, timeoutMs, signal });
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
    interact(req, signal) {
      return runCrawl4aiInteract(baseUrl, opts.token, doFetch, timeoutMs, req, signal);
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
