import type { DomainEvent } from '@quack/sdk';
import { extractDiagnostics, type ExportedSession } from './classify.ts';
import type { DoctorDb } from './db.ts';

export type ScanHints = {
  outcome?: string;
  failedSteps?: Array<{ step: string; error: string }>;
};

export type ScannerConfig = {
  db: DoctorDb;
  distributorUrl: string;
  fetch: typeof fetch;
  emit?: (event: DomainEvent) => void;
  maxConcurrency?: number;
  now?: () => number;
};

export type DoctorScanner = ReturnType<typeof createScanner>;

const SCAN_PAGE_SIZE = 100;

/** Background session diagnostic scanner triggered on `run.ended` and on-demand recent backfills. */
export function createScanner(config: ScannerConfig) {
  const now = config.now ?? Date.now;
  const baseUrl = config.distributorUrl.replace(/\/+$/, '');
  const concurrency = Math.min(4, Math.max(1, config.maxConcurrency ?? 2));

  let stopped = false;
  const pending = new Map<string, ScanHints>();
  const inFlight = new Set<string>();
  const workers = new Set<Promise<void>>();

  async function scanSession(sessionKey: string, hints: ScanHints = {}): Promise<{ scanned: boolean; events: number }> {
    const res = await config.fetch(`${baseUrl}/sessions/${encodeURIComponent(sessionKey)}/export`);
    if (res.status === 404) return { scanned: false, events: 0 };
    if (!res.ok) throw new Error(`export ${sessionKey}: HTTP ${res.status}`);
    const exported = (await res.json()) as ExportedSession;
    const extracted = extractDiagnostics(exported, hints);
    const ts = now();
    const { newCritical } = config.db.recordSessionScan({ ...extracted, scannedAt: ts });

    for (const fp of newCritical) {
      const inc = config.db.getIncident(fp);
      if (inc && config.emit) {
        config.emit({
          id: `doctor:${fp}:${ts}`,
          type: 'doctor.incident',
          session: sessionKey,
          trust: 'private',
          data: {
            fingerprint: inc.fingerprint,
            category: inc.category,
            severity: inc.severity,
            tool: inc.tool,
            title: inc.title,
            occurrences: inc.count,
            sessions: inc.sessionCount,
            excerpt: inc.sampleExcerpt,
          },
        });
      }
    }
    return { scanned: true, events: extracted.events.length };
  }

  function nextKey(): [string, ScanHints] | undefined {
    for (const entry of pending) {
      pending.delete(entry[0]);
      return entry;
    }
    return undefined;
  }

  async function workerLoop(): Promise<void> {
    while (!stopped) {
      const item = nextKey();
      if (!item) return;
      const [key, hints] = item;
      inFlight.add(key);
      try {
        await scanSession(key, hints);
      } catch (err) {
        console.error(`doctor: scanning ${key} failed:`, err);
      } finally {
        inFlight.delete(key);
      }
    }
  }

  function kick(): void {
    while (!stopped && workers.size < concurrency && pending.size > 0) {
      const p = workerLoop().finally(() => { workers.delete(p); if (pending.size > 0 && !stopped) kick(); });
      workers.add(p);
    }
  }

  function enqueue(sessionKey: string, hints: ScanHints = {}): void {
    if (stopped || !sessionKey || sessionKey.startsWith('doctor:')) return;
    pending.set(sessionKey, hints);
    kick();
  }

  async function scanRecent(limit = 50): Promise<{ scanned: number; errors: number }> {
    const pageSize = Math.min(SCAN_PAGE_SIZE, Math.max(1, limit));
    const res = await config.fetch(`${baseUrl}/sessions?orderBy=${encodeURIComponent('lastActivity desc')}&pageSize=${pageSize}`);
    if (!res.ok) throw new Error(`list sessions: HTTP ${res.status}`);
    const data = (await res.json()) as { sessions?: Array<{ key: string; state?: string; lastRun?: ScanHints }> };
    let scanned = 0;
    let errors = 0;
    for (const s of data.sessions ?? []) {
      if (stopped || !s.key || s.key.startsWith('doctor:') || s.state === 'running') continue;
      try {
        const out = await scanSession(s.key, s.lastRun);
        if (out.scanned) scanned++;
      } catch {
        errors++;
      }
    }
    return { scanned, errors };
  }

  async function waitIdle(): Promise<void> {
    while (workers.size > 0 || pending.size > 0) {
      kick();
      await Promise.all(workers);
    }
  }

  async function stop(): Promise<void> {
    stopped = true;
    pending.clear();
    await Promise.all(workers);
  }

  return { enqueue, scanSession, scanRecent, waitIdle, stop };
}
