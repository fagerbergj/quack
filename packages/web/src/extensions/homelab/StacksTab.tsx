import { useMemo, useState } from 'react';
import { ConfirmDialog } from '../../Dialog.tsx';
import { plural } from '../../format.ts';
import { StatusMark } from '../../StatusIcon.tsx';
import { ActionMenu, Badge, EmptyState, IconTile, ListCard, MenuDivider, MenuItem, SearchBar } from '../../ui/index.ts';
import type { HomelabStack } from './api.ts';
import { LayersIcon, stateTone, useConfirmAction } from './formatters.tsx';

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
  const running = stack.state.toLowerCase() === 'running';
  const tileTone = stack.updatesAvailable > 0 ? 'info' : stateTone(stack.state);
  const subtitle = stackSubtitle(stack);
  const metaTitle = showServer ? `${stack.serverName} — ${stack.status || stack.state}` : (stack.status || stack.state);

  return (
    <li className="flex items-center gap-1 pr-2 transition-colors hover:bg-soft/70 sm:pr-3">
      <button
        type="button"
        onClick={() => onInspect(stack)}
        title={metaTitle}
        className="focus-ring flex min-h-14 min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent py-2.5 pr-2 pl-3 text-left text-ink sm:pl-4"
      >
        <IconTile tone={tileTone}>
          <LayersIcon />
        </IconTile>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[15px] font-semibold text-ink">{stack.name}</span>
          <span className="truncate text-[13px] text-muted">{subtitle}</span>
        </span>
        <span className="flex flex-none items-center gap-2 text-xs tabular-nums">
          {stack.updatesAvailable > 0 ? (
            <Badge tone="info">{plural(stack.updatesAvailable, 'update')}</Badge>
          ) : !running ? (
            <Badge tone={stateTone(stack.state)}>{stack.state}</Badge>
          ) : (
            <>
              <span className="hidden text-muted sm:inline">{plural(stack.services.length, 'service')}</span>
              <StatusMark mark="ok" label="Running" />
            </>
          )}
        </span>
      </button>

      <ActionMenu label={`Actions for ${stack.name}`}>
        <MenuItem onSelect={() => onInspect(stack)}>Inspect &amp; edit</MenuItem>
        <MenuItem disabled={busy} onSelect={() => onCheck(stack)}>
          {checking ? 'Checking…' : 'Check updates'}
        </MenuItem>
        <MenuDivider />
        <MenuItem disabled={busy} onSelect={() => onConfirmAction({ stack, kind: 'deploy' })}>Deploy</MenuItem>
        <MenuItem disabled={busy} onSelect={() => onConfirmAction({ stack, kind: 'restart' })}>Restart</MenuItem>
      </ActionMenu>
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
