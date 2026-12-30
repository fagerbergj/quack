import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { captureCrawl4aiScreenshot, mapLimit, VISUAL_VIEWPORT_DIMS, type VisualColorScheme, type VisualViewport } from '@quack/sdk';
import { sha256 } from './blobs.ts';
import { inferModality, renderA2uiBodyHtml, renderA2uiPreviewHtml, wrapSandboxHtml } from './modality.ts';

export type { VisualColorScheme, VisualViewport };

const execFileAsync = promisify(execFile);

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
  const { width, height } = VISUAL_VIEWPORT_DIMS[viewport];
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

function createCachedRenderer(
  renderCapture: (rawHtml: string, viewport: VisualViewport, colorScheme: VisualColorScheme) => Promise<string>,
  cacheDir?: string,
): VisualRenderer {
  const inFlight = new Map<string, Promise<VisualCapture>>();
  const renderOne = (rawHtml: string, cacheInput: string, viewport: VisualViewport, colorScheme: VisualColorScheme, signal?: AbortSignal): Promise<VisualCapture> => {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
    const cacheKey = sha256(`visual-png-v1\0${colorScheme}\0${viewport}\0${cacheInput}`);
    const hit = readCachedPng(cacheDir, cacheKey);
    if (hit) return Promise.resolve({ viewport, colorScheme, mimeType: 'image/png', base64: hit });
    let shared = inFlight.get(cacheKey);
    if (!shared) {
      shared = renderCapture(rawHtml, viewport, colorScheme)
        .then((base64) => {
          writeCachedPng(cacheDir, cacheKey, base64);
          return { viewport, colorScheme, mimeType: 'image/png', base64 };
        })
        .finally(() => { inFlight.delete(cacheKey); });
      inFlight.set(cacheKey, shared);
    }
    return raceAbort(shared, signal);
  };
  return async (req: VisualRenderRequest): Promise<VisualCapture[]> => {
    const jobs: Array<{ rawHtml: string; cacheInput: string; viewport: VisualViewport; colorScheme: VisualColorScheme }> = [];
    for (const colorScheme of req.colorSchemes) {
      const cacheInput = prepareSandboxHtml(req.html, colorScheme);
      for (const viewport of req.viewports) jobs.push({ rawHtml: req.html, cacheInput, viewport, colorScheme });
    }
    return mapLimit(jobs, REMOTE_RENDER_CONCURRENCY, (j) => renderOne(j.rawHtml, j.cacheInput, j.viewport, j.colorScheme, req.signal));
  };
}

/** Creates a visual screenshot renderer backed by the sibling `browser` extension via `peerFetch('browser')`. */
export function createPeerVisualRenderer(opts: { peerFetch: typeof fetch; cacheDir?: string }): VisualRenderer {
  return createCachedRenderer(async (rawHtml, viewport, colorScheme) => {
    const html = inferModality(undefined, undefined, rawHtml).kind === 'a2ui'
      ? renderA2uiBodyHtml(rawHtml, colorScheme)
      : rawHtml;
    const res = await opts.peerFetch('http://browser.local/screenshot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ html, viewports: [viewport], colorSchemes: [colorScheme] }),
    });
    if (!res.ok) throw new Error(`browser extension HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as { captures?: Array<{ data?: string }> };
    const b64 = data.captures?.[0]?.data;
    if (!b64) throw new Error('browser extension returned no screenshot');
    return b64;
  }, opts.cacheDir);
}

/** Creates a visual screenshot renderer backed by a remote Crawl4AI service when configured, else local Chromium. */
export function createVisualRenderer(opts: RemoteVisualRendererOptions = {}): VisualRenderer {
  const baseUrl = opts.remoteUrl?.trim().replace(/\/+$/, '');
  if (!baseUrl) return renderHtmlScreenshots;
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? REMOTE_TIMEOUT_MS;
  return createCachedRenderer(
    async (rawHtml, viewport, colorScheme) => (await captureCrawl4aiScreenshot({
      baseUrl,
      target: `raw:${prepareSandboxHtml(rawHtml, colorScheme)}`,
      viewport,
      token: opts.token,
      doFetch,
      timeoutMs,
    })).base64,
    opts.cacheDir,
  );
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
