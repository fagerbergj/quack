import type { ServerResponse } from 'node:http';
import { BadRequest, send } from './app-validation.ts';
import type { PageCursor } from './types.ts';

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;

export type PageQuery = { limit: number; cursor?: PageCursor };

export function encodeCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): PageCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (parsed && typeof parsed.k === 'string' && typeof parsed.id === 'string') {
      return { k: parsed.k, id: parsed.id };
    }
  } catch {}
  throw new BadRequest('invalid cursor');
}

/** Parses optional `?limit=&cursor=` pagination params; returns undefined when neither is present. */
export function parsePageQuery(url: URL): PageQuery | undefined {
  const rawLimit = url.searchParams.get('limit');
  const rawCursor = url.searchParams.get('cursor');
  if (rawLimit === null && rawCursor === null) return undefined;
  const limit = rawLimit === null ? DEFAULT_PAGE_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new BadRequest(`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`);
  }
  const cursor = rawCursor === null ? undefined : decodeCursor(rawCursor);
  return { limit, cursor };
}

/** Slices a `limit + 1` query result into `{ items, nextCursor }`. */
export function slicePage<T>(rows: T[], limit: number, cursorOf: (item: T) => PageCursor): { items: T[]; nextCursor: string | null } {
  if (rows.length <= limit) return { items: rows, nextCursor: null };
  const items = rows.slice(0, limit);
  return { items, nextCursor: encodeCursor(cursorOf(items[items.length - 1]!)) };
}

/** Sends a list endpoint response, preserving the plain array shape when pagination is omitted. */
export function sendPage<T>(
  res: ServerResponse,
  url: URL,
  field: string,
  load: (page?: { limit: number; cursor?: PageCursor }) => T[],
  cursorOf: (item: T) => PageCursor,
): void {
  const page = parsePageQuery(url);
  if (!page) return send(res, 200, { [field]: load() });
  const { items, nextCursor } = slicePage(load({ limit: page.limit + 1, cursor: page.cursor }), page.limit, cursorOf);
  send(res, 200, { [field]: items, nextCursor });
}
