import { useMemo, useState } from 'react';
import { ConfirmDialog } from '../../Dialog.tsx';
import { StatusMark, type Mark } from '../../StatusIcon.tsx';
import { EmptyState, ListCard, MenuDivider, MenuItem, SearchBar, Section, Segmented } from '../../ui/index.ts';
import type { ContainerAction, HomelabContainer } from './api.ts';
import { BoxIcon, HomelabListRow, shortMem, stateTone, useConfirmAction } from './formatters.tsx';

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

const projectOf = (c: HomelabContainer): string => c.composeProject?.trim() || c.project?.trim() || 'Standalone';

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
    || project.toLowerCase().includes(q)
    || container.image.toLowerCase().includes(q)
    || container.serverName.toLowerCase().includes(q)
  );
}

function groupByProject(containers: readonly HomelabContainer[]): Array<[string, HomelabContainer[]]> {
  const map = new Map<string, HomelabContainer[]>();
  for (const c of containers) {
    const key = projectOf(c);
    const list = map.get(key);
    if (list) list.push(c);
    else map.set(key, [c]);
  }
  return [...map.entries()].sort(([a], [b]) => {
    if (a === 'Standalone') return 1;
    if (b === 'Standalone') return -1;
    return a.localeCompare(b);
  });
}

function containerMark(container: HomelabContainer): { mark: Mark; label: string } {
  if (container.health === 'unhealthy') return { mark: 'bad', label: 'Unhealthy' };
  const s = container.state.toLowerCase();
  if (s === 'running') return { mark: 'ok', label: container.health === 'healthy' ? 'Healthy' : 'Running' };
  if (s === 'exited' || s === 'stopped' || s === 'created' || s === 'paused') return { mark: 'draft', label: container.state };
  return { mark: 'bad', label: container.state };
}

function ContainerRow({ container, busy, onOpenLogs, onConfirmAction }: {
  container: HomelabContainer;
  busy: boolean;
  onOpenLogs: (container: HomelabContainer) => void;
  onConfirmAction: (pending: PendingContainerAction) => void;
}) {
  const running = container.state.toLowerCase() === 'running';
  const toggleAction: ContainerAction = running ? 'stop' : 'start';
  const cpu = formatCpu(container.cpuPerc);
  const mem = shortMem(container.memUsage);
  const tone = stateTone(container.state, container.health);
  const status = containerMark(container);
  const detailsTitle = [
    container.status || container.state,
    cpu ? `CPU ${cpu}` : '',
    mem ? `RAM ${mem}` : '',
  ].filter(Boolean).join(', ');

  return (
    <HomelabListRow
      tone={tone}
      icon={<BoxIcon />}
      title={container.name}
      subtitle={container.image}
      monoSubtitle
      tooltip={detailsTitle}
      onOpen={() => onOpenLogs(container)}
      menuLabel={`Actions for ${container.name}`}
      trailing={(
        <>
          {running && cpu && <span className="hidden w-12 text-right text-muted sm:inline-block">{cpu}</span>}
          {running && mem && <span className="hidden w-18 text-right text-muted sm:inline-block">{mem}</span>}
          <StatusMark mark={status.mark} label={status.label} />
        </>
      )}
      menu={(
        <>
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
        </>
      )}
    />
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
  const groups = useMemo(() => groupByProject(filtered), [filtered]);

  return (
    <div className="flex flex-col gap-4">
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

      {groups.length === 0 ? (
        <EmptyState
          title={containers.length === 0 ? 'No containers found' : 'No matching containers'}
          detail={containers.length === 0 ? 'No Docker containers were reported by Komodo.' : 'Try another container name, stack, or image.'}
        />
      ) : (
        <div className="flex flex-col gap-5">
          {groups.map(([project, items]) => (
            <Section key={project} title={project}>
              <ListCard aria-label={`${project} containers`}>
                {items.map((container) => (
                  <ContainerRow
                    key={`${container.serverId}:${container.id}`}
                    container={container}
                    busy={busyKey !== null}
                    onOpenLogs={onOpenLogs}
                    onConfirmAction={setPending}
                  />
                ))}
              </ListCard>
            </Section>
          ))}
        </div>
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
