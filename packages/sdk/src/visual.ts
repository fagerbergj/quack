export type VisualViewport = 'desktop' | 'mobile';
export type VisualColorScheme = 'light' | 'dark';

export const VISUAL_VIEWPORT_DIMS: Record<VisualViewport, { width: number; height: number }> = {
  desktop: { width: 1280, height: 900 },
  mobile: { width: 390, height: 844 },
};

const SANDBOX_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;" />`;

function emulateColorSchemeCss(html: string, themeAttr: VisualColorScheme): string {
  const otherTheme: VisualColorScheme = themeAttr === 'dark' ? 'light' : 'dark';
  const matchRe = new RegExp(`\\(\\s*prefers-color-scheme\\s*:\\s*${themeAttr}\\s*\\)`, 'gi');
  const otherRe = new RegExp(`\\(\\s*prefers-color-scheme\\s*:\\s*${otherTheme}\\s*\\)`, 'gi');
  return html.replace(/<style(\b[^>]*)>([\s\S]*?)<\/style>/gi, (_, attrs: string, css: string) =>
    `<style${attrs}>${css.replace(matchRe, '(min-width: 0px)').replace(otherRe, '(max-width: -1px)')}</style>`,
  );
}

/** Wraps HTML artifact content with a strict CSP meta tag and optional light/dark theme + media-query emulation. */
export function wrapSandboxHtml(rawHtml: string, theme?: string | null): string {
  const themeAttr: VisualColorScheme = theme === 'dark' ? 'dark' : 'light';
  if (rawHtml.includes('data-quack-sandbox="true"')) {
    return rawHtml.replace(/<html([^>]*)>/i, (_, attrs: string) => `<html${attrs.replace(/\sdata-theme="[^"]*"/i, '')} data-theme="${themeAttr}">`);
  }
  const explicit = theme === 'dark' || theme === 'light';
  const themeCss = `<style>:root{color-scheme:${themeAttr};}</style>`;
  const themeShim = explicit
    ? `<script>(function(){var orig=window.matchMedia;window.matchMedia=function(q){var m=/prefers-color-scheme\\s*:\\s*(dark|light)/i.exec(String(q));if(m){var ok=m[1].toLowerCase()==='${themeAttr}';return{matches:ok,media:q,onchange:null,addListener:function(){},removeListener:function(){},addEventListener:function(){},removeEventListener:function(){},dispatchEvent:function(){return false;}};}return orig?orig.call(window,q):{matches:false,media:q};};})();</script>`
    : '';
  const themed = explicit ? emulateColorSchemeCss(rawHtml, themeAttr) : rawHtml;
  if (/<head[\s>]/i.test(themed)) {
    return themed
      .replace(/<html([^>]*)>/i, (_, attrs: string) => `<html${attrs.replace(/\sdata-theme="[^"]*"/i, '')} data-theme="${themeAttr}" data-quack-sandbox="true">`)
      .replace(/<head([^>]*)>/i, `<head$1>\n${SANDBOX_CSP}\n${themeCss}${themeShim ? `\n${themeShim}` : ''}`);
  }
  return `<!doctype html><html lang="en" data-theme="${themeAttr}" data-quack-sandbox="true"><head><meta charset="utf-8">${SANDBOX_CSP}${themeCss}${themeShim}</head><body>${themed}</body></html>`;
}

export type Crawl4aiScreenshotOptions = {
  baseUrl: string;
  target: string;
  viewport: VisualViewport;
  token?: string;
  doFetch?: typeof fetch;
  timeoutMs?: number;
  waitSeconds?: number;
  waitFor?: string;
  signal?: AbortSignal;
};

function authHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token?.trim()) headers.authorization = `Bearer ${token.trim()}`;
  return headers;
}

function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export type Crawl4aiScreenshotResult = {
  base64: string;
  finalUrl?: string;
};

