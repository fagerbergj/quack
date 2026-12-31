// Small cross-package runtime utilities: bounded concurrency, plain-object guard, HTML escaping, model-ref parsing, and bounded async job tracking.

/** Runs `fn` over `items` with at most `limit` concurrent workers, preserving input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (!items.length) return [];
  const out = Array.from<R>({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}

/** True when `v` is a non-null, non-array object. */
export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Splits `"provider/modelId"` into its parts, or undefined if malformed. */
export function parseModelRef(raw: string): { provider: string; modelId: string } | undefined {
  const slash = raw.indexOf('/');
  if (slash <= 0 || slash === raw.length - 1) return undefined;
  return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
}

/** Escapes HTML special characters for safe interpolation in markup or attributes. */
export const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Bounded in-memory async job registry with non-running eviction, AbortController tracking, and graceful stop. */
export function createAsyncJobManager<J extends { id: string }>(opts: { maxJobs?: number; isRunning: (job: J) => boolean }) {
  const maxJobs = opts.maxJobs ?? 100;
  const jobs = new Map<string, J>();
  const active = new Map<string, Promise<void>>();
  const controllers = new Map<string, AbortController>();

  function prune() {
    if (jobs.size < maxJobs) return;
    for (const [id, job] of jobs) {
      if (!opts.isRunning(job)) {
        jobs.delete(id);
        if (jobs.size < maxJobs) break;
      }
    }
  }

  function track(job: J, run: (signal: AbortSignal) => Promise<void>): J {
    prune();
    jobs.set(job.id, job);
    const ac = new AbortController();
    controllers.set(job.id, ac);
    const p = run(ac.signal).finally(() => {
      if (controllers.get(job.id) === ac) controllers.delete(job.id);
      if (active.get(job.id) === p) active.delete(job.id);
    });
    active.set(job.id, p);
    return job;
  }

  return {
    jobs,
    active,
    get: (id: string) => jobs.get(id),
    abort: (id: string): boolean => {
      const ac = controllers.get(id);
      if (!ac) return false;
      ac.abort();
      return true;
    },
    track,
    waitIdle: async () => { await Promise.allSettled(active.values()); },
    stop: async () => {
      for (const ac of controllers.values()) ac.abort();
      await Promise.allSettled(active.values());
    },
  };
}
