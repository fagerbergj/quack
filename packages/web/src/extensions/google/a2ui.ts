import type { SealedArtifact } from '../../api.ts';

export type A2uiArtifactPayload = {
  title: string;
  surfaceId: string;
  messages: unknown[];
};

export function parseA2uiArtifact(a: SealedArtifact): A2uiArtifactPayload | undefined {
  if (a.kind !== 'a2ui.surface' || !a.content) return undefined;
  try {
    const parsed = JSON.parse(a.content) as Partial<A2uiArtifactPayload>;
    if (!parsed || typeof parsed.title !== 'string' || !Array.isArray(parsed.messages)) return undefined;
    return { title: parsed.title, surfaceId: typeof parsed.surfaceId === 'string' ? parsed.surfaceId : 'dashboard', messages: parsed.messages };
  } catch {
    return undefined;
  }
}
