export type ReviewComment = {
  id: string;
  anchor: string;
  label: string;
  snippet?: string;
  body: string;
};

const BLOCK_RE = /(?:^|\n)```mockup-review[^\S\n]*\r?\n([\s\S]*?)\r?\n```(?=\r?\n|$)/;

/** Formats an optional overall note and pinned element comments into the rejection reason delivered to the agent. */
export function formatMockupReview(note: string, comments: ReviewComment[]): string {
  const cleanNote = note.trim();
  if (!comments.length) return cleanNote || 'Please revise this mockup.';
  const payload = comments.map(({ anchor, label, snippet, body }) => ({ anchor, label, ...(snippet ? { snippet } : {}), body }));
  const block = `\`\`\`mockup-review\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
  return cleanNote ? `${cleanNote}\n\n${block}` : block;
}

/** Extracts overall note and structured pinned comments from a mockup.changes reason string. */
export function parseMockupReview(reason: string): { note: string; comments: Array<Omit<ReviewComment, 'id'>> } {
  const match = BLOCK_RE.exec(reason);
  const note = reason.replace(BLOCK_RE, '').trim();
  if (!match?.[1]) return { note, comments: [] };
  try {
    const raw = JSON.parse(match[1]) as unknown;
    if (!Array.isArray(raw)) return { note, comments: [] };
    const comments = raw
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((x) => ({
        anchor: typeof x.anchor === 'string' ? x.anchor : 'page',
        label: typeof x.label === 'string' ? x.label : 'Element',
        snippet: typeof x.snippet === 'string' ? x.snippet : undefined,
        body: typeof x.body === 'string' ? x.body : '',
      }))
      .filter((c) => c.body.trim().length > 0);
    return { note, comments };
  } catch {
    return { note, comments: [] };
  }
}

const storageKey = (sessionKey: string, version: number) => `quack:mockup-comments:${sessionKey}:v${version}`;

export function loadDraftComments(sessionKey: string, version: number): ReviewComment[] {
  try {
    const raw = sessionStorage.getItem(storageKey(sessionKey, version));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ReviewComment[]) : [];
  } catch {
    return [];
  }
}

export function saveDraftComments(sessionKey: string, version: number, comments: ReviewComment[]): void {
  try {
    if (comments.length === 0) sessionStorage.removeItem(storageKey(sessionKey, version));
    else sessionStorage.setItem(storageKey(sessionKey, version), JSON.stringify(comments));
  } catch {
    // Ignore storage quota errors.
  }
}
