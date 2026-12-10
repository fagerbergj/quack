import { createContext } from 'react';
import { startSession } from '../../api.ts';
import { modifyGmailLabels, trashGmail } from './api.ts';

export type A2uiDispatchFn = (name: string, context: Record<string, unknown>, opts?: { inlineError?: boolean }) => Promise<string>;

const SAFE_URL_RE = /^(?:https?:\/\/|#\/)/i;
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function requireGmailTarget(name: string, ctx: Record<string, unknown>) {
  const account = optStr(ctx.account);
  const threadId = optStr(ctx.threadId);
  const messageId = optStr(ctx.messageId);
  if (!account || (!threadId && !messageId)) throw new Error(`${name} requires account and threadId or messageId.`);
  return { account, threadId, messageId };
}

async function runGmailAction(name: 'gmail_archive' | 'gmail_mark_read' | 'gmail_trash', ctx: Record<string, unknown>): Promise<string> {
  const target = requireGmailTarget(name, ctx);
  if (name === 'gmail_trash') {
    await trashGmail(target);
    return `Moved to Trash in ${target.account}.`;
  }
  const label = name === 'gmail_archive' ? 'INBOX' : 'UNREAD';
  await modifyGmailLabels({ ...target, removeLabels: [label] });
  return name === 'gmail_archive' ? `Archived in ${target.account}.` : `Marked read in ${target.account}.`;
}

function runOpenUrl(ctx: Record<string, unknown>): string {
  const url = optStr(ctx.url);
  if (!url || !SAFE_URL_RE.test(url)) throw new Error('Blocked unsafe URL.');
  if (url.startsWith('#/')) location.hash = url;
  else window.open(url, '_blank', 'noopener,noreferrer');
  return 'Opened link.';
}

/** Executes one allowlisted A2UI dashboard action from a button or EmailRow control. */
export async function dispatchA2uiAction(name: string, ctx: Record<string, unknown>): Promise<string> {
  if (name === 'gmail_archive' || name === 'gmail_mark_read' || name === 'gmail_trash') {
    return runGmailAction(name, ctx);
  }
  if (name === 'open_url') return runOpenUrl(ctx);
  if (name === 'ask_quack') {
    const prompt = optStr(ctx.prompt);
    if (!prompt) throw new Error('ask_quack requires a prompt.');
    await startSession('home:main', 'quack', prompt);
    return 'Sent to Home.';
  }
  throw new Error(`Unsupported A2UI action "${name}".`);
}

export const A2uiActionContext = createContext<A2uiDispatchFn>(dispatchA2uiAction);
