/** Capacity per provider and per-model override from the deployment config (`0` on a model explicitly opts out of its provider's limit). */
export function capacityLimits(deployment: { providers: Record<string, { capacity?: number; models?: Record<string, { capacity?: number }> }> }): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, p] of Object.entries(deployment.providers)) {
    if (p.capacity && p.capacity > 0) out[id] = p.capacity;
    for (const [modelId, m] of Object.entries(p.models ?? {})) {
      if (m.capacity !== undefined && Number.isInteger(m.capacity) && m.capacity >= 0) {
        out[`${id}/${modelId}`] = m.capacity;
      }
    }
  }
  return out;
}

/** Resolves an endpoint (`provider` or `provider/modelId`) to its canonical capacity bucket, or undefined when ungated / opted out (`0`). */
export function resolveCapacityBucket(endpoint: string, capacity: Record<string, number>): string | undefined {
  if (Object.hasOwn(capacity, endpoint)) return capacity[endpoint]! > 0 ? endpoint : undefined;
  const slash = endpoint.indexOf('/');
  if (slash > 0) {
    const provider = endpoint.slice(0, slash);
    if (Object.hasOwn(capacity, provider) && capacity[provider]! > 0) return provider;
  }
  return undefined;
}
