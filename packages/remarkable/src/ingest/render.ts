import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getDocumentProxy, renderPageAsImage } from 'unpdf';

// The tablet's own pixel width: handwriting stays legible and the image stays well under a vision model's token cap.
export const PAGE_WIDTH = 1404;

/** Every page of the PDF as a JPEG. */
export async function renderPages(pdf: Uint8Array): Promise<Uint8Array[]> {
  const doc = await getDocumentProxy(new Uint8Array(pdf));
  const pages: Uint8Array[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    pages.push((await renderPageAsImage(doc, n, { canvasImport: () => import('@napi-rs/canvas'), width: PAGE_WIDTH, format: 'jpeg', quality: 0.85 })) as Uint8Array);
  }
  return pages;
}

const run = promisify(execFile);
const SCRIPT = join(import.meta.dirname, 'rm_pages.py');

async function rasterize(svg: Uint8Array): Promise<Uint8Array> {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const image = await loadImage(Buffer.from(svg));
  const canvas = createCanvas(PAGE_WIDTH, Math.round((PAGE_WIDTH * image.height) / image.width));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.encode('jpeg', 85);
}

type Pages = { fileType: string; pages?: number; error?: { page: number; reason: string } };

// Bounds a stuck rmc render subprocess (generous for large notebooks) so a corrupt file fails instead of hanging the session.
const RENDER_TIMEOUT_MS = 300_000;

type RenderExec = (
  file: string,
  args: readonly string[],
  options: { maxBuffer: number; timeout: number; signal?: AbortSignal },
) => Promise<{ stdout: string }> & { child?: { stdin?: { on(event: string, listener: () => void): void; end(data: Uint8Array): void } | null } };

export type RenderNotebookOptions = { signal?: AbortSignal; timeoutMs?: number; exec?: RenderExec };

async function draw(rmdoc: Uint8Array, dir: string, opts?: RenderNotebookOptions): Promise<Pages> {
  if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
  const exec = opts?.exec ?? run;
  const pending = exec('python3', [SCRIPT, dir], { maxBuffer: 1 << 20, timeout: opts?.timeoutMs ?? RENDER_TIMEOUT_MS, signal: opts?.signal });
  pending.child?.stdin?.on('error', () => {});
  pending.child?.stdin?.end(rmdoc);
  try {
    return JSON.parse((await pending).stdout) as Pages;
  } catch (err) {
    if (opts?.signal?.aborted) throw err;
    const e = err as { stderr?: string; killed?: boolean; signal?: string; message?: string };
    const stderr = String(e.stderr ?? '').trim();
    throw new Error(e.killed && e.signal === 'SIGTERM' ? 'render timed out' : stderr.split('\n').at(-1) || (e.message ?? String(err)), { cause: err });
  }
}

/** Every page of a notebook in an rmfakecloud .rmdoc zip as a JPEG, drawn by rmc; undefined for a PDF or epub, which rmfakecloud's own export renders. */
export async function renderNotebook(rmdoc: Uint8Array, name: string, opts?: RenderNotebookOptions): Promise<Uint8Array[] | undefined> {
  if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
  const dir = await mkdtemp(join(tmpdir(), 'quack-rm-'));
  try {
    const out = await draw(rmdoc, dir, opts).catch((err: Error) => {
      if (opts?.signal?.aborted) throw err;
      throw new Error(`could not read ${name}: ${err.message}`);
    });
    if (out.error) throw new Error(`could not render page ${out.error.page} of ${name}: ${out.error.reason}`);
    if (out.pages === undefined) return undefined;
    const pages: Uint8Array[] = [];
    for (let n = 1; n <= out.pages; n++) {
      if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
      pages.push(
        await rasterize(await readFile(join(dir, `${n}.svg`))).catch((err: Error) => {
          throw new Error(`could not render page ${n} of ${name}: ${err.message}`);
        }),
      );
    }
    return pages;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
