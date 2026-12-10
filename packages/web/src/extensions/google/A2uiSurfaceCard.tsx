import { A2uiSurface, type ReactCatalogComponent } from '@a2ui/react';
import { MessageProcessor, type ActionListener, type SurfaceModel } from '@a2ui/web_core';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { SealedArtifact } from '../../api.ts';
import { Card } from '../../ui/index.ts';
import { A2uiActionContext, dispatchA2uiAction } from './a2uiActions.ts';
import { quackA2uiCatalog, quackDashboardCatalog } from './a2uiCatalog.tsx';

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

type A2uiAction = Parameters<ActionListener>[0];

/** Renders a sealed A2UI v1.0 surface artifact using @a2ui/react mapped to Quack's design system. */
export function A2uiSurfaceCard({
  artifact,
  headerAction,
  bare = false,
}: {
  artifact: SealedArtifact;
  headerAction?: ReactNode;
  bare?: boolean;
}) {
  const [statusMsg, setStatusMsg] = useState('');
  const [actionError, setActionError] = useState('');

  const parsed = useMemo(() => parseA2uiArtifact(artifact), [artifact]);

  const runAction = useCallback(async (name: string, context: Record<string, unknown>, opts?: { inlineError?: boolean }) => {
    setActionError('');
    setStatusMsg('');
    try {
      const msg = await dispatchA2uiAction(name, context);
      setStatusMsg(msg);
      return msg;
    } catch (err) {
      if (!opts?.inlineError) setActionError(err instanceof Error ? err.message : String(err));
      throw err;
    }
  }, []);

  const handleAction = useCallback(async (action: A2uiAction) => {
    try {
      await runAction(action.name, (action.context ?? {}) as Record<string, unknown>);
    } catch {
      // Action error is already surfaced in `actionError`.
    }
  }, [runAction]);

  const built = useMemo(() => {
    if (!parsed) return { error: 'Could not render A2UI surface: invalid artifact payload.' as string | undefined };
    const errors: string[] = [];
    const processor = new MessageProcessor([quackDashboardCatalog, quackA2uiCatalog], handleAction, {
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

  const header = (
    <div className={bare ? 'flex flex-wrap items-baseline justify-between gap-2 px-1' : 'flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5'}>
      <div className="min-w-0">
        <h2 className="m-0 truncate text-[16px] font-semibold tracking-[-0.015em] text-ink">{parsed.title}</h2>
        <p className="m-0 text-xs text-muted">
          Updated {new Date(artifact.sealedAt).toLocaleString()} · v{artifact.version}
        </p>
      </div>
      {headerAction}
    </div>
  );

  const body = (
    <A2uiActionContext value={runAction}>
      {header}
      {statusMsg && <p role="status" className="m-0 rounded-lg bg-success-bg/60 px-3 py-1.5 text-xs text-success">{statusMsg}</p>}
      {actionError && <p role="alert" className="m-0 text-xs text-danger">{actionError}</p>}
      <div className="min-w-0">
        <A2uiSurface surface={built.surface} />
      </div>
    </A2uiActionContext>
  );

  if (bare) return <div className="flex flex-col gap-3">{body}</div>;
  return <Card className="flex flex-col gap-3.5">{body}</Card>;
}
