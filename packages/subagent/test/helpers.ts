import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { contentText, createModels, fauxProvider } from '@earendil-works/pi-ai';
import type { Session } from '@quack/session';

export function makeFauxModels(step: unknown, opts: { count?: number; provider?: string } = {}) {
  const faux = fauxProvider({ ...(opts.provider && { provider: opts.provider }), models: [{ id: 'm' }] });
  faux.setResponses(Array.from({ length: opts.count ?? 20 }, () => step as never));
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id }, faux };
}

export function delivered(messages: Array<{ role: string; content: unknown; isError?: boolean }>, includeToolErrors = false) {
  const results = messages
    .filter((m) => m.role === 'user')
    .map((m) => contentText(m.content as never))
    .flatMap((t) => {
      const m = /^\[Subagent [^\]]+ (?:finished|failed)\]\n([\s\S]*)$/.exec(t);
      return m ? [m[1]!] : [];
    });
  if (!includeToolErrors) return results;
  const errors = messages.filter((m) => m.role === 'toolResult' && m.isError).map((m) => contentText(m.content as never));
  return [...results, ...errors];
}

export const childConversations = (session: Session, limit = 10) =>
  session.root.commit(async (tx) => (await tx.scanConversations({ ownerConversationId: session.root.id }, limit)).items, BACKGROUND_CONTEXT);
