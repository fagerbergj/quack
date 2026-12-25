import { methodNotAllowed } from '@quack/sdk';
import { decodeParam, NotFound, readJson, send, UnprocessableEntity, type JsonBody, type Route } from './app-validation.ts';
import {
  ARENA_PREVIEW_CSP,
  getArenaProgress,
  getArenaStats,
  loadBlindSideAsset,
  nextArenaPair,
  skipArenaPair,
  submitArenaVote,
  validateArenaFilter,
  type ArenaContext,
  type ArenaFilter,
} from './arena.ts';
import { renderA2uiPreviewHtml, wrapSandboxHtml } from './modality.ts';
import { createBaselineRefreshManager, parseBaselineRefreshRequest } from './baseline.ts';
import type { createIdempotencyGuard } from './idempotency.ts';
import { parsePageQuery } from './pagination.ts';
import { createTasteProfileManager, parseScopeObject, parseScopeQuery } from './taste-profile.ts';

type Idempotency = ReturnType<typeof createIdempotencyGuard>;
type TasteManager = ReturnType<typeof createTasteProfileManager>;
type BaselineManager = ReturnType<typeof createBaselineRefreshManager>;

function queryArenaFilter(url: URL): ArenaFilter {
  const raw: JsonBody = {};
  for (const k of ['suiteId', 'matrixId', 'datasetId', 'track', 'sessionKey', 'modality', 'includeRetired']) {
    const v = url.searchParams.get(k);
    if (v !== null) raw[k] = v;
  }
  return validateArenaFilter(raw);
}

function wantsHtml(accept: string | undefined, rawFlag: string | null): boolean {
  if (rawFlag === '1' || rawFlag === 'true') return true;
  return Boolean(accept && accept.includes('text/html') && !accept.includes('application/json'));
}

function wantsPlain(accept: string | undefined, rawFlag: string | null): boolean {
  if (rawFlag === '1' || rawFlag === 'true') return true;
  return Boolean(accept && accept.includes('text/plain') && !accept.includes('application/json'));
}

