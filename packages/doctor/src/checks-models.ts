import { getConfigSnapshot, retestAction, runTimedCheck, settingsAction, type CheckContext, type ProviderProbeOutcome } from './checks-helpers.ts';
import type { CheckItem } from './types.ts';

const SLOW_PROVIDER_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

function providerApiKeyEnvName(id: string): string {
  return `QUACK_PROVIDER_${id.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}_API_KEY`;
}

async function probeOneProvider(
  id: string,
  baseUrl: string,
  apiKey: string | undefined,
  doFetch: typeof fetch,
  now: () => number,
): Promise<ProviderProbeOutcome> {
  const t0 = now();
  const url = `${baseUrl.replace(/\/+$/, '')}/models`;
  const headers = apiKey?.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : undefined;
  try {
    const res = await doFetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const latencyMs = Math.max(0, now() - t0);
    return { id, baseUrl, ok: res.ok, status: res.status, latencyMs, detail: `HTTP ${res.status}` };
  } catch (err) {
    const latencyMs = Math.max(0, now() - t0);
    return { id, baseUrl, ok: false, latencyMs, detail: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120) };
  }
}

async function resolveProviderTargets(ctx: CheckContext): Promise<Array<{ id: string; baseUrl: string; apiKey?: string }>> {
  const cfg = await getConfigSnapshot(ctx);
  if (cfg?.providers.length) {
    return cfg.providers
      .filter((p) => Boolean(p.baseUrl))
      .map((p) => {
        const depKeyEnv = ctx.deployment.providers?.[p.id]?.apiKeyEnv;
        const apiKey = ctx.env[providerApiKeyEnvName(p.id)] ?? (depKeyEnv ? ctx.env[depKeyEnv] : undefined);
        return { id: p.id, baseUrl: p.baseUrl, apiKey };
      });
  }
  const out: Array<{ id: string; baseUrl: string; apiKey?: string }> = [];
  for (const [id, entry] of Object.entries(ctx.deployment.providers ?? {})) {
    if (!entry?.baseUrl) continue;
    const apiKey = (entry.apiKeyEnv ? ctx.env[entry.apiKeyEnv] : undefined) ?? ctx.env[providerApiKeyEnvName(id)];
    out.push({ id, baseUrl: entry.baseUrl, apiKey });
  }
  return out;
}

export function getProviderProbes(ctx: CheckContext): Promise<Map<string, ProviderProbeOutcome>> {
  if (!ctx.providerProbesPromise) {
    ctx.providerProbesPromise = (async () => {
      const targets = await resolveProviderTargets(ctx);
      const results = await Promise.all(targets.map((t) => probeOneProvider(t.id, t.baseUrl, t.apiKey, ctx.probeFetch, ctx.now)));
      return new Map(results.map((r) => [r.id, r]));
    })();
  }
  return ctx.providerProbesPromise;
}

function parseModelRef(raw?: string): { provider: string; model: string } | undefined {
  if (!raw || !raw.includes('/')) return undefined;
  const idx = raw.indexOf('/');
  const provider = raw.slice(0, idx).trim();
  const model = raw.slice(idx + 1).trim();
  return provider && model ? { provider, model } : undefined;
}

export const checkModelProviders = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'models.providers', 'Model providers', 'models', async () => {
    const list = [...(await getProviderProbes(ctx)).values()];
    if (list.length === 0) {
      return {
        status: 'failing',
        title: 'No model providers are configured',
        whyItMatters: 'Sessions cannot generate replies until at least one model provider is configured.',
        evidence: [{ label: 'Providers', value: '0 configured' }],
        actions: [settingsAction('Configure models', '#/settings/models'), retestAction('models.providers')],
      };
    }
    const failed = list.filter((p) => !p.ok);
    if (failed.length > 0) {
      const first = failed[0]!;
      return {
        status: 'failing',
        title: `${first.id} model provider is unreachable`,
        whyItMatters: 'Sessions routed to this provider will fail or stall until it responds again.',
        evidence: failed.slice(0, 4).map((p) => ({ label: p.id, value: p.detail })),
        actions: [settingsAction('Open model settings', `#/settings/models/${first.id}`), retestAction('models.providers')],
      };
    }
    const slow = list.filter((p) => p.latencyMs >= SLOW_PROVIDER_MS);
    if (slow.length > 0) {
      const first = slow[0]!;
      return {
        status: 'warning',
        title: `${first.id} model provider is slow to respond`,
        whyItMatters: 'Replies may take longer than usual while the model router is under heavy load.',
        evidence: slow.map((p) => ({ label: p.id, value: `${p.latencyMs} ms` })),
        actions: [settingsAction('Open model settings', `#/settings/models/${first.id}`), retestAction('models.providers')],
      };
    }
    return {
      status: 'passing',
      title: 'All model providers are responding',
      passingDetail: `${list.length} provider${list.length === 1 ? '' : 's'} reachable`,
      evidence: list.map((p) => ({ label: p.id, value: `${p.latencyMs} ms` })),
    };
  });

