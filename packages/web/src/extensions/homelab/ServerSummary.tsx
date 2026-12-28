import { plural } from '../../format.ts';
import { Badge, Card, Meter, StatusMark, StatusStrip } from '../../ui/index.ts';
import type { HomelabCounts, HomelabServer } from './api.ts';
import { formatGbPair, formatPercent, meterTone, stateTone } from './formatters.tsx';

function pctOf(used?: number, total?: number): number {
  if (used === undefined || total === undefined || total <= 0) return 0;
  return (used / total) * 100;
}

function serverDotClass(state: string): string {
  const tone = stateTone(state);
  if (tone === 'success') return 'bg-success';
  if (tone === 'danger') return 'bg-danger';
  return 'bg-muted';
}

function ServerCard({ server, counts, showStatus }: { server: HomelabServer; counts: HomelabCounts; showStatus: boolean }) {
  const load = server.loadAverage1m ?? server.loadOne;
  const cpuTitle = [
    server.coreCount !== undefined ? plural(server.coreCount, 'core') : '',
    load !== undefined ? `Load ${load.toFixed(2)}` : '',
  ].filter(Boolean).join(', ') || undefined;
  const serverTitle = server.version ? `Komodo v${server.version.replace(/^v/i, '')}` : undefined;
  const cpuVal = server.cpuPerc ?? 0;
  const memPct = pctOf(server.memUsedGb, server.memTotalGb);
  const diskPct = pctOf(server.diskUsedGb, server.diskTotalGb);
  const dotClass = serverDotClass(server.state);

  return (
    <Card padding="md" className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <div title={serverTitle} className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={`h-2 w-2 flex-none rounded-full ${dotClass}`}
          />
          <span className="truncate text-[15px] font-semibold text-ink">{server.name}</span>
        </div>
        {showStatus && (
          counts.updatesAvailable > 0
            ? <Badge tone="info">{plural(counts.updatesAvailable, 'update')}</Badge>
            : <StatusMark mark="ok" label="All stacks up to date" />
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
  if (servers.length === 0 && unhealthy === 0 && counts.updatesAvailable === 0) return null;

  return (
    <section aria-label="Server summary" className="flex flex-col gap-2.5">
      {unhealthy > 0 && (
        <StatusStrip
          tone="danger"
          message={`${plural(unhealthy, 'unhealthy workload')} need attention`}
        />
      )}
      {servers.length === 0 && counts.updatesAvailable > 0 && (
        <div className="flex items-center px-1">
          <Badge tone="info">{plural(counts.updatesAvailable, 'update')}</Badge>
        </div>
      )}
      {servers.map((server, idx) => (
        <ServerCard key={server.id} server={server} counts={counts} showStatus={idx === 0} />
      ))}
    </section>
  );
}
