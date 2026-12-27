import { useMemo, useState } from 'react';
import { ConfirmDialog } from '../../Dialog.tsx';
import { Badge, Button, EmptyState, ListCard, SearchBar } from '../../ui/index.ts';
import type { ContainerAction, HomelabContainer } from './api.ts';
import { stateTone, useConfirmAction } from './formatters.tsx';

type PendingContainerAction = {
  container: HomelabContainer;
  action: ContainerAction;
};

const ACTION_LABELS: Record<ContainerAction, { verb: string; confirm: string }> = {
  start: { verb: 'Start', confirm: 'Start container' },
  stop: { verb: 'Stop', confirm: 'Stop container' },
  restart: { verb: 'Restart', confirm: 'Restart container' },
};

const projectOf = (c: HomelabContainer): string | undefined => c.composeProject ?? c.project;

const formatCpu = (v?: number | string): string | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? `${v.toFixed(1)}%` : undefined;
  return v?.trim() || undefined;
};

function matchesContainer(container: HomelabContainer, query: string): boolean {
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
  const toggleAction: ContainerAction = running ? 'stop' : 'start';
  const project = projectOf(container);
  const cpu = formatCpu(container.cpuPerc);

  return (
    <li className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-[14.5px] font-semibold text-ink">{container.name}</span>
          {project && <Badge tone="neutral">{project}</Badge>}
          <Badge tone={stateTone(container.state)}>{container.state}</Badge>
          {container.health && <Badge tone={stateTone(container.health)}>{container.health}</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <code className="max-w-full truncate font-mono text-[11.5px] text-ink-2">{container.image}</code>
          {cpu && <Badge tone="neutral">{`CPU ${cpu}`}</Badge>}
          {container.memUsage && <Badge tone="neutral">{`MEM ${container.memUsage}`}</Badge>}
        </div>
      </div>
      <div className="flex flex-none flex-wrap items-center gap-1.5">
        <Button size="sm" variant="secondary" onClick={() => onOpenLogs(container)}>Logs</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => onConfirmAction({ container, action: 'restart' })}>
          Restart
        </Button>
        <Button
          size="sm"
          variant={running ? 'danger' : 'secondary'}
          disabled={busy}
          onClick={() => onConfirmAction({ container, action: toggleAction })}
        >
          {ACTION_LABELS[toggleAction].verb}
        </Button>
      </div>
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
  const { pending, setPending, confirmBusy, executePending } = useConfirmAction<PendingContainerAction>(
    (item) => onContainerAction(item.container, item.action),
  );
  const filtered = useMemo(() => containers.filter((c) => matchesContainer(c, query)), [containers, query]);

  return (
    <div className="flex flex-col gap-3">
      <SearchBar
        label="Filter containers"
        placeholder="Filter containers, projects, or images"
        value={query}
        onChange={setQuery}
        onClear={() => setQuery('')}
      />

      {filtered.length === 0 ? (
        <EmptyState
          title={containers.length === 0 ? 'No containers found' : 'No matching containers'}
          detail={containers.length === 0 ? 'No Docker containers were reported by Komodo.' : 'Try another container name, project, or image.'}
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
