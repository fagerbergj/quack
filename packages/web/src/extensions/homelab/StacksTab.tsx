import { useMemo, useState } from 'react';
import { ConfirmDialog } from '../../Dialog.tsx';
import { plural } from '../../format.ts';
import { Badge, Button, EmptyState, ListCard, SearchBar } from '../../ui/index.ts';
import type { HomelabStack } from './api.ts';
import { stateTone, useConfirmAction } from './formatters.tsx';

type PendingStackAction = {
  stack: HomelabStack;
  kind: 'deploy' | 'restart';
};

function matchesStack(stack: HomelabStack, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (stack.name.toLowerCase().includes(q) || stack.serverName.toLowerCase().includes(q)) return true;
  return stack.services.some((s) => s.service.toLowerCase().includes(q) || s.image.toLowerCase().includes(q));
}

function StackRow({ stack, showServer, busyKey, onInspect, onCheck, onConfirmAction }: {
  stack: HomelabStack;
  showServer: boolean;
  busyKey: string | null;
  onInspect: (stack: HomelabStack) => void;
  onCheck: (stack: HomelabStack) => void;
  onConfirmAction: (action: PendingStackAction) => void;
}) {
  const checking = busyKey === `check:${stack.id}`;
  const busy = busyKey !== null;

  return (
    <li className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-[14.5px] font-semibold text-ink">{stack.name}</span>
          <Badge tone={stateTone(stack.state)}>{stack.state}</Badge>
          <Badge tone="neutral">{plural(stack.services.length, 'service')}</Badge>
          {stack.updatesAvailable > 0 && (
            <Badge tone="info">{plural(stack.updatesAvailable, 'update')}</Badge>
          )}
          {showServer && <Badge tone="neutral">{stack.serverName}</Badge>}
        </div>
        {stack.status && <p className="m-0 truncate text-xs text-muted">{stack.status}</p>}
      </div>
      <div className="flex flex-none flex-wrap items-center gap-1.5">
        <Button size="sm" variant="secondary" onClick={() => onInspect(stack)}>Inspect</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => onCheck(stack)}>
          {checking ? 'Checking…' : 'Check'}
        </Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => onConfirmAction({ stack, kind: 'deploy' })}>
          Deploy
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => onConfirmAction({ stack, kind: 'restart' })}>
          Restart
        </Button>
      </div>
    </li>
  );
}

export function StacksTab({ stacks, showServer, busyKey, onInspect, onCheck, onDeploy, onRestart }: {
  stacks: readonly HomelabStack[];
  showServer: boolean;
  busyKey: string | null;
  onInspect: (stack: HomelabStack) => void;
  onCheck: (stack: HomelabStack) => void;
  onDeploy: (stack: HomelabStack) => Promise<void>;
  onRestart: (stack: HomelabStack) => Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const { pending, setPending, confirmBusy, executePending } = useConfirmAction<PendingStackAction>(
    (item) => (item.kind === 'deploy' ? onDeploy(item.stack) : onRestart(item.stack)),
  );
  const filtered = useMemo(() => stacks.filter((s) => matchesStack(s, query)), [stacks, query]);

  return (
    <div className="flex flex-col gap-3">
      <SearchBar
        label="Filter stacks"
        placeholder="Filter stacks, services, or images"
        value={query}
        onChange={setQuery}
        onClear={() => setQuery('')}
      />

      {filtered.length === 0 ? (
        <EmptyState
          title={stacks.length === 0 ? 'No stacks found' : 'No matching stacks'}
          detail={stacks.length === 0 ? 'Komodo did not report any Compose stacks on this server.' : 'Try another stack name, service, or image.'}
        />
      ) : (
        <ListCard aria-label="Homelab stacks">
          {filtered.map((stack) => (
            <StackRow
              key={stack.id}
              stack={stack}
              showServer={showServer}
              busyKey={busyKey}
              onInspect={onInspect}
              onCheck={onCheck}
              onConfirmAction={setPending}
            />
          ))}
        </ListCard>
      )}

      {pending && (
        <ConfirmDialog
          title={`${pending.kind === 'deploy' ? 'Deploy' : 'Restart'} ${pending.stack.name}?`}
          message={
            pending.kind === 'deploy'
              ? `Pull latest images and redeploy stack "${pending.stack.name}" on ${pending.stack.serverName}.`
              : `Restart all running services in stack "${pending.stack.name}" on ${pending.stack.serverName}.`
          }
          confirmLabel={pending.kind === 'deploy' ? 'Deploy stack' : 'Restart stack'}
          busy={confirmBusy}
          onConfirm={() => void executePending()}
          onCancel={() => { if (!confirmBusy) setPending(null); }}
        />
      )}
    </div>
  );
}
