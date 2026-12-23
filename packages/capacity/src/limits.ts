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
