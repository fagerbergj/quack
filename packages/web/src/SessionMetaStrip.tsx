import { Fragment, useEffect, useId, useRef, useState, type MouseEvent, type SubmitEvent } from 'react';
import type { SessionDeliverable, SessionLabel, SessionLabelSuggestion, SessionMetadataPatch } from './api.ts';
import { errMsg } from './format.ts';
import { formatDeliverableRef, isDeliverableResolved, normalizeLabelPath, safeHttpUrl } from './sessionTree.ts';
import { Button } from './ui/index.ts';
import { useMenu } from './useMenu.ts';

type MetaState = {
  labels: SessionLabel[];
  dismissedLabels: string[];
  labelSuggestions: SessionLabelSuggestion[];
};

const metaSignature = (m: MetaState): string => JSON.stringify([m.labels, m.dismissedLabels, m.labelSuggestions]);

function applyPatchToState(cur: MetaState, patch: SessionMetadataPatch): MetaState {
  const labels = patch.labels === undefined
    ? cur.labels
    : (patch.labels ?? []).map((item) => (typeof item === 'string' ? { path: item, source: 'user' as const, locked: true } : item));
  const dismissedLabels = patch.dismissedLabels === undefined ? cur.dismissedLabels : (patch.dismissedLabels ?? []);
  const labelSuggestions = patch.labelSuggestions === undefined ? cur.labelSuggestions : (patch.labelSuggestions ?? []);
  return { labels, dismissedLabels, labelSuggestions };
}

function useOptimisticMeta(
  server: MetaState,
  onPatch: (patch: SessionMetadataPatch) => Promise<unknown>,
  onError?: (msg: string) => void,
) {
  const [working, setWorking] = useState<MetaState>(server);
  const stateRef = useRef<MetaState>(server);
  const serverRef = useRef<MetaState>(server);
  const propSig = metaSignature(server);
  const lastPropSigRef = useRef(propSig);
  const pendingRef = useRef(0);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    serverRef.current = server;
    if (propSig === lastPropSigRef.current) return;
    lastPropSigRef.current = propSig;
    if (pendingRef.current === 0) {
      stateRef.current = server;
      setWorking(server);
    }
  }, [propSig, server]);

  const mutate = (build: (cur: MetaState) => SessionMetadataPatch | null) => {
    const patch = build(stateRef.current);
    if (!patch) return;
    const next = applyPatchToState(stateRef.current, patch);
    stateRef.current = next;
    setWorking(next);
    pendingRef.current += 1;
    queueRef.current = queueRef.current
      .catch(() => undefined)
      .then(() => onPatch(patch))
      .then(
        () => {
          pendingRef.current -= 1;
          const latestSig = metaSignature(serverRef.current);
          if (pendingRef.current === 0 && latestSig !== lastPropSigRef.current) {
            lastPropSigRef.current = latestSig;
            stateRef.current = serverRef.current;
            setWorking(serverRef.current);
          }
        },
        (err) => {
          pendingRef.current -= 1;
          onError?.(errMsg(err));
          if (pendingRef.current === 0) {
            stateRef.current = serverRef.current;
            setWorking(serverRef.current);
          }
        },
      );
  };

  return { working, mutate };
}

function deliverableTone(d: SessionDeliverable): string {
  if (d.status === 'merged') return 'bg-merged-bg text-merged';
  if (isDeliverableResolved(d)) return 'bg-accent-soft text-accent-ink';
  return 'bg-soft text-ink-2';
}

function DeliverablePill({ item }: { item: SessionDeliverable }) {
  const done = isDeliverableResolved(item);
  const href = safeHttpUrl(item.url);
  const statusText = item.status ?? (done ? 'delivered' : 'open');
  const text = `${done ? '✓' : '○'} ${formatDeliverableRef(item)} ${statusText}`;
  const cls = `inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[11.5px] leading-tight no-underline ${deliverableTone(item)}`;
  if (href) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className={`${cls} hover:underline`}>
        {text}
      </a>
    );
  }
  return <span className={cls}>{text}</span>;
}

function LabelBreadcrumbs({ labels }: { labels: SessionLabel[] }) {
  if (!labels.length) {
    return <span className="rounded-md bg-soft px-2 py-0.5 text-[11.5px] font-medium text-muted">Untagged</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-[12px] font-medium text-ink-2">
      {labels.map((item, idx) => {
        const segs = item.path.split('/');
        return (
          <Fragment key={item.path}>
            {idx > 0 && <span aria-hidden="true" className="text-muted">+</span>}
            <a
              href={`#/sessions?label=${encodeURIComponent(item.path)}`}
              className="focus-ring inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-ink-2 no-underline transition hover:bg-soft hover:text-ink"
            >
              {segs.map((seg, i) => (
                <Fragment key={`${item.path}-${i}`}>
                  {i > 0 && <>{' '}<span className="text-muted">/</span>{' '}</>}
                  <span>{seg}</span>
                </Fragment>
              ))}
            </a>
          </Fragment>
        );
      })}
    </span>
  );
}

