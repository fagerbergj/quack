import { plural } from '../../format.ts';
import { StatusMark } from '../../StatusIcon.tsx';
import { Badge, Card, Meter, StatusStrip } from '../../ui/index.ts';
import type { HomelabCounts, HomelabServer } from './api.ts';
import { formatGbPair, formatPercent, meterTone, stateTone } from './formatters.tsx';

function pctOf(used?: number, total?: number): number {
  if (used === undefined || total === undefined || total <= 0) return 0;
  return (used / total) * 100;
}

function ServerCard({ server, counts, showStatus }: { server: HomelabServer; counts: HomelabCounts; showStatus: boolean }) {
  const load = server.loadAverage1m ?? server.loadOne;
  const cpuTitle = [
    server.coreCount !== undefined ? plural(server.coreCount, 'core') : '',
    load !== undefined ? `Load ${load.toFixed(2)}` : '',
  ].filter(Boolean).join(', ') || undefined;
  const cpuVal = server.cpuPerc ?? 0;
  const memPct = pctOf(server.memUsedGb, server.memTotalGb);
  const diskPct = pctOf(server.diskUsedGb, server.diskTotalGb);
  const online = stateTone(server.state) === 'success';

  return (
    <Card padding="md" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={`h-2 w-2 flex-none rounded-full ${online ? 'bg-success' : 'bg-danger'}`}
          />
          <span className="truncate text-[15px] font-semibold text-ink">{server.name}</span>
          {server.version && (
            <span className="text-xs tabular-nums text-muted">{`v${server.version.replace(/^v/i, '')}`}</span>
          )}
        </div>
        {showStatus && (
          <div className="flex items-center gap-2 text-xs tabular-nums">
            {counts.updatesAvailable > 0 ? (
              <Badge tone="info">{plural(counts.updatesAvailable, 'update')}</Badge>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-muted">
                <span>Up to date</span>
                <StatusMark mark="ok" label="Up to date" />
              </span>
            )}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3 sm:gap-5">
        <div title={cpuTitle}>
          <Meter
            label="CPU"
            value={cpuVal}
            max={100}
            tone={meterTone(cpuVal)}
            detail={formatPercent(server.cpuPerc)}
          />
        </div>
        <Meter
          label="Memory"
          value={server.memUsedGb ?? 0}
          max={server.memTotalGb ?? 100}
          tone={meterTone(memPct)}
          detail={formatGbPair(server.memUsedGb, server.memTotalGb)}
        />
        <Meter
          label="Disk"
          value={server.diskUsedGb ?? 0}
          max={server.diskTotalGb ?? 100}
          tone={meterTone(diskPct)}
          detail={formatGbPair(server.diskUsedGb, server.diskTotalGb)}
        />
      </div>
    </Card>
  );
}

export function ServerSummary({ servers, counts }: { servers: readonly HomelabServer[]; counts: HomelabCounts }) {
  const unhealthy = counts.stacksUnhealthy + counts.containersUnhealthy;
  if (servers.length === 0 && unhealthy === 0) return null;

  return (
    <section aria-label="Server summary" className="flex flex-col gap-2.5">
      {unhealthy > 0 && (
        <StatusStrip
          tone="danger"
          message={`${plural(unhealthy, 'unhealthy workload')} need attention`}
        />
      )}
      {servers.map((server, idx) => (
        <ServerCard key={server.id} server={server} counts={counts} showStatus={idx === 0} />
      ))}
    </section>
  );
}
