import { useMemo, useState } from 'react';
import { ConfirmDialog } from '../../Dialog.tsx';
import { plural } from '../../format.ts';
import { StatusMark, type Mark } from '../../StatusIcon.tsx';
import { Badge, EmptyState, ListCard, MenuDivider, MenuItem, SearchBar } from '../../ui/index.ts';
import type { HomelabStack } from './api.ts';
import { HomelabListRow, LayersIcon, stateTone, useConfirmAction, WARN_STATES } from './formatters.tsx';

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

function stackSubtitle(stack: HomelabStack): string {
  if (stack.services.length === 0) return stack.status || 'No services';
  if (stack.services.length === 1) return stack.services[0]!.image || stack.services[0]!.service;
  const names = stack.services.map((s) => s.service).filter(Boolean);
  return names.length <= 5 ? names.join(', ') : `${names.slice(0, 5).join(', ')} +${names.length - 5}`;
}

function stackMark(state: string): { mark: Mark; label: string } {
  const s = state.trim().toLowerCase();
  if (s === 'running') return { mark: 'ok', label: 'Running' };
  if (s === 'stopped' || s === 'down' || s === 'paused' || s === 'created') return { mark: 'draft', label: state };
  if (WARN_STATES.has(s)) return { mark: 'need', label: state };
  return { mark: 'bad', label: state };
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
  const tileTone = stack.updatesAvailable > 0 ? 'info' : stateTone(stack.state);
  const subtitle = stackSubtitle(stack);
  const status = stackMark(stack.state);
  const metaTitle = [
    showServer ? stack.serverName : '',
    plural(stack.services.length, 'service'),
    stack.status || stack.state,
  ].filter(Boolean).join(', ');

  return (
    <HomelabListRow
      tone={tileTone}
      icon={<LayersIcon />}
      title={stack.name}
      subtitle={subtitle}
      tooltip={metaTitle}
      onOpen={() => onInspect(stack)}
      menuLabel={`Actions for ${stack.name}`}
      trailing={stack.updatesAvailable > 0
        ? <Badge tone="info">{plural(stack.updatesAvailable, 'update')}</Badge>
        : <StatusMark mark={status.mark} label={status.label} />}
      menu={(
        <>
          <MenuItem onSelect={() => onInspect(stack)}>Inspect &amp; edit</MenuItem>
          <MenuItem disabled={busy} onSelect={() => onCheck(stack)}>
            {checking ? 'Checking…' : 'Check updates'}
          </MenuItem>
          <MenuDivider />
          <MenuItem disabled={busy} onSelect={() => onConfirmAction({ stack, kind: 'deploy' })}>Deploy</MenuItem>
          <MenuItem disabled={busy} onSelect={() => onConfirmAction({ stack, kind: 'restart' })}>Restart</MenuItem>
        </>
      )}
    />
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