function addLabelPatch(labels: SessionLabel[], dismissed: string[], path: string): SessionMetadataPatch {
  const nextLabels: SessionLabel[] = labels.some((l) => l.path === path)
    ? labels.map((l) => (l.path === path ? { path, source: 'user' as const, locked: true } : l))
    : [...labels, { path, source: 'user' as const, locked: true }];
  const nextDismissed = dismissed.filter((d) => d !== path);
  return {
    labels: nextLabels,
    ...(nextDismissed.length !== dismissed.length && { dismissedLabels: nextDismissed.length ? nextDismissed : null }),
  };
}

function removeLabelPatch(labels: SessionLabel[], dismissed: string[], path: string): SessionMetadataPatch {
  const target = labels.find((l) => l.path === path);
  const nextLabels = labels.filter((l) => l.path !== path);
  const shouldDismiss = target?.source === 'rule' || target?.source === 'model';
  const nextDismissed = shouldDismiss && !dismissed.includes(path) ? [...dismissed, path] : dismissed;
  return {
    labels: nextLabels,
    ...(nextDismissed !== dismissed && { dismissedLabels: nextDismissed }),
  };
}

const blockClick = (e: MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
};

function LabelPopover({
  applied,
  knownLabels,
  onToggle,
  onAdd,
}: {
  applied: SessionLabel[];
  knownLabels: string[];
  onToggle: (path: string) => void;
  onAdd: (path: string) => void;
}) {
  const menu = useMenu();
  const panelId = useId();
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState('');

  const appliedPaths = new Set(applied.map((l) => l.path));
  const choices = [...new Set([...applied.map((l) => l.path), ...knownLabels])].sort((a, b) => a.localeCompare(b));

  const submitCustom = (e: SubmitEvent) => {
    e.preventDefault();
    const path = normalizeLabelPath(draft);
    if (!path) {
      setInvalid('Use lowercase letters, numbers, -, _, ., and / (e.g. quack/prs).');
      return;
    }
    setInvalid('');
    setDraft('');
    onAdd(path);
  };

  return (
    <div ref={menu.root} className="relative inline-flex">
      <button
        ref={menu.button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={menu.open}
        aria-controls={panelId}
        onClick={menu.toggle}
        className="focus-ring cursor-pointer rounded-md border-0 bg-soft px-2 py-0.5 text-[11.5px] font-medium text-ink-2 transition hover:bg-line hover:text-ink"
      >
        + label
      </button>
      {menu.open && (
        <>
          <div
            data-testid="label-popover-backdrop"
            aria-hidden="true"
            className="fixed inset-0 z-40"
            onPointerDown={blockClick}
            onMouseDown={blockClick}
            onClick={(e) => { blockClick(e); menu.close(false); }}
          />
          <section
            id={panelId}
            role="dialog"
            aria-label="Edit labels"
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); menu.close(); } }}
            className="absolute top-full left-0 z-50 mt-1.5 w-64 max-w-[85vw] rounded-xl border border-line-strong bg-surface p-2.5 shadow-float"
          >
            <p className="m-0 mb-1.5 px-1 text-[10.5px] font-semibold tracking-[.06em] text-muted uppercase">Labels</p>
            {choices.length > 0 && (
              <div className="mb-2 flex max-h-44 flex-col gap-0.5 overflow-y-auto">
                {choices.map((path) => {
                  const on = appliedPaths.has(path);
                  return (
                    <button
                      key={path}
                      type="button"
                      aria-pressed={on}
                      onClick={() => onToggle(path)}
                      className={`focus-ring flex w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left font-mono text-xs transition hover:bg-soft ${on ? 'font-semibold text-ink' : 'text-ink-2'}`}
                    >
                      <span aria-hidden="true" className="w-3.5 text-center text-accent-ink">{on ? '✓' : ''}</span>
                      <span className="min-w-0 flex-1 truncate">{path}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <form onSubmit={submitCustom} className="flex items-center gap-1.5 border-t border-line pt-2">
              <input
                type="text"
                aria-label="New label path"
                value={draft}
                onChange={(e) => { setDraft(e.target.value); if (invalid) setInvalid(''); }}
                placeholder="scope/sub"
                className="focus-ring h-8 min-w-0 flex-1 rounded-lg border border-line bg-soft px-2 font-mono text-xs text-ink outline-none placeholder:text-muted"
              />
              <Button type="submit" variant="secondary" size="sm" disabled={!draft.trim()}>Add</Button>
            </form>
            {invalid && <p role="alert" className="m-0 mt-1.5 text-[11px] text-danger">{invalid}</p>}
          </section>
        </>
      )}
    </div>
  );
}

function SuggestionCards({
  suggestions,
  onAccept,
  onDismiss,
}: {
  suggestions: SessionLabelSuggestion[];
  onAccept: (s: SessionLabelSuggestion) => void;
  onDismiss: (s: SessionLabelSuggestion) => void;
}) {
  if (!suggestions.length) return null;
  return (
    <div className="flex flex-col gap-2 px-4 pt-3 sm:px-5">
      {suggestions.map((s) => (
        <div key={s.path} className="mx-auto flex w-full max-w-[860px] flex-col gap-1.5 rounded-xl border border-dashed border-line-strong bg-soft/70 px-3.5 py-2.5">
          <div className="text-[13px] font-semibold text-ink">
            AI suggestion: <span className="font-mono font-medium">+ {s.path}</span>
          </div>
          <p className="m-0 text-xs text-muted">{s.reason}</p>
          <div className="mt-0.5 flex items-center gap-2">
            <Button variant="primary" size="sm" onClick={() => onAccept(s)}>Accept</Button>
            <Button variant="ghost" size="sm" onClick={() => onDismiss(s)}>Dismiss</Button>
          </div>
        </div>
      ))}
    </div>
  );
}

/** Session header metadata strip (label breadcrumbs, + label popover, deliverables, provenance) and opt-in AI suggestion strip with serialized optimistic updates. */
export function SessionMetaBanners({
  labels = [],
  expectedDeliverables = [],
  dismissedLabels = [],
  labelSuggestions = [],
  knownLabels,
  onPatch,
  onError,
}: {
  labels?: SessionLabel[];
  expectedDeliverables?: SessionDeliverable[];
  dismissedLabels?: string[];
  labelSuggestions?: SessionLabelSuggestion[];
  knownLabels: string[];
  onPatch: (patch: SessionMetadataPatch) => Promise<unknown>;
  onError?: (msg: string) => void;
}) {
  const { working, mutate } = useOptimisticMeta({ labels, dismissedLabels, labelSuggestions }, onPatch, onError);
  const rules = [...new Set(working.labels.filter((l) => l.source === 'rule').map((l) => l.rule?.trim() || 'deterministic rules'))];

  const handleToggle = (path: string) =>
    mutate((cur) => (cur.labels.some((l) => l.path === path)
      ? removeLabelPatch(cur.labels, cur.dismissedLabels, path)
      : addLabelPatch(cur.labels, cur.dismissedLabels, path)));

  const handleAdd = (path: string) =>
    mutate((cur) => addLabelPatch(cur.labels, cur.dismissedLabels, path));

  const handleAccept = (s: SessionLabelSuggestion) =>
    mutate((cur) => {
      const remaining = cur.labelSuggestions.filter((item) => item.path !== s.path);
      return {
        ...addLabelPatch(cur.labels, cur.dismissedLabels, s.path),
        labelSuggestions: remaining.length ? remaining : null,
      };
    });

  const handleDismiss = (s: SessionLabelSuggestion) =>
    mutate((cur) => {
      const remaining = cur.labelSuggestions.filter((item) => item.path !== s.path);
      const nextDismissed = cur.dismissedLabels.includes(s.path) ? cur.dismissedLabels : [...cur.dismissedLabels, s.path];
      return {
        labelSuggestions: remaining.length ? remaining : null,
        dismissedLabels: nextDismissed,
      };
    });

  return (
    <>
      <div className="flex flex-col gap-1.5 border-b border-line bg-canvas/50 px-3 py-2 lg:px-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <LabelBreadcrumbs labels={working.labels} />
          <LabelPopover applied={working.labels} knownLabels={knownLabels} onToggle={handleToggle} onAdd={handleAdd} />
        </div>
        {expectedDeliverables.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {expectedDeliverables.map((d, i) => <DeliverablePill key={`${d.kind}-${d.ref ?? i}`} item={d} />)}
          </div>
        )}
        {rules.length > 0 && (
          <p className="m-0 text-[11.5px] leading-snug text-muted">Auto-labeled via {rules.join(', ')}</p>
        )}
      </div>
      <SuggestionCards suggestions={working.labelSuggestions} onAccept={handleAccept} onDismiss={handleDismiss} />
    </>
  );
}
