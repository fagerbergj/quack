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
  const explicit = theme === 'dark' || theme === 'light';
  const themeCss = `<style>:root{color-scheme:${themeAttr};}</style>`;
  const themeShim = explicit
    ? `<script>(function(){var orig=window.matchMedia;window.matchMedia=function(q){var m=/prefers-color-scheme\\s*:\\s*(dark|light)/i.exec(String(q));if(m){var ok=m[1].toLowerCase()==='${themeAttr}';return{matches:ok,media:q,onchange:null,addListener:function(){},removeListener:function(){},addEventListener:function(){},removeEventListener:function(){},dispatchEvent:function(){return false;}};}return orig?orig.call(window,q):{matches:false,media:q};};})();</script>`
    : '';
  const themed = explicit ? emulateColorSchemeCss(rawHtml, themeAttr) : rawHtml;
  if (/<head[\s>]/i.test(themed)) {
    return themed
      .replace(/<html([^>]*)>/i, (_, attrs: string) => `<html${attrs.replace(/\sdata-theme="[^"]*"/i, '')} data-theme="${themeAttr}">`)
      .replace(/<head([^>]*)>/i, `<head$1>\n${SANDBOX_CSP}\n${themeCss}${themeShim ? `\n${themeShim}` : ''}`);
  }
  return `<!doctype html><html lang="en" data-theme="${themeAttr}"><head><meta charset="utf-8">${SANDBOX_CSP}${themeCss}${themeShim}</head><body>${themed}</body></html>`;
}

export type Crawl4aiScreenshotOptions = {
  baseUrl: string;
  html: string;
  viewport: VisualViewport;
  token?: string;
  doFetch?: typeof fetch;
  timeoutMs?: number;
  waitSeconds?: number;
  signal?: AbortSignal;
};

/** Renders one `raw:` HTML document via a remote Crawl4AI `POST /crawl` endpoint and returns the PNG base64 string. */
export async function captureCrawl4aiScreenshot(opts: Crawl4aiScreenshotOptions): Promise<string> {
  const { width, height } = VISUAL_VIEWPORT_DIMS[opts.viewport];
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token?.trim()) headers.authorization = `Bearer ${opts.token.trim()}`;
  const res = await (opts.doFetch ?? fetch)(`${opts.baseUrl.replace(/\/+$/, '')}/crawl`, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      urls: [`raw:${opts.html}`],
      browser_config: { type: 'BrowserConfig', params: { headless: true, text_mode: false, viewport_width: width, viewport_height: height } },
      crawler_config: { type: 'CrawlerRunConfig', params: { screenshot: true, screenshot_wait_for: opts.waitSeconds ?? 0.1, cache_mode: 'bypass' } },
    }),
  });
  if (!res.ok) throw new Error(`remote visual renderer HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { results?: Array<{ success?: boolean; screenshot?: string; error_message?: string }> };
  const first = data.results?.[0];
  if (!first?.success || !first.screenshot) {
    throw new Error(`remote visual renderer failed: ${first?.error_message ?? 'missing screenshot in response'}`);
  }
  return first.screenshot;
}
