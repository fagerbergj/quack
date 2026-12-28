import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { getActiveSessionKeys, getExtensionGraph, retestAction, runTimedCheck, settingsAction, type CheckContext } from './checks-helpers.ts';
import { scanStorage } from './storage.ts';
import { formatBytes, type CheckItem } from './types.ts';

const PROBE_TIMEOUT_MS = 3_000;
const DISK_CHECK_TIMEOUT_MS = 65_000;
const DOCKER_PROBE_PATH = `/containers/json?all=0&filters=${encodeURIComponent(JSON.stringify({ label: ['quack.session'] }))}`;
const MAX_DOCKER_PROBE_BYTES = 256 * 1024;

function parseDockerProbeDetail(code: number, body: string): string {
  if (code < 200 || code >= 300) return `HTTP ${code}`;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (Array.isArray(parsed)) {
      return `Container gate responding · ${parsed.length} running container${parsed.length === 1 ? '' : 's'}`;
    }
  } catch { /* fall through */ }
  return 'Container gate is responding';
}

function defaultDockerPing(rawHost: string, now: () => number): Promise<{ ok: boolean; latencyMs: number; detail: string }> {
  const t0 = now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { ok: boolean; latencyMs: number; detail: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const opts = rawHost.startsWith('tcp://') || rawHost.startsWith('http://')
      ? (() => {
        const u = new URL(rawHost.replace(/^tcp:/, 'http:'));
        return { host: u.hostname, port: Number(u.port || 2375) };
      })()
      : { socketPath: rawHost.replace(/^unix:\/\//, '') };
    const req = httpRequest({ ...opts, method: 'GET', path: DOCKER_PROBE_PATH, timeout: PROBE_TIMEOUT_MS }, (res) => {
      const code = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        if (total < MAX_DOCKER_PROBE_BYTES) {
          chunks.push(chunk);
          total += chunk.length;
        }
      });
      res.on('error', (err) => finish({ ok: false, latencyMs: Math.max(0, now() - t0), detail: err.message.slice(0, 120) }));
      res.on('close', () => {
        if (!res.complete) finish({ ok: false, latencyMs: Math.max(0, now() - t0), detail: 'Response stream closed prematurely' });
      });
      res.on('end', () => {
        const ok = code >= 200 && code < 300;
        const body = total <= MAX_DOCKER_PROBE_BYTES ? Buffer.concat(chunks).toString('utf8') : '';
        finish({ ok, latencyMs: Math.max(0, now() - t0), detail: parseDockerProbeDetail(code, body) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => finish({ ok: false, latencyMs: Math.max(0, now() - t0), detail: err.message.slice(0, 120) }));
    req.end();
  });
}

function defaultEgressProbe(proxyRaw: string, now: () => number): Promise<{ ok: boolean; latencyMs: number; detail: string }> {
  const t0 = now();
  return new Promise((resolve) => {
    try {
      const u = new URL(proxyRaw.includes('://') ? proxyRaw : `http://${proxyRaw}`);
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      const sock = createConnection({ host: u.hostname, port, timeout: PROBE_TIMEOUT_MS }, () => {
        sock.destroy();
        resolve({ ok: true, latencyMs: Math.max(0, now() - t0), detail: `${u.hostname}:${port} reachable` });
      });
      sock.on('timeout', () => { sock.destroy(); resolve({ ok: false, latencyMs: Math.max(0, now() - t0), detail: 'Connection timed out' }); });
      sock.on('error', (err) => resolve({ ok: false, latencyMs: Math.max(0, now() - t0), detail: err.message.slice(0, 120) }));
    } catch (err) {
      resolve({ ok: false, latencyMs: Math.max(0, now() - t0), detail: err instanceof Error ? err.message : 'Invalid proxy URL' });
    }
  });
}

export const checkRuntimeExtensions = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'runtime.extensions', 'Loaded extensions', 'runtime', async () => {
    const graph = await getExtensionGraph(ctx);
    if (!graph) {
      return {
        status: 'passing',
        title: 'Extensions are loaded',
        passingDetail: `${Object.keys(ctx.deployment.extensions ?? {}).length} extensions mounted`,
      };
    }
    const errored = graph.nodes.filter((n) => n.state === 'error' || Boolean(n.error));
    if (errored.length > 0) {
      const first = errored[0]!;
      return {
        status: 'failing',
        title: `${errored.length} extension${errored.length === 1 ? '' : 's'} failed to load`,
        whyItMatters: 'Extensions in an error state cannot handle requests or tools until fixed and reloaded.',
        evidence: errored.slice(0, 4).map((n) => ({ label: n.name, value: n.error ?? 'Load error' })),
        actions: [settingsAction(`Inspect ${first.name}`, `#/settings/extensions/${first.name}`), retestAction('runtime.extensions')],
      };
    }
    const loaded = graph.nodes.filter((n) => n.state === 'loaded').length;
    return { status: 'passing', title: 'All enabled extensions are loaded', passingDetail: `${loaded} extensions loaded` };
  });

export const checkDocker = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'runtime.docker', 'Docker gate', 'runtime', async () => {
    if ((ctx.env.QUACK_SESSION_DRIVER ?? 'process') !== 'docker') {
      return { status: 'skipped', title: 'Docker session driver is not active', passingDetail: 'Process session driver active' };
    }
    const host = ctx.env.QUACK_DOCKER_HOST ?? '/var/run/docker.sock';
    const ping = ctx.dockerPing ? await ctx.dockerPing(host) : await defaultDockerPing(host, ctx.now);
    if (!ping.ok) {
      return {
        status: 'failing',
        title: 'Docker gate is not responding',
        whyItMatters: 'New container sessions cannot start while the Docker gate is unreachable.',
        durationMs: ping.latencyMs,
        evidence: [{ label: 'Endpoint', value: host }, { label: 'Error', value: ping.detail }],
        actions: [settingsAction('Open system settings', '#/settings/system'), retestAction('runtime.docker')],
      };
    }
    const passingDetail = ping.detail && !/^HTTP \d+$/.test(ping.detail) ? ping.detail : 'Container gate is responding';
    return { status: 'passing', title: 'Docker gate is responding', passingDetail, durationMs: ping.latencyMs };
  });

export const checkEgress = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'runtime.egress', 'Egress proxy', 'runtime', async () => {
    const proxy = ctx.env.QUACK_SESSION_EGRESS_PROXY?.trim();
    if (!proxy) return { status: 'skipped', title: 'No egress proxy configured', passingDetail: 'Direct egress mode' };
    const res = ctx.egressProbe ? await ctx.egressProbe(proxy) : await defaultEgressProbe(proxy, ctx.now);
    if (!res.ok) {
      return {
        status: 'failing',
        title: 'Session egress proxy is unreachable',
        whyItMatters: 'Sandboxed sessions lose outbound internet access when the egress proxy is down.',
        durationMs: res.latencyMs,
        evidence: [{ label: 'Proxy', value: proxy }, { label: 'Error', value: res.detail }],
        actions: [settingsAction('Open system settings', '#/settings/system'), retestAction('runtime.egress')],
      };
    }
    return { status: 'passing', title: 'Egress proxy is reachable', passingDetail: res.detail, durationMs: res.latencyMs };
  });

export const checkDisk = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'runtime.disk', 'Disk usage', 'runtime', async () => {
    const activeSessions = await getActiveSessionKeys(ctx);
    const storage = await scanStorage({
      dataDir: ctx.dataDir,
      fs: ctx.storageFs,
      activeSessionKeys: activeSessions,
      staleDays: ctx.staleWorkdirDays,
      nowMs: ctx.now(),
    });
    const cleanup = storage.targets.length > 0
      ? { reclaimableBytes: storage.reclaimableBytes, targetCount: storage.targets.length }
      : undefined;
    const evidence = [
      { label: 'Total /data', value: formatBytes(storage.totalBytes) },
      ...(storage.evalSessionsBytes > 0 ? [{ label: 'eval-sessions', value: formatBytes(storage.evalSessionsBytes) }] : []),
      ...(storage.staleWorkdirBytes > 0 ? [{ label: 'Stale workdirs', value: formatBytes(storage.staleWorkdirBytes) }] : []),
      ...(storage.reclaimableBytes > 0 ? [{ label: 'Reclaimable', value: formatBytes(storage.reclaimableBytes) }] : []),
    ];
    const bloatedBytes = Math.max(storage.reclaimableBytes, storage.totalBytes);
    const cleanupActions = [...(cleanup ? [{ type: 'cleanup' as const, label: 'Clean up', checkId: 'runtime.disk' }] : []), retestAction('runtime.disk')];
    if (bloatedBytes >= ctx.diskFailBytes) {
      return {
        status: 'failing',
        title: 'Local storage usage is critically high',
        whyItMatters: 'New sessions and database writes will fail if the data volume fills up.',
        evidence,
        cleanup,
        actions: cleanupActions,
      };
    }
    if (bloatedBytes >= ctx.diskWarnBytes) {
      return {
        status: 'warning',
        title: 'Local storage is filling up',
        whyItMatters: 'Old evaluation runs and stale session folders can crowd out active work.',
        evidence,
        cleanup,
        actions: cleanupActions,
      };
    }
    return {
      status: 'passing',
      title: 'Disk usage is healthy',
      passingDetail: `${formatBytes(storage.totalBytes)} used${storage.reclaimableBytes > 0 ? ` · ${formatBytes(storage.reclaimableBytes)} reclaimable` : ''}`,
      evidence,
      cleanup,
    };
  }, { timeoutMs: DISK_CHECK_TIMEOUT_MS });
