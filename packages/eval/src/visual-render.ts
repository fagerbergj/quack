import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { mapLimit } from '@quack/sdk';
import { sha256 } from './blobs.ts';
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
  cacheDir?: string;
};

const VIEWPORT_DIMS: Record<VisualViewport, { width: number; height: number }> = {
  desktop: { width: 1280, height: 900 },
  mobile: { width: 390, height: 844 },
};

const CHROMIUM_CANDIDATES = ['chromium', 'chromium-browser', 'google-chrome'];
const REMOTE_TIMEOUT_MS = 30_000;
const REMOTE_RENDER_CONCURRENCY = 2;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isValidPng(buf: Buffer): boolean {
  return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

function readCachedPng(cacheDir: string | undefined, key: string): string | undefined {
  if (!cacheDir) return undefined;
  const file = join(cacheDir, `${key}.png`);
  if (!existsSync(file)) return undefined;
  try {
    const buf = readFileSync(file);
    return isValidPng(buf) ? buf.toString('base64') : undefined;
  } catch {
    return undefined;
  }
}

function writeCachedPng(cacheDir: string | undefined, key: string, base64: string): void {
  if (!cacheDir) return;
  const buf = Buffer.from(base64, 'base64');
  if (!isValidPng(buf)) return;
  try {
    mkdirSync(cacheDir, { recursive: true });
    const tmp = join(cacheDir, `${key}.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(tmp, buf);
    renameSync(tmp, join(cacheDir, `${key}.png`));
  } catch {
    // Best-effort cache write; render result is still returned.
  }
}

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

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

/** Creates a visual screenshot renderer backed by a remote Crawl4AI service when configured, else local Chromium. */
export function createVisualRenderer(opts: RemoteVisualRendererOptions = {}): VisualRenderer {
  const baseUrl = opts.remoteUrl?.trim().replace(/\/+$/, '');
  if (!baseUrl) return renderHtmlScreenshots;
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? REMOTE_TIMEOUT_MS;
  const inFlight = new Map<string, Promise<VisualCapture>>();

  const renderOne = (html: string, viewport: VisualViewport, colorScheme: VisualColorScheme, signal?: AbortSignal): Promise<VisualCapture> => {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
    const cacheKey = sha256(`visual-png-v1\0${colorScheme}\0${viewport}\0${html}`);
    const hit = readCachedPng(opts.cacheDir, cacheKey);
    if (hit) return Promise.resolve({ viewport, colorScheme, mimeType: 'image/png', base64: hit });
    let shared = inFlight.get(cacheKey);
    if (!shared) {
      shared = captureWithCrawl4ai(baseUrl, html, viewport, colorScheme, { token: opts.token, doFetch, timeoutMs })
        .then((cap) => {
          writeCachedPng(opts.cacheDir, cacheKey, cap.base64);
          return cap;
        })
        .finally(() => { inFlight.delete(cacheKey); });
      inFlight.set(cacheKey, shared);
    }
    return raceAbort(shared, signal);
  };

  return async (req: VisualRenderRequest): Promise<VisualCapture[]> => {
    const jobs: Array<{ html: string; viewport: VisualViewport; colorScheme: VisualColorScheme }> = [];
    for (const colorScheme of req.colorSchemes) {
      const html = prepareSandboxHtml(req.html, colorScheme);
      for (const viewport of req.viewports) jobs.push({ html, viewport, colorScheme });
    }
    return mapLimit(jobs, REMOTE_RENDER_CONCURRENCY, (j) => renderOne(j.html, j.viewport, j.colorScheme, req.signal));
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
