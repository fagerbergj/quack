import { escapeHtml, methodNotAllowed, notFound, unprocessable } from '@quack/sdk';
import { decodeParam, readJson, send, type JsonBody, type Route } from './app-validation.ts';
import { collectHumanVotedBatches, parseBatchJudgeOptions, type createAbJobManager } from './ab-jobs.ts';
import {
  ARENA_PREVIEW_CSP, getArenaProgress, getArenaStats, listUnvotedArenaBatches, loadBlindSideAsset,
  nextArenaPair, skipArenaPair, submitArenaVote, validateArenaFilter, type ArenaContext, type ArenaFilter,
} from './arena.ts';
import { createBaselineRefreshManager, parseBaselineRefreshRequest } from './baseline.ts';
import type { createIdempotencyGuard } from './idempotency.ts';
import { renderA2uiPreviewHtml, wrapSandboxHtml } from './modality.ts';
import { parsePageQuery } from './pagination.ts';
import { compileTasteGuidance, createTasteProfileManager, parseScopeObject, parseScopeQuery } from './taste-profile.ts';

function queryArenaFilter(url: URL): ArenaFilter {
  const raw: JsonBody = {};
  for (const k of ['suiteId', 'matrixId', 'datasetId', 'track', 'sessionKey', 'modality', 'includeRetired']) {
    const v = url.searchParams.get(k);
    if (v !== null) raw[k] = v;
  }
  return validateArenaFilter(raw);
}

const wantsMedia = (accept: string | undefined, rawFlag: string | null, mime: string) =>
  rawFlag === '1' || rawFlag === 'true' || Boolean(accept && accept.includes(mime) && !accept.includes('application/json'));

