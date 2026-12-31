import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest,
  checkedSettings,
  HttpError,
  MAX_STORED_SOURCE_CHARS,
  sendError,
  sendProblem,
  serviceHttp,
  tooLarge,
  type App,
  type AppContext,
  type VisualColorScheme,
  type VisualViewport,
} from '@quack/sdk';
import {
  resolveBrowserDriver,
  type BrowserDriver,
  type BrowserExtractRequest,
  type BrowserInteractRequest,
  type BrowserScreenshotRequest,
} from './driver.ts';
import { parseBrowserActions } from './interact.ts';
import {
  assertAllowedBrowserUrl,
  browserSettingsProblems,
  resolveAllowedBrowserUrl,
  type BrowserLookup,
  type BrowserSettings,
  type BrowserUrlCheckOptions,
} from './policy.ts';

export type BrowserAppDeps = {
  driver?: BrowserDriver;
  driverFetch?: typeof fetch;
  lookup?: BrowserLookup;
  probeFetch?: typeof fetch;
  now?: () => number;
};

const { jsonObject, send } = serviceHttp({ maxBody: 8 * 1024 * 1024 });
const VALID_VIEWPORTS = new Set<VisualViewport>(['desktop', 'mobile']);
const VALID_SCHEMES = new Set<VisualColorScheme>(['light', 'dark']);
const MAX_HTML_BYTES = 6 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 30_000;
const MAX_EXTRACT_CHARS = MAX_STORED_SOURCE_CHARS;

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

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function resolveColorSchemes(raw: unknown, isUrl: boolean): VisualColorScheme[] {
  const schemes = parseEnumList(raw, VALID_SCHEMES, isUrl ? ['light'] : ['light', 'dark'], 'colorSchemes');
  if (isUrl && (schemes.length > 1 || schemes[0] !== 'light')) {
    throw badRequest('live URL screenshots only support colorSchemes: ["light"]; pass html or path for light/dark emulation');
  }
  return schemes;
}

async function parseScreenshotBody(body: Record<string, unknown>, urlOpts: BrowserUrlCheckOptions): Promise<BrowserScreenshotRequest> {
  const html = nonEmptyStr(body.html);
  const rawUrl = nonEmptyStr(body.url);
  if (Boolean(html) === Boolean(rawUrl)) throw badRequest('supply exactly one of "html" or "url"');
  if (html && Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) throw badRequest(`html exceeds ${MAX_HTML_BYTES} byte limit`);
  const url = rawUrl ? await resolveAllowedBrowserUrl(rawUrl, urlOpts) : undefined;
  return {
    ...(html !== undefined ? { html } : { url }),
    viewports: parseEnumList(body.viewports, VALID_VIEWPORTS, ['desktop', 'mobile'], 'viewports'),
    colorSchemes: resolveColorSchemes(body.colorSchemes, Boolean(url)),
    waitSeconds: parseWaitSeconds(body.waitSeconds),
    waitFor: nonEmptyStr(body.waitFor),
  };
}

function parseMaxChars(raw: unknown): number {
  const value = raw === undefined ? DEFAULT_MAX_CHARS : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_EXTRACT_CHARS) {
    throw badRequest(`maxChars must be an integer between 1 and ${MAX_EXTRACT_CHARS}`);
  }
  return value;
}

async function parseTargetUrlField(body: Record<string, unknown>, urlOpts: BrowserUrlCheckOptions): Promise<string> {
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if (!rawUrl) throw badRequest('url is required');
  return resolveAllowedBrowserUrl(rawUrl, urlOpts);
}

async function parseExtractBody(body: Record<string, unknown>, urlOpts: BrowserUrlCheckOptions): Promise<BrowserExtractRequest> {
  return { url: await parseTargetUrlField(body, urlOpts), maxChars: parseMaxChars(body.maxChars) };
}

async function parseInteractBody(body: Record<string, unknown>, urlOpts: BrowserUrlCheckOptions): Promise<BrowserInteractRequest> {
  return {
    url: await parseTargetUrlField(body, urlOpts),
    steps: parseBrowserActions(body.steps),
    maxChars: parseMaxChars(body.maxChars),
  };
}

/** In-process distributor app mounted at `/apps/browser/*` serving screenshots, JS-rendered extraction, and status. */
export function browserApp(ctx: AppContext, deps: BrowserAppDeps = {}): App {
  const settings = checkedSettings<BrowserSettings>('browser', ctx.settings, browserSettingsProblems) ?? {};
  const allowInternalUrls = Boolean(settings.allowInternalUrls);
  const driver = deps.driver ?? resolveBrowserDriver(settings, ctx.env, deps.driverFetch, deps.now);
  const driverName = driver?.name ?? settings.driver ?? 'crawl4ai';
  const urlOpts: BrowserUrlCheckOptions = { allowInternalUrls, lookup: deps.lookup, probeFetch: deps.probeFetch ?? (deps.driverFetch ? undefined : fetch) };

  async function verifyPostFlightUrl(finalUrl: string | undefined): Promise<void> {
    if (!finalUrl || allowInternalUrls || finalUrl.startsWith('raw:')) return;
    await assertAllowedBrowserUrl(finalUrl, { allowInternalUrls: false, lookup: deps.lookup });
  }

  async function handleScreenshot(body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const parsed = await parseScreenshotBody(body, urlOpts);
    const rawCaptures = await driver!.screenshot(parsed);
    if (parsed.url) {
      for (const cap of rawCaptures) await verifyPostFlightUrl(cap.finalUrl);
    }
    const captures = rawCaptures.map(({ viewport, colorScheme, mimeType, data }) => ({ viewport, colorScheme, mimeType, data }));
    send(res, 200, { captures });
  }

  async function handleExtract(body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const parsed = await parseExtractBody(body, urlOpts);
    const out = await driver!.extractMarkdown(parsed);
    await verifyPostFlightUrl(out.finalUrl);
    send(res, 200, { url: out.url, markdown: out.markdown, chars: out.chars, truncated: out.truncated });
  }

  async function handleInteract(body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    if (!driver!.interact) return sendProblem(res, 501, 'browser backend does not support interactive actions');
    const parsed = await parseInteractBody(body, urlOpts);
    const out = await driver!.interact(parsed);
    await verifyPostFlightUrl(out.finalUrl);
    send(res, 200, {
      url: out.url,
      markdown: out.markdown,
      chars: out.chars,
      truncated: out.truncated,
      stepsExecuted: out.stepsExecuted,
      links: out.links,
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? '', 'http://x');
    const path = parsedUrl.pathname;
    if (path === '/status') {
      if (req.method !== 'GET') return sendProblem(res, 405, `${req.method} is not allowed`);
      const base = { configured: Boolean(driver), driver: driverName, allowInternalUrls };
      if (parsedUrl.searchParams.get('probe') === '1' && driver?.probe) {
        return send(res, 200, { ...base, ...(await driver.probe()) });
      }
      return send(res, 200, base);
    }
    if (req.method !== 'POST') return sendProblem(res, 405, `${req.method} is not allowed`);
    if (path !== '/screenshot' && path !== '/extract' && path !== '/interact') return sendProblem(res, 404, 'unknown browser route');
    if (!driver) return sendProblem(res, 503, 'browser backend is not configured (set browser.url in Settings)');

    const body = await jsonObject(req);
    if (path === '/screenshot') return handleScreenshot(body, res);
    if (path === '/extract') return handleExtract(body, res);
    return handleInteract(body, res);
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
