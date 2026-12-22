import type { DoctorProbeResult } from './types.ts';

type ProviderEntry = { baseUrl?: string; apiKeyEnv?: string };
type DeploymentLike = {
  providers?: Record<string, ProviderEntry>;
  extensions?: Record<string, unknown>;
};

export type ProbeInput = {
  deployment?: DeploymentLike;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
};

const DEFAULT_TIMEOUT_MS = 5_000;

async function probeHttp(
  name: string,
  url: string,
  doFetch: typeof fetch,
  timeoutMs: number,
  now: () => number,
  apiKey?: string,
): Promise<DoctorProbeResult> {
  const t0 = now();
  const headers = apiKey?.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : undefined;
  try {
    const res = await doFetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
    const latencyMs = Math.max(0, now() - t0);
    if (res.ok) return { name, status: 'ok', latencyMs, detail: `HTTP ${res.status}` };
    const status = res.status >= 500 || res.status === 401 || res.status === 402 ? 'error' : 'warn';
    return { name, status, latencyMs, detail: `HTTP ${res.status} ${res.statusText}`.trim() };
  } catch (err) {
    const latencyMs = Math.max(0, now() - t0);
    const msg = err instanceof Error ? err.message : String(err);
    return { name, status: 'error', latencyMs, detail: msg.slice(0, 160) };
  }
}

function envPresenceProbe(name: string, env: Record<string, string | undefined>, key: string): DoctorProbeResult {
  const val = env[key];
  if (val && val.trim()) return { name, status: 'ok', detail: `${key} set (env presence only; not live-probed)` };
  return { name, status: 'na', detail: `${key} not set (env presence only)` };
}

/** Runs isolated, read-only health probes against configured model providers and integration credentials. */
export async function runProbes(input: ProbeInput): Promise<DoctorProbeResult[]> {
  const doFetch = input.fetch ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = input.now ?? Date.now;
  const env = input.env ?? {};
  const providers = input.deployment?.providers ?? {};
  const extensions = input.deployment?.extensions ?? {};

  const jobs: Array<Promise<DoctorProbeResult>> = [];
  for (const [id, cfg] of Object.entries(providers)) {
    if (!cfg?.baseUrl) {
      jobs.push(Promise.resolve({ name: `provider:${id}`, status: 'na', detail: 'no baseUrl configured' }));
      continue;
    }
    const base = cfg.baseUrl.replace(/\/+$/, '');
    const apiKey = cfg.apiKeyEnv ? env[cfg.apiKeyEnv] : undefined;
    jobs.push(probeHttp(`provider:${id}`, `${base}/models`, doFetch, timeoutMs, now, apiKey));
  }

  jobs.push(Promise.resolve(envPresenceProbe('env:exa', env, 'QUACK_EXA_API_KEY')));
  if ('github' in extensions) jobs.push(Promise.resolve(envPresenceProbe('env:github', env, 'QUACK_GH_APP_ID')));
  if ('google' in extensions) jobs.push(Promise.resolve(envPresenceProbe('env:google', env, 'GOOGLE_CLIENT_ID')));
  if ('remarkable' in extensions) jobs.push(Promise.resolve(envPresenceProbe('env:remarkable', env, 'RMFAKECLOUD_URL')));

  return Promise.all(jobs);
}
