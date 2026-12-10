import { A2uiSurface, type ReactCatalogComponent } from '@a2ui/react';
import { MessageProcessor, type ActionListener, type SurfaceModel } from '@a2ui/web_core';
import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { startSession, type SealedArtifact } from '../../api.ts';
import { SessionKeyContext } from '../../extension.ts';
import { Card } from '../../ui/index.ts';
import { quackA2uiCatalog } from './a2uiCatalog.tsx';
import { modifyGmailLabels, trashGmail } from './api.ts';

export type A2uiArtifactPayload = {
  title: string;
  surfaceId: string;
  messages: unknown[];
};

const SAFE_URL_RE = /^(?:https?:\/\/|#\/)/i;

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

const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

type A2uiAction = Parameters<ActionListener>[0];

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

async function dispatchA2uiAction(action: A2uiAction, sessionKey: string | undefined): Promise<string> {
  const ctx = (action.context ?? {}) as Record<string, unknown>;
  if (action.name === 'gmail_archive' || action.name === 'gmail_mark_read' || action.name === 'gmail_trash') {
    return runGmailAction(action.name, ctx);
  }
  if (action.name === 'open_url') return runOpenUrl(ctx);
  const prompt = action.name === 'ask_quack'
    ? optStr(ctx.prompt) ?? 'Follow up on this dashboard item.'
    : `Handle A2UI action "${action.name}" with context: ${JSON.stringify(ctx)}`;
  const targetKey = optStr(ctx.sessionKey) ?? sessionKey ?? 'home:main';
  const targetAgent = targetKey === 'briefing:daily' ? 'daily-briefing' : 'quack';
  await startSession(targetKey, targetAgent, prompt);
  return targetKey === 'home:main' ? 'Sent to Home.' : `Sent to ${targetKey}.`;
}

/** Renders a sealed A2UI v1.0 surface artifact using @a2ui/react mapped to Quack's design system. */
export function A2uiSurfaceCard({ artifact, headerAction }: { artifact: SealedArtifact; headerAction?: React.ReactNode }) {
  const sessionKey = useContext(SessionKeyContext);
  const [statusMsg, setStatusMsg] = useState('');
  const [actionError, setActionError] = useState('');

  const parsed = useMemo(() => parseA2uiArtifact(artifact), [artifact]);

  const handleAction = useCallback(async (action: A2uiAction) => {
    setActionError('');
    setStatusMsg('');
    try {
      setStatusMsg(await dispatchA2uiAction(action, sessionKey));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }, [sessionKey]);

  const built = useMemo(() => {
    if (!parsed) return { error: 'Could not render A2UI surface: invalid artifact payload.' as string | undefined };
    const errors: string[] = [];
    const processor = new MessageProcessor([quackA2uiCatalog], handleAction, {
      reportErrorsOnly: true,
      errorHandler: (e) => {
        const msg = (e as { error?: { message?: string } }).error?.message;
        if (msg) errors.push(msg);
      },
    });
    try {
      processor.processMessages(parsed.messages as never);
      const surface = (processor.model.getSurface(parsed.surfaceId) ?? Array.from(processor.model.surfacesMap.values())[0]) as SurfaceModel<ReactCatalogComponent> | undefined;
      if (!surface) return { processor, error: errors[0] ?? 'Could not render A2UI surface: no surface created.' };
      return { processor, surface, error: undefined as string | undefined };
    } catch (err) {
      return { processor, error: err instanceof Error ? err.message : String(err) };
    }
  }, [parsed, handleAction]);

  useEffect(() => () => built.processor?.dispose(), [built.processor]);

  if (built.error || !built.surface || !parsed) {
    return (
      <Card>
        <p role="alert" className="m-0 text-sm text-danger">{built.error ?? 'Could not render A2UI surface.'}</p>
      </Card>
    );
  }

  return (
    <Card className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
        <div className="min-w-0">
          <h2 className="m-0 truncate text-[15px] font-semibold text-ink">{parsed.title}</h2>
          <p className="m-0 text-xs text-muted">
            Updated {new Date(artifact.sealedAt).toLocaleString()} · v{artifact.version}
          </p>
        </div>
        {headerAction}
      </div>
      {statusMsg && <p role="status" className="m-0 rounded-lg bg-success-bg/50 px-3 py-1.5 text-xs text-success">{statusMsg}</p>}
      {actionError && <p role="alert" className="m-0 text-xs text-danger">{actionError}</p>}
      <div className="min-w-0">
        <A2uiSurface surface={built.surface} />
      </div>
    </Card>
  );
}
