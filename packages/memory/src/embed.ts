import type { DeploymentFile } from '@quack/sdk';

export type Embedder = (texts: readonly string[]) => Promise<Float32Array[]>;

export type EmbedEndpoint = {
  baseUrl: string;
  model: string;
  apiKey?: string;
};

/** Resolves an embedding provider's baseUrl and optional API key from the deployment config and process env. */
export function resolveEmbedEndpoint(
  deployment: DeploymentFile,
  env: NodeJS.ProcessEnv,
  providerId: string,
  model: string,
): EmbedEndpoint | undefined {
  const provider = deployment.providers?.[providerId];
  if (!provider?.baseUrl) return undefined;
  const keyEnv = provider.apiKeyEnv ?? `QUACK_${providerId.toUpperCase().replace(/\W/g, '_')}_API_KEY`;
  return { baseUrl: provider.baseUrl.replace(/\/$/, ''), model, apiKey: env[keyEnv] };
}

/** Creates a batched OpenAI-compatible `/embeddings` client using an injectable fetch seam. */
export function createEmbedder(
  endpoint: EmbedEndpoint | undefined,
  opts: { fetch?: typeof fetch; batchSize?: number } = {},
): Embedder {
  const doFetch = opts.fetch ?? fetch;
  const batchSize = Math.max(1, opts.batchSize ?? 8);

  return async (texts: readonly string[]): Promise<Float32Array[]> => {
    if (!texts.length) return [];
    if (!endpoint) throw new Error('memory embeddings provider is not configured with a baseUrl in deployment.providers');
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const slice = texts.slice(i, i + batchSize);
      const res = await doFetch(`${endpoint.baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${endpoint.apiKey || 'local-no-key'}`,
        },
        body: JSON.stringify({ model: endpoint.model, input: slice }),
      });
      if (!res.ok) throw new Error(`embeddings HTTP ${res.status}: ${await res.text()}`);
      const payload = (await res.json()) as { data?: Array<{ index?: number; embedding: number[] }> };
      const rows = [...(payload.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      if (rows.length !== slice.length) throw new Error(`embeddings returned ${rows.length} vectors for ${slice.length} inputs`);
      for (const row of rows) out.push(Float32Array.from(row.embedding));
    }
    return out;
  };
}

/** Packs a Float32Array into raw bytes for SQLite BLOB storage. */
export const toEmbeddingBlob = (vec: Float32Array): Uint8Array =>
  new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);

/** Unpacks a SQLite BLOB into an aligned Float32Array copy. */
export function fromEmbeddingBlob(blob: Uint8Array): Float32Array {
  const copy = new ArrayBuffer(blob.byteLength);
  new Uint8Array(copy).set(blob);
  return new Float32Array(copy);
}

/** Returns a unit-length copy of `vec` (or all zeros if norm is 0) so cosine similarity reduces to a dot product. */
export function normalizeVector(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i]! * vec[i]!;
  if (!normSq) return new Float32Array(vec.length);
  const inv = 1 / Math.sqrt(normSq);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! * inv;
  return out;
}

/** Dot product between two unit-normalized Float32 vectors. */
export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) dot += a[i]! * b[i]!;
  return dot;
}

/** Cosine similarity between two equal-length Float32 vectors. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA && normB ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
}
