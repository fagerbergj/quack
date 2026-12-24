import { capacityLimits, httpClient, resolveCapacityBucket, type LeaseClient } from '@quack/capacity';
import type { AppContext } from '@quack/sdk';

export type CapacityResolution = {
  /** Canonical capacity bucket (`provider` or `provider/modelId`) when backed by the live capacity service. */
  bucket?: string;
  /** Effective concurrency limit from capacity config, or undefined when the model is ungated. */
  limit?: number;
};

export type TrialLease = {
  release: () => Promise<void>;
};

export type TrialCapacity = {
  resolve: (modelKey: string, signal?: AbortSignal) => Promise<CapacityResolution>;
  acquire: (bucket: string, holder: string, signal?: AbortSignal) => Promise<TrialLease>;
};

type CapacityProviders = Record<string, { capacity?: number; models?: Record<string, { capacity?: number }> }>;

const MIN_HEARTBEAT_MS = 1000;
const NOOP_LEASE: TrialLease = { release: async () => {} };

/** Bridges the eval trial scheduler to the in-process capacity extension so evals share the exact same model/provider leases and limits as live sessions. */
export function createTrialCapacity(ctx: Pick<AppContext, 'deployment' | 'peerFetch'>, opts: { client?: LeaseClient; now?: () => number } = {}): TrialCapacity {
  const now = opts.now ?? Date.now;
  const fallbackMap = capacityLimits({ providers: (ctx.deployment.providers ?? {}) as CapacityProviders });
  const peer = ctx.peerFetch?.('capacity');
  const client = opts.client ?? (peer ? httpClient('http://capacity', '', peer) : undefined);

  async function resolve(modelKey: string, signal?: AbortSignal): Promise<CapacityResolution> {
    if (client?.capacity) {
      try {
        const limits = await client.capacity(signal);
        const bucket = resolveCapacityBucket(modelKey, limits);
        return bucket ? { bucket, limit: limits[bucket] } : {};
      } catch {
        if (signal?.aborted) throw signal.reason;
        // Capacity extension not mounted (404) or temporarily unavailable: fall back to static deployment limits without lease calls.
      }
    }
    const bucket = resolveCapacityBucket(modelKey, fallbackMap);
    return bucket ? { limit: fallbackMap[bucket] } : {};
  }

  async function acquire(bucket: string, holder: string, signal?: AbortSignal): Promise<TrialLease> {
    if (!client) return NOOP_LEASE;
    let ahead: number | undefined;
    try {
      while (true) {
        if (signal?.aborted) throw signal.reason;
        const lease = await client.acquire(bucket, holder, { ahead, signal });
        if (lease.state === 'granted') {
          const expireMs = lease.expireTime ? Date.parse(lease.expireTime) : NaN;
          const remainingMs = Number.isFinite(expireMs) ? expireMs - now() : 30_000;
          const intervalMs = Math.max(MIN_HEARTBEAT_MS, Math.floor(remainingMs / 2));
          const token = lease.leaseToken;
          const timer = setInterval(() => {
            void client.heartbeat(bucket, holder, token).catch(() => undefined);
          }, intervalMs);
          timer.unref();
          let released = false;
          return {
            release: async () => {
              if (released) return;
              released = true;
              clearInterval(timer);
              await client.release(bucket, holder, token).catch(() => undefined);
            },
          };
        }
        ahead = lease.ahead;
      }
    } catch {
      if (signal?.aborted) {
        await client.release(bucket, holder).catch(() => undefined);
        throw signal.reason;
      }
      // Fail open on unexpected capacity service errors, matching CapacityGate.
      return NOOP_LEASE;
    }
  }

  return { resolve, acquire };
}
