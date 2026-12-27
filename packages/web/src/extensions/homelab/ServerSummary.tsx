import { plural } from '../../format.ts';
import { Badge, Card, StatusStrip } from '../../ui/index.ts';
import type { HomelabCounts, HomelabServer } from './api.ts';
import { formatGbPair, formatPercent, stateTone } from './formatters.tsx';

function MetricSlot({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div title={title} className="flex min-w-0 flex-col gap-0.5 rounded-xl bg-soft/70 px-3 py-2">
      <span className="text-[11px] font-medium tracking-wide text-muted uppercase">{label}</span>
      <span className="truncate text-sm font-semibold tabular-nums text-ink">{value}</span>
    </div>
  );
}

function ServerCard({ server, counts, showCounts }: { server: HomelabServer; counts: HomelabCounts; showCounts: boolean }) {
  const load = server.loadAverage1m ?? server.loadOne;
  const cpuTitle = [
    server.coreCount !== undefined ? plural(server.coreCount, 'core') : '',
    load !== undefined ? `Load ${load.toFixed(2)}` : '',
  ].filter(Boolean).join(', ') || undefined;

  return (
    <Card padding="sm" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate text-[14.5px] font-semibold text-ink">{server.name}</span>
          <Badge tone={stateTone(server.state)}>{server.state}</Badge>
          {server.version && <Badge tone="neutral">{`v${server.version.replace(/^v/i, '')}`}</Badge>}
        </div>
        {showCounts && (
          <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
            <Badge tone="neutral">{`${counts.stacksRunning}/${counts.stacksTotal} stacks`}</Badge>
            <Badge tone={counts.updatesAvailable > 0 ? 'info' : 'success'}>
              {counts.updatesAvailable > 0 ? plural(counts.updatesAvailable, 'update') : 'Up to date'}
            </Badge>
          </div>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        <MetricSlot label="CPU" value={formatPercent(server.cpuPerc)} title={cpuTitle} />
        <MetricSlot label="Memory" value={formatGbPair(server.memUsedGb, server.memTotalGb)} />
        <MetricSlot label="Disk" value={formatGbPair(server.diskUsedGb, server.diskTotalGb)} />
        <MetricSlot label="Stacks" value={`${counts.stacksRunning} / ${counts.stacksTotal}`} />
        <MetricSlot label="Containers" value={`${counts.containersRunning} / ${counts.containersTotal}`} />
      </div>
    </Card>
  );
}

export function ServerSummary({ servers, counts }: { servers: readonly HomelabServer[]; counts: HomelabCounts }) {
  const unhealthy = counts.stacksUnhealthy + counts.containersUnhealthy;
  return (
    <section aria-label="Server summary" className="flex flex-col gap-2.5">
      {unhealthy > 0 && (
        <StatusStrip
          tone="danger"
          message={`${plural(unhealthy, 'unhealthy workload')} need attention (${counts.stacksUnhealthy} stacks, ${counts.containersUnhealthy} containers)`}
        />
      )}
      {servers.length > 0 ? (
        <div className="flex flex-col gap-2.5">
          {servers.map((server, idx) => (
            <ServerCard key={server.id} server={server} counts={counts} showCounts={idx === 0} />
          ))}
        </div>
      ) : (
        <Card padding="sm" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <MetricSlot label="Stacks" value={`${counts.stacksRunning} / ${counts.stacksTotal}`} />
          <MetricSlot label="Containers" value={`${counts.containersRunning} / ${counts.containersTotal}`} />
          <MetricSlot label="Updates" value={counts.updatesAvailable > 0 ? plural(counts.updatesAvailable, 'update') : 'Up to date'} />
        </Card>
      )}
    </section>
  );
}