/** Builds HTTP routes for Arena, Living Taste Profile, and Baseline Refresh. */
export function buildV2Routes(deps: {
  arenaCtx: ArenaContext;
  taste: ReturnType<typeof createTasteProfileManager>;
  baseline: ReturnType<typeof createBaselineRefreshManager>;
  idempotency: ReturnType<typeof createIdempotencyGuard>;
  abJobs?: ReturnType<typeof createAbJobManager>;
  defaultConcurrency?: number;
}): Route[] {
  const { arenaCtx, taste, baseline, idempotency, abJobs, defaultConcurrency } = deps;

  return [
    [/^\/agreement\/check$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      if (!abJobs) throw notFound('judge job manager unavailable');
      const body = await readJson(req);
      const opts = parseBatchJudgeOptions(body, defaultConcurrency);
      const batches = collectHumanVotedBatches(arenaCtx.store, { suiteId: opts.suiteId, datasetId: opts.datasetId, maxCases: opts.maxCases ?? 48 });
      if (!batches.length) throw unprocessable('No human Arena votes found to test alignment against.', 'no-human-votes');
      if (opts.tasteProfile) taste.getProfile({ type: 'global', suiteId: null });
      const job = abJobs.startMultiPairJob(batches, opts);
      res.setHeader('location', `/ab/jobs/${job.id}`);
      res.setHeader('retry-after', '2');
      send(res, 202, job);
    }],
    [/^\/arena\/automate$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      if (!abJobs) throw notFound('judge job manager unavailable');
      const body = await readJson(req);
      const opts = parseBatchJudgeOptions(body, defaultConcurrency);
      taste.getProfile({ type: 'global', suiteId: null });
      const tasteRef = opts.tasteProfile ?? (opts.suiteId ? { scope: 'suite' as const, suiteId: opts.suiteId } : { scope: 'global' as const, suiteId: null });
      const compiled = compileTasteGuidance(arenaCtx.store, tasteRef);
      const batches = await listUnvotedArenaBatches(arenaCtx, { suiteId: opts.suiteId, datasetId: opts.datasetId }, opts.maxCases ?? 48, compiled.version);
      if (!batches.length) throw unprocessable('No unvoted Arena pairs left to judge with this Constitution.', 'no-unvoted-pairs');
      const job = abJobs.startMultiPairJob(batches, { ...opts, tasteProfile: { ...tasteRef, scope: compiled.scope, version: compiled.version }, includeBaseline: false });
      res.setHeader('location', `/ab/jobs/${job.id}`);
      res.setHeader('retry-after', '2');
      send(res, 202, job);
    }],
    [/^\/arena\/next$/, async ({ method, req, res }) => (method === 'POST' ? send(res, 200, await nextArenaPair(arenaCtx, validateArenaFilter(await readJson(req)))) : methodNotAllowed(res, 'POST'))],
    [/^\/arena\/progress$/, async ({ method, url, res }) => (method === 'GET' ? send(res, 200, await getArenaProgress(arenaCtx, queryArenaFilter(url))) : methodNotAllowed(res, 'GET'))],
    [/^\/arena\/stats$/, ({ method, url, res }) => (method === 'GET' ? send(res, 200, getArenaStats(arenaCtx, queryArenaFilter(url))) : methodNotAllowed(res, 'GET'))],
    [/^\/arena\/([^/]+)\/vote$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const token = decodeParam(match[1]);
      const body = await readJson(req);
      await idempotency.run(req, res, `POST /arena/${token}/vote`, body, async () => ({ status: 200, body: await submitArenaVote(arenaCtx, token, body) }));
    }],
    [/^\/arena\/([^/]+)\/skip$/, async ({ method, match, req, res }) => (method === 'POST' ? send(res, 200, await skipArenaPair(arenaCtx, decodeParam(match[1]), await readJson(req))) : methodNotAllowed(res, 'POST'))],
    [/^\/arena\/([^/]+)\/sides\/([^/]+)\/preview$/, async ({ method, match, url, req, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const { pair, side, artifact, rawContent } = await loadBlindSideAsset(arenaCtx, decodeParam(match[1]), decodeParam(match[2]));
      res.setHeader('content-security-policy', ARENA_PREVIEW_CSP);
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('cache-control', 'no-store');
      if (wantsMedia(req.headers.accept, url.searchParams.get('raw'), 'text/html')) {
        const theme = url.searchParams.get('theme');
        const html = artifact.renderModality === 'html'
          ? wrapSandboxHtml(rawContent, theme)
          : artifact.renderModality === 'a2ui'
            ? renderA2uiPreviewHtml(rawContent, theme)
            : wrapSandboxHtml(`<pre style="white-space:pre-wrap;font-family:ui-monospace,monospace">${escapeHtml(rawContent)}</pre>`, theme);
        return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      }
      send(res, 200, {
        pairToken: pair.token, side, kind: artifact.kind, renderModality: artifact.renderModality,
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
      if (wantsMedia(req.headers.accept, url.searchParams.get('raw'), 'text/plain')) {
        return void res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(rawContent);
      }
      send(res, 200, {
        pairToken: pair.token, side, kind: artifact.kind, renderModality: artifact.renderModality,
        mediaType: artifact.mediaType ?? 'text/plain',
        url: `/apps/eval/arena/${encodeURIComponent(pair.token)}/sides/${side}/source?raw=1`,
        content: rawContent, expiresAt: pair.expiresAt ?? arenaCtx.now().toISOString(),
      });
    }],
    [/^\/taste-profile$/, async ({ method, url, req, res }) => {
      if (method === 'GET') return send(res, 200, taste.getProfile(parseScopeQuery(url.searchParams.get('scope'), url.searchParams.get('suiteId'))));
      if (method !== 'PATCH') return methodNotAllowed(res, 'GET, PATCH');
      send(res, 200, taste.updateGuidance(await readJson(req)));
    }],
    [/^\/taste-profile\/seed-config$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const body = await readJson(req);
      send(res, 200, taste.seedFromConfig(parseScopeObject(body.scope, true), Boolean(body.includeDismissed)));
    }],
    [/^\/taste-profile\/versions$/, ({ method, url, res }) => (method === 'GET' ? send(res, 200, taste.listVersions(parseScopeQuery(url.searchParams.get('scope'), url.searchParams.get('suiteId')), parsePageQuery(url))) : methodNotAllowed(res, 'GET'))],
    [/^\/taste-profile\/refresh\/jobs\/([^/]+)$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const job = taste.getRefreshJob(decodeParam(match[1]));
      if (!job) throw notFound('no such taste profile refresh job');
      send(res, 200, job);
    }],
    [/^\/taste-profile\/refresh$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const body = await readJson(req);
      await idempotency.run(req, res, 'POST /taste-profile/refresh', body, () => {
        const scope = parseScopeObject(body.scope);
        const triggeredBy = body.triggeredBy === undefined ? 'manual' : body.triggeredBy;
        if (triggeredBy !== 'manual' && triggeredBy !== 'auto') throw unprocessable('triggeredBy must be "manual" or "auto"', 'validation');
        const job = taste.startRefresh(scope, triggeredBy);
        return { status: 202, headers: { location: `/taste-profile/refresh/jobs/${job.jobId}`, 'retry-after': '2' }, body: job };
      });
    }],
    [/^\/taste-profile\/traits$/, async ({ method, req, res }) => (method === 'POST' ? send(res, 201, taste.createTrait(await readJson(req))) : methodNotAllowed(res, 'POST'))],
    [/^\/taste-profile\/traits\/([^/]+)\/evidence$/, ({ method, match, url, res }) => (method === 'GET' ? send(res, 200, taste.getTraitEvidence(decodeParam(match[1]), parsePageQuery(url))) : methodNotAllowed(res, 'GET'))],
    [/^\/taste-profile\/traits\/([^/]+)$/, async ({ method, match, req, res }) => {
      const traitId = decodeParam(match[1]);
      if (method === 'PATCH') return send(res, 200, taste.updateTrait(traitId, await readJson(req)));
      if (method !== 'DELETE') return methodNotAllowed(res, 'PATCH, DELETE');
      taste.deleteTrait(traitId);
      res.writeHead(204).end();
    }],
    [/^\/baseline\/refresh\/([^/]+)\/cancel$/, ({ method, match, res }) => (method === 'POST' ? send(res, 200, baseline.cancel(decodeParam(match[1]))) : methodNotAllowed(res, 'POST'))],
    [/^\/baseline\/refresh\/([^/]+)$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const job = baseline.get(decodeParam(match[1]));
      if (!job) throw notFound('no such baseline refresh job');
      send(res, 200, job);
    }],
    [/^\/baseline\/refresh$/, async ({ method, req, res }) => {
      if (method === 'GET') return send(res, 200, { jobs: baseline.list() });
      if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      const body = await readJson(req);
      await idempotency.run(req, res, 'POST /baseline/refresh', body, async () => {
        const job = await baseline.start(parseBaselineRefreshRequest(body));
        return { status: 202, headers: { location: `/baseline/refresh/${job.jobId}`, 'retry-after': '2' }, body: job };
      });
    }],
  ];
}