export const checkDefaultModel = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'models.default', 'Default model', 'models', async () => {
    const [cfg, probes] = await Promise.all([getConfigSnapshot(ctx), getProviderProbes(ctx)]);
    const raw = cfg?.general.defaultModel;
    const parsed = parseModelRef(raw);
    if (!parsed) {
      return {
        status: 'warning',
        title: 'Default model is not set',
        whyItMatters: 'New sessions without an explicit model need a default model to start.',
        evidence: [{ label: 'Default model', value: 'Unset' }],
        actions: [settingsAction('Choose default model', '#/settings/general?field=general.defaultModel'), retestAction('models.default')],
      };
    }
    const probe = probes.get(parsed.provider);
    if (!probe?.ok) {
      return {
        status: 'failing',
        title: 'Default model provider is unavailable',
        whyItMatters: 'New conversations will fail to respond until the default model provider recovers.',
        evidence: [{ label: 'Model', value: raw! }, { label: 'Status', value: probe ? probe.detail : 'Provider not configured' }],
        actions: [settingsAction('Open model settings', '#/settings/general?field=general.defaultModel'), retestAction('models.default')],
      };
    }
    return { status: 'passing', title: 'Default model is ready', passingDetail: `${raw} · responding normally` };
  });

export const checkFallbackModel = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'models.fallback', 'Fallback model', 'models', async () => {
    const [cfg, probes] = await Promise.all([getConfigSnapshot(ctx), getProviderProbes(ctx)]);
    const raw = cfg?.general.fallbackModel;
    if (!raw) return { status: 'skipped', title: 'No fallback model configured', passingDetail: 'Not configured' };
    const parsed = parseModelRef(raw);
    const probe = parsed ? probes.get(parsed.provider) : undefined;
    if (!parsed || !probe?.ok) {
      return {
        status: 'warning',
        title: 'Fallback model provider is unavailable',
        whyItMatters: 'If the primary model goes down, Quack will not be able to fall back automatically.',
        evidence: [{ label: 'Fallback', value: raw }, { label: 'Status', value: probe ? probe.detail : 'Provider missing' }],
        actions: [settingsAction('Review fallback model', '#/settings/general?field=general.fallbackModel'), retestAction('models.fallback')],
      };
    }
    return { status: 'passing', title: 'Fallback model is ready', passingDetail: `${raw} · responding normally` };
  });

export const checkEmbedder = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'models.embedder', 'Embedder', 'models', async () => {
    const [cfg, probes] = await Promise.all([getConfigSnapshot(ctx), getProviderProbes(ctx)]);
    const mem = cfg?.extensions.find((e) => e.name === 'memory');
    if (!mem?.loaded) return { status: 'skipped', title: 'Memory extension is not active', passingDetail: 'Not configured' };
    const embedProvider = typeof mem.values.embedProvider === 'string' && mem.values.embedProvider ? mem.values.embedProvider : 'local';
    const probe = probes.get(embedProvider);
    if (!probe?.ok) {
      return {
        status: 'warning',
        title: 'Embedding model provider is unavailable',
        whyItMatters: 'Semantic search indexing for new sessions will pause until the embedder responds.',
        evidence: [{ label: 'Provider', value: embedProvider }, { label: 'Status', value: probe ? probe.detail : 'Not configured' }],
        actions: [settingsAction('Configure embedder', '#/settings/extensions/memory?field=embedProvider'), retestAction('models.embedder')],
      };
    }
    return { status: 'passing', title: 'Embedder is ready for search', passingDetail: `Ready via ${embedProvider}` };
  });
