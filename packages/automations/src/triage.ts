import {
  DELIVERABLES_MAX, isPlainObject, LABEL_REASON_MAX, LABEL_SUGGESTIONS_MAX, LABELS_MAX,
  normalizeLabelPath, type DeliverableStatus, type LabelSource,
} from '@quack/sdk';

export type TriageLabel = { path: string; source: LabelSource; rule?: string; locked?: boolean };
export type TriageLabelSuggestion = { path: string; reason: string };
export type TriageDeliverable = { kind: string; ref?: string; url?: string; status?: DeliverableStatus; deliveredAt?: string };
export type DerivedTriage = { labels: TriageLabel[]; deliverables: TriageDeliverable[] };
export type TriageInput = { sessionKey: string; createdAt?: string; event?: { type: string; data?: unknown; at?: number } };

const GITHUB_KEY_RE = /^github:([^/\s#]+)\/([^/\s#]+)#(\d+)$/;
const IMPL_KEY_RE = /^impl:([^/\s#]+)\/([^/\s#]+)#(\d+)$/;
const ALERT_KEY_RE = /^dependabot-alert:([^/\s#]+)\/([^/\s#]+)#(\d+)$/;
const REPO_ROUTINE_RE = /^(?:test-audit|doc-audit|code-hygiene|dep-adopt|maint):([^/\s:]+)\/([^/\s:]+)/;
const MOCKUP_REPO_RE = /^mockups:([^/\s:]+)\/([^/\s:]+)/;
const SENTRY_PROJECT_RE = /^sentry:([^#:/]+)#/i;
const SLEEPER_KEY_RE = /^sleeper:[^:]+:(\d+):[a-z-]+(?::|$)/;
const SLEEPER_SEASON_WEEK_RE = /^sleeper\/season-\d+(?:\/(week-\d+))?$/;
const ROUTINE_PREFIX_RE = /^(briefing|inbox|news|watch):/;
const LEGACY_ROUTINE_RE = /^(briefing|inbox|news|watch)\/routines$/;
const GITHUB_REPO_LABEL_RE = /^github\/([^/]+)\/(prs|issues|reviews|routines)$/;
const MOCKUP_REPO_LABEL_RE = /^mockups\/([^/]+)$/;
export const EXTENSION_NAMESPACES = new Set([
  'automations', 'briefing', 'browser', 'computer-use', 'contracts', 'doctor', 'eval',
  'google', 'homelab', 'inbox', 'memory', 'mockups', 'news', 'playtest',
  'remarkable', 'research', 'sentry', 'sleeper', 'watch',
]);
const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i;

const nonEmpty = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export const isRoutineLabelPath = (path: string): boolean => path.split('/').includes('routines');

export function isDeliverableResolved(d: TriageDeliverable): boolean {
  if (d.status === 'merged' || d.status === 'closed' || d.status === 'delivered') return true;
  return typeof d.deliveredAt === 'string' && !Number.isNaN(Date.parse(d.deliveredAt));
}

function slugifySegment(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

function ruleLabel(rawPath: string, rule: string): TriageLabel | undefined {
  const path = normalizeLabelPath(rawPath);
  return path ? { path, source: 'rule', rule } : undefined;
}

function repoFromData(data: Record<string, unknown>): { fullRepo: string; repo: string; num?: number; url?: string } | undefined {
  const full = nonEmpty(data.fullRepo) || (nonEmpty(data.owner) && nonEmpty(data.repo) ? `${nonEmpty(data.owner)}/${nonEmpty(data.repo)}` : '');
  const parts = full.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  const rawNum = typeof data.number === 'number' ? data.number : (typeof data.number === 'string' && /^\d+$/.test(data.number) ? Number(data.number) : NaN);
  const num = Number.isInteger(rawNum) && rawNum >= 1 ? rawNum : undefined;
  return { fullRepo: full, repo: parts[1], ...(num !== undefined && { num }), ...(nonEmpty(data.url) && { url: nonEmpty(data.url) }) };
}

/** Derives the NFL season year for a timestamp (Jan–Apr belong to the previous year's season). */
function nflSeasonFromMs(ms: number): number | undefined {
  if (!Number.isFinite(ms)) return undefined;
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  return d.getUTCMonth() < 4 ? year - 1 : year;
}

function sleeperSeasonOf(input: TriageInput): number | undefined {
  const data = isPlainObject(input.event?.data) ? input.event.data : undefined;
  const raw = data?.season;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 2000 && raw <= 2999) return raw;
  if (typeof raw === 'string' && /^\d{4}$/.test(raw.trim())) return Number(raw.trim());
  if (input.createdAt) {
    const ms = Date.parse(input.createdAt);
    if (!Number.isNaN(ms)) return nflSeasonFromMs(ms);
  }
  if (typeof input.event?.at === 'number' && input.event.at > 1_000_000_000_000) {
    return nflSeasonFromMs(input.event.at);
  }
  return undefined;
}

function sleeperLabelPath(input: TriageInput): string | undefined {
  const m = SLEEPER_KEY_RE.exec(input.sessionKey);
  if (!m) return undefined;
  const week = Number(m[1]);
  const season = sleeperSeasonOf(input);
  const parts = ['sleeper'];
  if (season !== undefined) parts.push(`season-${season}`);
  if (Number.isInteger(week) && week >= 1) parts.push(`week-${week}`);
  return parts.join('/');
}

function deriveExtensionKeyLabel(input: TriageInput): { path: string; rule: string } | undefined {
  const { sessionKey } = input;
  if (sessionKey.startsWith('mockups:')) {
    const m = MOCKUP_REPO_RE.exec(sessionKey);
    return { path: m ? `mockups/${m[2]}` : 'mockups', rule: 'session key (mockups)' };
  }
  if (sessionKey.startsWith('sentry:')) {
    const s = SENTRY_PROJECT_RE.exec(sessionKey);
    const project = s?.[1] ? slugifySegment(s[1]) : '';
    return { path: project ? `sentry/${project}` : 'sentry', rule: 'session key (sentry)' };
  }
  const sleeperPath = sleeperLabelPath(input);
  if (sleeperPath) return { path: sleeperPath, rule: 'session key (sleeper)' };
  if (sessionKey === 'homelab:updates' || sessionKey.startsWith('homelab:updates:')) {
    return { path: 'homelab/routines', rule: 'session key (routine)' };
  }
  const routine = ROUTINE_PREFIX_RE.exec(sessionKey);
  if (routine) return { path: `${routine[1]}/routines`, rule: 'session key (routine)' };
  const colon = sessionKey.indexOf(':');
  if (colon > 0) {
    const ns = sessionKey.slice(0, colon).toLowerCase();
    if (EXTENSION_NAMESPACES.has(ns)) return { path: ns, rule: 'session key (extension namespace)' };
  }
  return undefined;
}

function deriveFromKey(input: TriageInput, labels: TriageLabel[], deliverables: TriageDeliverable[]) {
  const { sessionKey } = input;
  const addLabel = (raw: string, rule: string) => { const l = ruleLabel(raw, rule); if (l) labels.push(l); };
  const gh = GITHUB_KEY_RE.exec(sessionKey);
  if (gh) {
    addLabel(`github/${gh[2]}/reviews`, 'session key (github PR review)');
    deliverables.push({ kind: 'github.pr', ref: `${gh[1]}/${gh[2]}#${gh[3]}`, url: `https://github.com/${gh[1]}/${gh[2]}/pull/${gh[3]}`, status: 'open' });
    return;
  }
  const impl = IMPL_KEY_RE.exec(sessionKey);
  if (impl) {
    addLabel(`github/${impl[2]}/issues`, 'session key (issue implementation)');
    deliverables.push({ kind: 'github.issue', ref: `${impl[1]}/${impl[2]}#${impl[3]}`, url: `https://github.com/${impl[1]}/${impl[2]}/issues/${impl[3]}`, status: 'open' });
    return;
  }
  const alert = ALERT_KEY_RE.exec(sessionKey);
  if (alert) {
    addLabel(`github/${alert[2]}/issues`, 'session key (dependabot alert)');
    deliverables.push({ kind: 'dependabot.alert', ref: `${alert[1]}/${alert[2]}#${alert[3]}`, url: `https://github.com/${alert[1]}/${alert[2]}/security/dependabot/${alert[3]}`, status: 'open' });
    return;
  }
  const repoRoutine = REPO_ROUTINE_RE.exec(sessionKey);
  if (repoRoutine) return addLabel(`github/${repoRoutine[2]}/routines`, 'session key (repo routine)');
  const ext = deriveExtensionKeyLabel(input);
  if (ext) addLabel(ext.path, ext.rule);
}

function deriveFromArtifactEvent(data: Record<string, unknown>, labels: TriageLabel[], deliverables: TriageDeliverable[]) {
  const kind = nonEmpty(data.kind);
  const link = nonEmpty(data.link);
  if (kind === 'github.pr' || kind === 'github.pr_body') {
    const m = PR_URL_RE.exec(link);
    if (!m) return;
    const lbl = ruleLabel(`github/${m[2]}/prs`, 'artifact delivered (github PR)');
    if (lbl) labels.push(lbl);
    deliverables.push({ kind: 'github.pr', ref: `${m[1]}/${m[2]}#${m[3]}`, url: link, status: 'open' });
    return;
  }
  if (kind.startsWith('mockup')) {
    const lbl = ruleLabel('mockups', 'artifact delivered (mockup)');
    if (lbl) labels.push(lbl);
  }
}

type EventTriageSpec = { suffix: string; rule: string; kind: string; urlPart: string };

const EVENT_SPECS: Record<string, EventTriageSpec> = {
  'github.pr.opened': { suffix: 'prs', rule: 'event (github PR)', kind: 'github.pr', urlPart: 'pull' },
  'github.pr.synchronize': { suffix: 'prs', rule: 'event (github PR)', kind: 'github.pr', urlPart: 'pull' },
  'github.pr.reopened': { suffix: 'prs', rule: 'event (github PR)', kind: 'github.pr', urlPart: 'pull' },
  'github.issue.opened': { suffix: 'issues', rule: 'event (github issue)', kind: 'github.issue', urlPart: 'issues' },
  'github.issue.reopened': { suffix: 'issues', rule: 'event (github issue)', kind: 'github.issue', urlPart: 'issues' },
};
const ALERT_SPEC: EventTriageSpec = { suffix: 'issues', rule: 'event (dependabot alert)', kind: 'dependabot.alert', urlPart: 'security/dependabot' };

function deriveFromEvent(ev: { type: string; data?: unknown }, labels: TriageLabel[], deliverables: TriageDeliverable[]) {
  if (!isPlainObject(ev.data)) return;
  if (ev.type === 'artifact.delivered') return deriveFromArtifactEvent(ev.data, labels, deliverables);
  const spec = EVENT_SPECS[ev.type] ?? (ev.type.startsWith('github.dependabot_alert.') || ev.type === 'dependabot-alert' ? ALERT_SPEC : undefined);
  const info = spec ? repoFromData(ev.data) : undefined;
  if (!spec || !info || info.num === undefined) return;
  const lbl = ruleLabel(`github/${info.repo}/${spec.suffix}`, spec.rule);
  if (lbl) labels.push(lbl);
  deliverables.push({ kind: spec.kind, ref: `${info.fullRepo}#${info.num}`, url: info.url ?? `https://github.com/${info.fullRepo}/${spec.urlPart}/${info.num}`, status: 'open' });
}

/** Pure deterministic triage from session key and optional lifecycle/webhook event. */
export function deriveDeterministicTriage(input: TriageInput): DerivedTriage {
  const rawLabels: TriageLabel[] = [];
  const rawDeliverables: TriageDeliverable[] = [];
  if (input.sessionKey) deriveFromKey(input, rawLabels, rawDeliverables);
  if (input.event) deriveFromEvent(input.event, rawLabels, rawDeliverables);
  const labels = mergeLabels([], rawLabels).labels;
  const deliverables = mergeDeliverables([], rawDeliverables).deliverables;
  return { labels, deliverables };
}

function supersededPathsFor(path: string): readonly string[] {
  const routine = LEGACY_ROUTINE_RE.exec(path);
  if (routine) return [`routines/${routine[1]}`];
  if (path === 'homelab/routines') return ['homelab'];
  const gh = GITHUB_REPO_LABEL_RE.exec(path);
  if (gh) return [`${gh[1]}/${gh[2]}`];
  const mockup = MOCKUP_REPO_LABEL_RE.exec(path);
  if (mockup) return [`${mockup[1]}/mockups`];
  const sleeper = SLEEPER_SEASON_WEEK_RE.exec(path);
  if (sleeper) return sleeper[1] ? ['sleeper', `sleeper/${sleeper[1]}`] : ['sleeper'];
  return [];
}

function supersededRulePaths(derived: readonly TriageLabel[], dismissed: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const d of derived) {
    if (d.source !== 'rule') continue;
    const path = normalizeLabelPath(d.path);
    if (!path || dismissed.has(path)) continue;
    for (const legacy of supersededPathsFor(path)) out.add(legacy);
  }
  return out;
}

function copyExistingLabels(
  existing: readonly TriageLabel[] | undefined,
  superseded: ReadonlySet<string>,
): { out: TriageLabel[]; byPath: Map<string, number>; changed: boolean } {
  const out: TriageLabel[] = [];
  const byPath = new Map<string, number>();
  let changed = false;
  for (const item of existing ?? []) {
    const path = normalizeLabelPath(item.path);
    if (!path || byPath.has(path)) continue;
    if (superseded.has(path) && item.source !== 'user' && item.locked !== true) {
      changed = true;
      continue;
    }
    byPath.set(path, out.length);
    out.push({ ...item, path });
  }
  return { out, byPath, changed };
}

/** Merges derived labels without overwriting user/locked labels or re-adding dismissed labels. */
export function mergeLabels(
  existing: readonly TriageLabel[] | undefined,
  derived: readonly TriageLabel[],
  dismissed?: readonly string[],
): { labels: TriageLabel[]; changed: boolean } {
  const dismissedSet = new Set((dismissed ?? []).map((p) => normalizeLabelPath(p)).filter((p): p is string => Boolean(p)));
  const { out, byPath, changed: initialChanged } = copyExistingLabels(existing, supersededRulePaths(derived, dismissedSet));
  let changed = initialChanged;
  for (const d of derived) {
    const path = normalizeLabelPath(d.path);
    if (!path || dismissedSet.has(path)) continue;
    const idx = byPath.get(path);
    if (idx !== undefined) {
      const cur = out[idx]!;
      if (cur.source === 'user' || cur.locked === true) continue;
      if (cur.source === 'model' && d.source === 'rule') {
        out[idx] = { ...d, path };
        changed = true;
      }
      continue;
    }
    if (out.length >= LABELS_MAX) continue;
    byPath.set(path, out.length);
    out.push({ ...d, path });
    changed = true;
  }
  return { labels: out, changed };
}

function findDeliverableIndex(list: readonly TriageDeliverable[], item: TriageDeliverable): number {
  const exact = list.findIndex((cur) => cur.kind === item.kind
    && ((Boolean(item.ref) && cur.ref === item.ref) || (Boolean(item.url) && cur.url === item.url)));
  if (exact >= 0) return exact;
  const isBare = (d: TriageDeliverable) => !d.ref && !d.url;
  return list.findIndex((cur) => cur.kind === item.kind && (isBare(cur) || isBare(item)));
}

/** Merges derived deliverables by (kind, ref/url) while preserving any resolved status/deliveredAt. */
export function mergeDeliverables(
  existing: readonly TriageDeliverable[] | undefined,
  derived: readonly TriageDeliverable[],
): { deliverables: TriageDeliverable[]; changed: boolean } {
  const out = (existing ?? []).map((d) => ({ ...d }));
  let changed = false;
  for (const d of derived) {
    const idx = findDeliverableIndex(out, d);
    if (idx >= 0) {
      const cur = out[idx]!;
      const next: TriageDeliverable = {
        ...cur,
        ...(!cur.ref && d.ref && { ref: d.ref }),
        ...(!cur.url && d.url && { url: d.url }),
        ...(!cur.status && !cur.deliveredAt && d.status && { status: d.status }),
      };
      if (next.ref !== cur.ref || next.url !== cur.url || next.status !== cur.status) {
        out[idx] = next;
        changed = true;
      }
      continue;
    }
    if (out.length >= DELIVERABLES_MAX) continue;
    out.push({ ...d });
    changed = true;
  }
  return { deliverables: out, changed };
}

/** Normalizes and filters model suggestions against existing and dismissed labels (capped at 5). */
export function filterLabelSuggestions(
  raw: readonly TriageLabelSuggestion[],
  existing: readonly TriageLabel[] | undefined,
  dismissed: readonly string[] | undefined,
): TriageLabelSuggestion[] {
  const blocked = new Set<string>();
  for (const l of existing ?? []) { const p = normalizeLabelPath(l.path); if (p) blocked.add(p); }
  for (const d of dismissed ?? []) { const p = normalizeLabelPath(d); if (p) blocked.add(p); }
  const seen = new Set<string>();
  const out: TriageLabelSuggestion[] = [];
  for (const item of raw) {
    const path = normalizeLabelPath(item.path);
    const reason = typeof item.reason === 'string' ? item.reason.trim().slice(0, LABEL_REASON_MAX) : '';
    if (!path || !reason || blocked.has(path) || seen.has(path)) continue;
    seen.add(path);
    out.push({ path, reason });
    if (out.length >= LABEL_SUGGESTIONS_MAX) break;
  }
  return out;
}
