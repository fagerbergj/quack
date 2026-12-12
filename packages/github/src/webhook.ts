import { createHmac } from 'node:crypto';
import { safeEqual } from '@quack/sdk';

/** Verifies GitHub's X-Hub-Signature-256 over the raw body in constant time. */
export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header?.startsWith('sha256=')) return false;
  return safeEqual(header, `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
}

// @user or @org/team; the leading class skips emails and URL paths. Scoped packages (@angular/core) match too, as GitHub pings them alike.
const mentionOf = (slug: string) => new RegExp(`(^|[^\\w/.:@])@${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi');

/** Drops the "@" from the bot's own handle outside code, so nothing quack posts pings it. An unterminated fence or span is prose, which fails safe. */
export function stripMentions(text: string, slug: string): string {
  const re = mentionOf(slug);
  return text.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, i) => (i % 2 ? part : part.replace(re, `$1${slug}`))).join('');
}

const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi;

/** The issue numbers a pull request body closes, by GitHub's closing keywords anywhere in the text. */
export const closedIssues = (body: string | undefined) => [...new Set([...String(body ?? '').matchAll(CLOSES)].map((m) => Number(m[1])))];
