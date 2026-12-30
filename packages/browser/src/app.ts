import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest,
  checkedSettings,
  HttpError,
  sendError,
  sendProblem,
  serviceHttp,
  tooLarge,
  type App,
  type AppContext,
  type VisualColorScheme,
  type VisualViewport,
} from '@quack/sdk';
import { resolveBrowserDriver, type BrowserDriver, type BrowserExtractRequest, type BrowserScreenshotRequest } from './driver.ts';
import { assertAllowedBrowserUrl, browserSettingsProblems, type BrowserLookup, type BrowserSettings } from './policy.ts';

export type BrowserAppDeps = {
  driver?: BrowserDriver;
  driverFetch?: typeof fetch;
  lookup?: BrowserLookup;
};

const { jsonObject, send } = serviceHttp({ maxBody: 512 * 1024 });
const VALID_VIEWPORTS = new Set<VisualViewport>(['desktop', 'mobile']);
const VALID_SCHEMES = new Set<VisualColorScheme>(['light', 'dark']);
const MAX_HTML_BYTES = 256 * 1024;
const DEFAULT_MAX_CHARS = 30_000;
const MAX_EXTRACT_CHARS = 100_000;

function parseEnumList<T extends string>(raw: unknown, allowed: ReadonlySet<T>, fallback: T[], field: string): T[] {
  if (raw === undefined) return fallback;
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest(`${field} must be a non-empty array`);
  const out: T[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !allowed.has(item as T)) throw badRequest(`invalid ${field} entry "${String(item)}"`);
    if (!out.includes(item as T)) out.push(item as T);
  }
  return out;
}

function parseWaitSeconds(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 10) throw badRequest('waitSeconds must be between 0 and 10');
  return n;
}

async function parseScreenshotBody(body: Record<string, unknown>, allowInternalUrls: boolean, lookup?: BrowserLookup): Promise<BrowserScreenshotRequest> {
  const html = typeof body.html === 'string' && body.html.trim() ? body.html.trim() : undefined;
  const rawUrl = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined;
  if ((html && rawUrl) || (!html && !rawUrl)) throw badRequest('supply exactly one of "html" or "url"');
  if (html && Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) throw badRequest(`html exceeds ${MAX_HTML_BYTES} byte limit`);
  const url = rawUrl ? await assertAllowedBrowserUrl(rawUrl, { allowInternalUrls, lookup }) : undefined;
  const waitFor = typeof body.waitFor === 'string' && body.waitFor.trim() ? body.waitFor.trim() : undefined;
  return {
    ...(html !== undefined ? { html } : { url }),
    viewports: parseEnumList(body.viewports, VALID_VIEWPORTS, ['desktop', 'mobile'], 'viewports'),
    colorSchemes: parseEnumList(body.colorSchemes, VALID_SCHEMES, ['light', 'dark'], 'colorSchemes'),
    waitSeconds: parseWaitSeconds(body.waitSeconds),
    waitFor,
  };
}

async function parseExtractBody(body: Record<string, unknown>, allowInternalUrls: boolean, lookup?: BrowserLookup): Promise<BrowserExtractRequest> {
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if (!rawUrl) throw badRequest('url is required');
  const url = await assertAllowedBrowserUrl(rawUrl, { allowInternalUrls, lookup });
  const rawMax = body.maxChars === undefined ? DEFAULT_MAX_CHARS : Number(body.maxChars);
  if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > MAX_EXTRACT_CHARS) {
    throw badRequest(`maxChars must be an integer between 1 and ${MAX_EXTRACT_CHARS}`);
  }
  return { url, maxChars: rawMax };
}

/** In-process distributor app mounted at `/apps/browser/*` serving screenshots, JS-rendered extraction, and status. */
export function browserApp(ctx: AppContext, deps: BrowserAppDeps = {}): App {
  const settings = checkedSettings<BrowserSettings>('browser', ctx.settings, browserSettingsProblems) ?? {};
  const allowInternalUrls = Boolean(settings.allowInternalUrls);
  const driver = deps.driver ?? resolveBrowserDriver(settings, ctx.env, deps.driverFetch);
  const driverName = driver?.name ?? settings.driver ?? 'crawl4ai';

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '', 'http://x').pathname;
    if (path === '/status') {
      if (req.method !== 'GET') return sendProblem(res, 405, `${req.method} is not allowed`);
      return send(res, 200, { configured: Boolean(driver), driver: driverName, allowInternalUrls });
    }
    if (req.method !== 'POST') return sendProblem(res, 405, `${req.method} is not allowed`);
    if (path !== '/screenshot' && path !== '/extract') return sendProblem(res, 404, 'unknown browser route');
    if (!driver) return sendProblem(res, 503, 'browser backend is not configured (set browser.url in Settings)');

    const body = await jsonObject(req);
    if (path === '/screenshot') {
      const parsed = await parseScreenshotBody(body, allowInternalUrls, deps.lookup);
      return send(res, 200, { captures: await driver.screenshot(parsed) });
    }
    const parsed = await parseExtractBody(body, allowInternalUrls, deps.lookup);
    return send(res, 200, await driver.extractMarkdown(parsed));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await route(req, res);
    } catch (err) {
      if (err instanceof HttpError || err instanceof SyntaxError || tooLarge(err)) return sendError(res, err);
      sendProblem(res, 502, `browser backend failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { handle };
}