function readFinalUrl(first: { redirected_url?: string; url?: string } | undefined): string | undefined {
  if (typeof first?.redirected_url === 'string' && first.redirected_url.trim()) return first.redirected_url.trim();
  return typeof first?.url === 'string' && first.url.trim() ? first.url.trim() : undefined;
}

function readCrawlMarkdown(md: unknown): string | undefined {
  if (typeof md === 'string') return md;
  if (!md || typeof md !== 'object') return undefined;
  const obj = md as { fit_markdown?: unknown; raw_markdown?: unknown };
  if (typeof obj.fit_markdown === 'string' && obj.fit_markdown.trim()) return obj.fit_markdown;
  return typeof obj.raw_markdown === 'string' ? obj.raw_markdown : undefined;
}

/** Captures one PNG screenshot (`raw:` HTML or URL) via a remote Crawl4AI `POST /crawl` endpoint. */
export async function captureCrawl4aiScreenshot(opts: Crawl4aiScreenshotOptions): Promise<Crawl4aiScreenshotResult> {
  const { width, height } = VISUAL_VIEWPORT_DIMS[opts.viewport];
  const res = await (opts.doFetch ?? fetch)(`${opts.baseUrl.replace(/\/+$/, '')}/crawl`, {
    method: 'POST',
    headers: authHeaders(opts.token),
    signal: combinedSignal(opts.timeoutMs ?? 30_000, opts.signal),
    body: JSON.stringify({
      urls: [opts.target],
      browser_config: { type: 'BrowserConfig', params: { headless: true, text_mode: false, viewport_width: width, viewport_height: height } },
      crawler_config: {
        type: 'CrawlerRunConfig',
        params: {
          screenshot: true,
          screenshot_wait_for: opts.waitSeconds ?? 0.1,
          cache_mode: 'bypass',
          ...(opts.waitFor?.trim() && { wait_for: `css:${opts.waitFor.trim()}` }),
        },
      },
    }),
  });
  if (!res.ok) throw new Error(`remote visual renderer HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as {
    results?: Array<{ success?: boolean; screenshot?: string; error_message?: string; redirected_url?: string; url?: string }>;
  };
  const first = data.results?.[0];
  if (!first?.success || !first.screenshot) {
    throw new Error(`remote visual renderer failed: ${first?.error_message ?? 'missing screenshot in response'}`);
  }
  const finalUrl = readFinalUrl(first);
  return { base64: first.screenshot, ...(finalUrl && { finalUrl }) };
}

export type Crawl4aiMarkdownOptions = {
  baseUrl: string;
  url: string;
  token?: string;
  doFetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type Crawl4aiMarkdownResult = {
  markdown: string;
  finalUrl?: string;
};

/** Extracts JS-rendered Markdown and post-navigation `redirected_url` via a remote Crawl4AI `POST /crawl` endpoint. */
export async function extractCrawl4aiMarkdown(opts: Crawl4aiMarkdownOptions): Promise<Crawl4aiMarkdownResult> {
  const res = await (opts.doFetch ?? fetch)(`${opts.baseUrl.replace(/\/+$/, '')}/crawl`, {
    method: 'POST',
    headers: authHeaders(opts.token),
    signal: combinedSignal(opts.timeoutMs ?? 30_000, opts.signal),
    body: JSON.stringify({
      urls: [opts.url],
      crawler_config: { type: 'CrawlerRunConfig', params: { cache_mode: 'bypass' } },
    }),
  });
  if (!res.ok) throw new Error(`remote browser extract HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as {
    results?: Array<{ success?: boolean; markdown?: unknown; redirected_url?: string; url?: string; error_message?: string }>;
  };
  const first = data.results?.[0];
  const markdown = first?.success ? readCrawlMarkdown(first.markdown) : undefined;
  if (markdown === undefined) {
    throw new Error(`remote browser extract failed: ${first?.error_message ?? 'missing markdown in response'}`);
  }
  const finalUrl = readFinalUrl(first);
  return { markdown, ...(finalUrl && { finalUrl }) };
}
