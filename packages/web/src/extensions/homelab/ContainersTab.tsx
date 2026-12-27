import { useMemo, useState } from 'react';
import { ConfirmDialog } from '../../Dialog.tsx';
import { StatusMark } from '../../StatusIcon.tsx';
import { ActionMenu, Badge, EmptyState, IconTile, ListCard, MenuDivider, MenuItem, SearchBar, Segmented } from '../../ui/index.ts';
import type { ContainerAction, HomelabContainer } from './api.ts';
import { BoxIcon, shortMem, stateTone, useConfirmAction } from './formatters.tsx';

type StateFilter = 'all' | 'running' | 'stopped';
type PendingContainerAction = {
  container: HomelabContainer;
  action: ContainerAction;
};

const ACTION_LABELS: Record<ContainerAction, { verb: string; confirm: string }> = {
  start: { verb: 'Start', confirm: 'Start container' },
  stop: { verb: 'Stop', confirm: 'Stop container' },
  restart: { verb: 'Restart', confirm: 'Restart container' },
};

const STATE_OPTIONS = [
  ['all', 'All'],
  ['running', 'Running'],
  ['stopped', 'Stopped'],
] as const;

const projectOf = (c: HomelabContainer): string | undefined => c.composeProject ?? c.project;

const formatCpu = (v?: number | string): string | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? `${v.toFixed(1)}%` : undefined;
  return v?.trim() || undefined;
};

function matchesContainer(container: HomelabContainer, query: string, filter: StateFilter): boolean {
  const running = container.state.toLowerCase() === 'running';
  if (filter === 'running' && !running) return false;
  if (filter === 'stopped' && running) return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const project = projectOf(container);
  return (
    container.name.toLowerCase().includes(q)
    || (project?.toLowerCase().includes(q) ?? false)
    || container.image.toLowerCase().includes(q)
    || container.serverName.toLowerCase().includes(q)
  );
}

function ContainerRow({ container, busy, onOpenLogs, onConfirmAction }: {
  container: HomelabContainer;
  busy: boolean;
  onOpenLogs: (container: HomelabContainer) => void;
  onConfirmAction: (pending: PendingContainerAction) => void;
}) {
  const running = container.state.toLowerCase() === 'running';
  const unhealthy = container.health === 'unhealthy';
  const toggleAction: ContainerAction = running ? 'stop' : 'start';
  const project = projectOf(container);
  const cpu = formatCpu(container.cpuPerc);
  const mem = shortMem(container.memUsage);
  const tone = stateTone(container.state, container.health);

  return (
    <li className="flex items-center gap-1 pr-2 transition-colors hover:bg-soft/70 sm:pr-3">
      <button
        type="button"
        onClick={() => onOpenLogs(container)}
        title={container.status || container.image}
        className="focus-ring flex min-h-14 min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent py-2.5 pr-2 pl-3 text-left text-ink sm:pl-4"
      >
        <IconTile tone={tone}>
          <BoxIcon />
        </IconTile>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-[14.5px] font-semibold text-ink">{container.name}</span>
            {project && project !== container.name && (
              <span className="hidden truncate text-xs text-muted sm:inline">{project}</span>
            )}
          </span>
          <span className="truncate font-mono text-[12px] text-muted">{container.image}</span>
        </span>
        <span className="flex flex-none items-center gap-2.5 text-xs tabular-nums">
          {unhealthy || !running ? (
            <Badge tone={tone}>{unhealthy ? 'unhealthy' : container.state}</Badge>
          ) : (
            <>
              {cpu && <span className="hidden w-12 text-right text-muted sm:inline-block">{cpu}</span>}
              {mem && <span className="hidden w-18 text-right text-ink-2 md:inline-block">{mem}</span>}
              <StatusMark mark="ok" label={container.health === 'healthy' ? 'Healthy' : 'Running'} />
            </>
          )}
        </span>
      </button>

      <ActionMenu label={`Actions for ${container.name}`}>
        <MenuItem onSelect={() => onOpenLogs(container)}>View logs</MenuItem>
        <MenuDivider />
        <MenuItem disabled={busy} onSelect={() => onConfirmAction({ container, action: 'restart' })}>Restart</MenuItem>
        <MenuItem
          disabled={busy}
          tone={running ? 'danger' : 'default'}
          onSelect={() => onConfirmAction({ container, action: toggleAction })}
        >
          {ACTION_LABELS[toggleAction].verb}
        </MenuItem>
      </ActionMenu>
    </li>
  );
}

export function ContainersTab({ containers, busyKey, onOpenLogs, onContainerAction }: {
  containers: readonly HomelabContainer[];
  busyKey: string | null;
  onOpenLogs: (container: HomelabContainer) => void;
  onContainerAction: (container: HomelabContainer, action: ContainerAction) => Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StateFilter>('all');
  const { pending, setPending, confirmBusy, executePending } = useConfirmAction<PendingContainerAction>(
    (item) => onContainerAction(item.container, item.action),
  );
  const filtered = useMemo(() => containers.filter((c) => matchesContainer(c, query, filter)), [containers, query, filter]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <SearchBar
          label="Filter containers"
          placeholder="Filter containers, stacks, or images"
          value={query}
          onChange={setQuery}
          onClear={() => setQuery('')}
          className="flex-1"
        />
        <Segmented label="Container state" value={filter} options={STATE_OPTIONS} onChange={setFilter} />
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          title={containers.length === 0 ? 'No containers found' : 'No matching containers'}
          detail={containers.length === 0 ? 'No Docker containers were reported by Komodo.' : 'Try another container name, stack, or image.'}
        />
      ) : (
        <ListCard aria-label="Homelab containers">
          {filtered.map((container) => (
            <ContainerRow
              key={`${container.serverId}:${container.id}`}
              container={container}
              busy={busyKey !== null}
              onOpenLogs={onOpenLogs}
              onConfirmAction={setPending}
            />
          ))}
        </ListCard>
      )}

      {pending && (
        <ConfirmDialog
          title={`${ACTION_LABELS[pending.action].verb} ${pending.container.name}?`}
          message={`Run "${pending.action}" on container "${pending.container.name}" (${pending.container.serverName}).`}
          confirmLabel={ACTION_LABELS[pending.action].confirm}
          danger={pending.action === 'stop'}
          busy={confirmBusy}
          onConfirm={() => void executePending()}
          onCancel={() => { if (!confirmBusy) setPending(null); }}
        />
      )}
    </div>
  );
}
