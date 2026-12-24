import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { wrapSandboxHtml } from './modality.ts';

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

const VIEWPORT_SIZE: Record<VisualViewport, string> = {
  desktop: '1280,900',
  mobile: '390,844',
};

const CHROMIUM_CANDIDATES = ['chromium', 'chromium-browser', 'google-chrome'];

async function captureWithChromium(
  bin: string,
  htmlPath: string,
  pngPath: string,
  viewport: VisualViewport,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await execFileAsync(bin, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      `--window-size=${VIEWPORT_SIZE[viewport]}`,
      `--screenshot=${pngPath}`,
      `file://${htmlPath}`,
    ], { timeout: 15_000, signal });
    return true;
  } catch {
    return false;
  }
}

/** Renders HTML artifacts to PNG screenshots using local headless Chromium when available. */
export async function renderHtmlScreenshots(req: VisualRenderRequest): Promise<VisualCapture[]> {
  const dir = await mkdtemp(join(tmpdir(), 'quack-eval-vis-'));
  try {
    const captures: VisualCapture[] = [];
    for (const colorScheme of req.colorSchemes) {
      const htmlPath = join(dir, `page-${colorScheme}.html`);
      await writeFile(htmlPath, wrapSandboxHtml(req.html, colorScheme), 'utf8');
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
