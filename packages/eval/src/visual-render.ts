import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inferModality, renderA2uiPreviewHtml, wrapSandboxHtml } from './modality.ts';

const execFileAsync = promisify(execFile);

export type VisualViewport = 'desktop' | 'mobile';
export type VisualColorScheme = 'light' | 'dark';

export type VisualCapture = {
  viewport: VisualViewport;
  colorScheme: VisualColorScheme;
  mimeType: string;
  base64: string;
};

export type VisualRenderRequest = {
  html: string;
  viewports: VisualViewport[];
  colorSchemes: VisualColorScheme[];
  signal?: AbortSignal;
};

export type VisualRenderer = (req: VisualRenderRequest) => Promise<VisualCapture[]>;

export type RemoteVisualRendererOptions = {
  remoteUrl?: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const VIEWPORT_DIMS: Record<VisualViewport, { width: number; height: number }> = {
  desktop: { width: 1280, height: 900 },
  mobile: { width: 390, height: 844 },
};

const CHROMIUM_CANDIDATES = ['chromium', 'chromium-browser', 'google-chrome'];
const REMOTE_TIMEOUT_MS = 30_000;

function prepareSandboxHtml(raw: string, colorScheme: VisualColorScheme): string {
  return inferModality(undefined, undefined, raw).kind === 'a2ui'
    ? renderA2uiPreviewHtml(raw, colorScheme)
    : wrapSandboxHtml(raw, colorScheme);
}

async function captureWithChromium(
  bin: string,
  htmlPath: string,
  pngPath: string,
  viewport: VisualViewport,
  signal?: AbortSignal,
): Promise<boolean> {
  const { width, height } = VIEWPORT_DIMS[viewport];
  try {
    await execFileAsync(bin, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      `--window-size=${width},${height}`,
      `--screenshot=${pngPath}`,
      `file://${htmlPath}`,
    ], { timeout: 15_000, signal });
    return true;
  } catch {
    return false;
  }
}

async function captureWithCrawl4ai(
  baseUrl: string,
  html: string,
  viewport: VisualViewport,
  colorScheme: VisualColorScheme,
  opts: { token?: string; doFetch: typeof fetch; timeoutMs: number; signal?: AbortSignal },
): Promise<VisualCapture> {
  const { width, height } = VIEWPORT_DIMS[viewport];
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token?.trim()) headers.authorization = `Bearer ${opts.token.trim()}`;
  const res = await opts.doFetch(`${baseUrl}/crawl`, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      urls: [`raw:${html}`],
      browser_config: { type: 'BrowserConfig', params: { headless: true, text_mode: false, viewport_width: width, viewport_height: height } },
      crawler_config: { type: 'CrawlerRunConfig', params: { screenshot: true, screenshot_wait_for: 0.1, cache_mode: 'bypass' } },
    }),
  });
  if (!res.ok) throw new Error(`remote visual renderer HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { results?: Array<{ success?: boolean; screenshot?: string; error_message?: string }> };
  const first = data.results?.[0];
  if (!first?.success || !first.screenshot) {
    throw new Error(`remote visual renderer failed: ${first?.error_message ?? 'missing screenshot in response'}`);
  }
  return { viewport, colorScheme, mimeType: 'image/png', base64: first.screenshot };
}

/** Creates a visual screenshot renderer backed by a remote Crawl4AI service when configured, else local Chromium. */
export function createVisualRenderer(opts: RemoteVisualRendererOptions = {}): VisualRenderer {
  const baseUrl = opts.remoteUrl?.trim().replace(/\/+$/, '');
  if (!baseUrl) return renderHtmlScreenshots;
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? REMOTE_TIMEOUT_MS;
  return async (req: VisualRenderRequest): Promise<VisualCapture[]> => {
    const captures: VisualCapture[] = [];
    for (const colorScheme of req.colorSchemes) {
      const html = prepareSandboxHtml(req.html, colorScheme);
      for (const viewport of req.viewports) {
        captures.push(await captureWithCrawl4ai(baseUrl, html, viewport, colorScheme, { token: opts.token, doFetch, timeoutMs, signal: req.signal }));
      }
    }
    return captures;
  };
}

/** Renders HTML or A2UI artifacts to PNG screenshots using local headless Chromium when available. */
export async function renderHtmlScreenshots(req: VisualRenderRequest): Promise<VisualCapture[]> {
  const dir = await mkdtemp(join(tmpdir(), 'quack-eval-vis-'));
  try {
    const captures: VisualCapture[] = [];
    for (const colorScheme of req.colorSchemes) {
      const htmlPath = join(dir, `page-${colorScheme}.html`);
      await writeFile(htmlPath, prepareSandboxHtml(req.html, colorScheme), 'utf8');
      for (const viewport of req.viewports) {
        const pngPath = join(dir, `shot-${colorScheme}-${viewport}.png`);
        let ok = false;
        for (const bin of CHROMIUM_CANDIDATES) {
          if (await captureWithChromium(bin, htmlPath, pngPath, viewport, req.signal)) {
            ok = true;
            break;
          }
        }
        if (!ok) throw new Error('headless chromium is not available to render visual screenshots');
        const buf = await readFile(pngPath);
        captures.push({ viewport, colorScheme, mimeType: 'image/png', base64: buf.toString('base64') });
      }
    }
    return captures;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
