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
  readonly lost: boolean;
};

export type TrialCapacity = {
  resolve: (modelKey: string, signal?: AbortSignal) => Promise<CapacityResolution>;
  acquire: (bucket: string, holder: string, signal?: AbortSignal, onLost?: () => void) => Promise<TrialLease>;
};

type CapacityProviders = Record<string, { capacity?: number; models?: Record<string, { capacity?: number }> }>;
type TimerHandle = ReturnType<typeof setInterval> | number;
type TrialCapacityOptions = {
  client?: LeaseClient;
  now?: () => number;
  onLost?: (bucket: string, holder: string) => void;
  setInterval?: (fn: () => void, ms: number) => TimerHandle;
  clearInterval?: (handle: TimerHandle) => void;
};

const MIN_HEARTBEAT_MS = 1000;
const NOOP_LEASE: TrialLease = { release: async () => {}, lost: false };

/** Bridges the eval trial scheduler to the in-process capacity extension so evals share the exact same model/provider leases and limits as live sessions. */
export function createTrialCapacity(ctx: Pick<AppContext, 'deployment' | 'peerFetch'>, opts: TrialCapacityOptions = {}): TrialCapacity {
  const now = opts.now ?? Date.now;
  const setInt = opts.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearInt = opts.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  const fallbackMap = capacityLimits({ providers: (ctx.deployment.providers ?? {}) as CapacityProviders });
  const peer = ctx.peerFetch?.('capacity');
  const client = opts.client ?? (peer ? httpClient('http://capacity', '', peer) : undefined);

  function startLease(bucket: string, holder: string, granted: Awaited<ReturnType<LeaseClient['acquire']>>, onLost?: () => void): TrialLease {
    const expireMs = granted.expireTime ? Date.parse(granted.expireTime) : NaN;
    const remainingMs = Number.isFinite(expireMs) ? expireMs - now() : 30_000;
    const intervalMs = Math.max(MIN_HEARTBEAT_MS, Math.floor(remainingMs / 2));
    const token = granted.leaseToken;
    let released = false;
    let lost = false;
    const timer = setInt(() => {
      // Transient transport errors leave the lease alive; only an explicit undefined response (403/404/409) means lost/superseded.
      void client!.heartbeat(bucket, holder, token).catch(() => granted).then((next) => {
        if (next || released || lost) return;
        lost = true;
        clearInt(timer);
        onLost?.();
        opts.onLost?.(bucket, holder);
      });
    }, intervalMs);
    if (typeof timer === 'object' && timer && 'unref' in timer) timer.unref();
    return {
      get lost() { return lost; },
      release: async () => {
        if (released) return;
        released = true;
        clearInt(timer);
        if (!lost) await client!.release(bucket, holder, token).catch(() => undefined);
      },
    };
  }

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

  async function acquire(bucket: string, holder: string, signal?: AbortSignal, onLost?: () => void): Promise<TrialLease> {
    if (!client) return NOOP_LEASE;
    let ahead: number | undefined;
    try {
      while (true) {
        if (signal?.aborted) throw signal.reason;
        const lease = await client.acquire(bucket, holder, { ahead, signal });
        if (lease.state === 'granted') return startLease(bucket, holder, lease, onLost);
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