/** Builds HTTP routes for Arena, Living Taste Profile, and Baseline Refresh. */
export function buildV2Routes(deps: {
  arenaCtx: ArenaContext;
  taste: TasteManager;
  baseline: BaselineManager;
  idempotency: Idempotency;
}): Route[] {
  const { arenaCtx, taste, baseline, idempotency } = deps;

  return [
    [/^\/arena\/next$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const filter = validateArenaFilter(await readJson(req));
      send(res, 200, await nextArenaPair(arenaCtx, filter));
    }],
    [/^\/arena\/progress$/, async ({ method, url, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      send(res, 200, await getArenaProgress(arenaCtx, queryArenaFilter(url)));
    }],
    [/^\/arena\/stats$/, ({ method, url, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      send(res, 200, getArenaStats(arenaCtx, queryArenaFilter(url)));
    }],
    [/^\/arena\/([^/]+)\/vote$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const token = decodeParam(match[1]);
      const body = await readJson(req);
      await idempotency.run(req, res, `POST /arena/${token}/vote`, body, async () => ({
        status: 200,
        body: await submitArenaVote(arenaCtx, token, body),
      }));
    }],
    [/^\/arena\/([^/]+)\/skip$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const token = decodeParam(match[1]);
      send(res, 200, await skipArenaPair(arenaCtx, token, await readJson(req)));
    }],
    [/^\/arena\/([^/]+)\/sides\/([^/]+)\/preview$/, async ({ method, match, url, req, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const { pair, side, artifact, rawContent } = await loadBlindSideAsset(arenaCtx, decodeParam(match[1]), decodeParam(match[2]));
      res.setHeader('content-security-policy', ARENA_PREVIEW_CSP);
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('cache-control', 'no-store');
      if (wantsHtml(req.headers.accept, url.searchParams.get('raw'))) {
        const theme = url.searchParams.get('theme');
        const html = artifact.renderModality === 'html'
          ? wrapSandboxHtml(rawContent, theme)
          : artifact.renderModality === 'a2ui'
            ? renderA2uiPreviewHtml(rawContent, theme)
            : wrapSandboxHtml(`<pre style="white-space:pre-wrap;font-family:ui-monospace,monospace">${rawContent.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!))}</pre>`, theme);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
        return;
      }
      send(res, 200, {
        pairToken: pair.token,
        side,
        kind: artifact.kind,
        renderModality: artifact.renderModality,
        mediaType: artifact.mediaType ?? 'text/html',
        url: `/apps/eval/arena/${encodeURIComponent(pair.token)}/sides/${side}/preview?raw=1`,
        expiresAt: pair.expiresAt ?? arenaCtx.now().toISOString(),
      });
    }],
    [/^\/arena\/([^/]+)\/sides\/([^/]+)\/source$/, async ({ method, match, url, req, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const { pair, side, artifact, rawContent } = await loadBlindSideAsset(arenaCtx, decodeParam(match[1]), decodeParam(match[2]));
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('cache-control', 'no-store');
      if (wantsPlain(req.headers.accept, url.searchParams.get('raw'))) {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(rawContent);
        return;
      }
      send(res, 200, {
        pairToken: pair.token,
        side,
        kind: artifact.kind,
        renderModality: artifact.renderModality,
        mediaType: artifact.mediaType ?? 'text/plain',
        url: `/apps/eval/arena/${encodeURIComponent(pair.token)}/sides/${side}/source?raw=1`,
        content: rawContent,
        expiresAt: pair.expiresAt ?? arenaCtx.now().toISOString(),
      });
    }],
    [/^\/taste-profile$/, async ({ method, url, req, res }) => {
      if (method === 'GET') {
        const scope = parseScopeQuery(url.searchParams.get('scope'), url.searchParams.get('suiteId'));
        return send(res, 200, taste.getProfile(scope));
      }
      if (method !== 'PATCH') return methodNotAllowed(res, 'GET, PATCH');
      send(res, 200, taste.updateGuidance(await readJson(req)));
    }],
    [/^\/taste-profile\/versions$/, ({ method, url, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const scope = parseScopeQuery(url.searchParams.get('scope'), url.searchParams.get('suiteId'));
      send(res, 200, taste.listVersions(scope, parsePageQuery(url)));
    }],
    [/^\/taste-profile\/refresh\/jobs\/([^/]+)$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const job = taste.getRefreshJob(decodeParam(match[1]));
      if (!job) throw new NotFound('no such taste profile refresh job');
      send(res, 200, job);
    }],
    [/^\/taste-profile\/refresh$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const body = await readJson(req);
      await idempotency.run(req, res, 'POST /taste-profile/refresh', body, () => {
        const scope = parseScopeObject(body.scope);
        const triggeredBy = body.triggeredBy === undefined ? 'manual' : body.triggeredBy;
        if (triggeredBy !== 'manual' && triggeredBy !== 'auto') {
          throw new UnprocessableEntity('triggeredBy must be "manual" or "auto"', 'validation');
        }
        const job = taste.startRefresh(scope, triggeredBy);
        return { status: 202, headers: { location: `/taste-profile/refresh/jobs/${job.jobId}`, 'retry-after': '2' }, body: job };
      });
    }],
    [/^\/taste-profile\/traits$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      send(res, 201, taste.createTrait(await readJson(req)));
    }],
    [/^\/taste-profile\/traits\/([^/]+)\/evidence$/, ({ method, match, url, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      send(res, 200, taste.getTraitEvidence(decodeParam(match[1]), parsePageQuery(url)));
    }],
    [/^\/taste-profile\/traits\/([^/]+)$/, async ({ method, match, req, res }) => {
      const traitId = decodeParam(match[1]);
      if (method === 'PATCH') return send(res, 200, taste.updateTrait(traitId, await readJson(req)));
      if (method !== 'DELETE') return methodNotAllowed(res, 'PATCH, DELETE');
      taste.deleteTrait(traitId);
      res.writeHead(204).end();
    }],
    [/^\/baseline\/refresh\/([^/]+)\/cancel$/, ({ method, match, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      send(res, 200, baseline.cancel(decodeParam(match[1])));
    }],
    [/^\/baseline\/refresh\/([^/]+)$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const job = baseline.get(decodeParam(match[1]));
      if (!job) throw new NotFound('no such baseline refresh job');
      send(res, 200, job);
    }],
    [/^\/baseline\/refresh$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const body = await readJson(req);
      await idempotency.run(req, res, 'POST /baseline/refresh', body, async () => {
        const parsed = parseBaselineRefreshRequest(body);
        const job = await baseline.start(parsed);
        return { status: 202, headers: { location: `/baseline/refresh/${job.jobId}`, 'retry-after': '2' }, body: job };
      });
    }],
  ];
}
