import { useState, type ReactNode } from 'react';
import { getAgent, listAgents, listWorkflows, promoteAgent, type AgentDetail, type AgentRubric, type AgentSummary, type WorkflowSummary } from './api.ts';
import { plural } from './format.ts';
import { Modal, useAction } from './Housekeeping.tsx';
import { lineDiff, type Line } from './lineDiff.ts';
import { Markdown } from './Markdown.tsx';
import { VersionMark } from './StatusIcon.tsx';
import { IconTile, ListCard, PageHeader, Section } from './ui/index.ts';
import { useLoad } from './useLoad.ts';

const card = 'rounded-[22px] border border-line bg-surface p-4 shadow-card';
const label = 'm-0 mb-2 px-1 text-xs font-semibold tracking-wider text-muted uppercase';
const BRAND_LABELS: Record<string, string> = { github: 'GitHub', remarkable: 'reMarkable', pr: 'PR', id: 'ID' };
const humanize = (key: string) =>
  key.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').split(/\s+/).filter(Boolean)
    .map((w, i) => BRAND_LABELS[w.toLowerCase()] ?? (i === 0 ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase())).join(' ');

const MARK = { promoted: { mark: 'ok', label: 'Promoted: runs unattended' }, draft: { mark: 'draft', label: 'Draft' } } as const;
const order = (x: AgentSummary, y: AgentSummary) => Number(y.status === 'promoted') - Number(x.status === 'promoted') || x.name.localeCompare(y.name);
const DEFAULT = 'Default model';
const modelOf = (a: AgentSummary) => a.model ?? DEFAULT;
const chip = 'flex-none rounded-md border border-line bg-soft px-1.5 py-0.5 font-mono text-[11px] text-ink-2';

function groupByPrefix<T extends { name: string }>(items: T[], sep: string, cmp: (a: T, b: T) => number): Array<{ prefix: string; items: T[] }> {
  const sorted = items.toSorted(cmp);
  const by = [...Map.groupBy(sorted, (x) => (x.name.includes(sep) ? x.name.slice(0, x.name.indexOf(sep)) : ''))];
  const loose = by.flatMap(([p, xs]) => (p && xs.length > 1 ? [] : xs)).toSorted(cmp);
  const named = by.filter(([p, xs]) => p && xs.length > 1).sort(([p], [q]) => p.localeCompare(q));
  return [{ prefix: '', items: loose }, ...named.map(([prefix, xs]) => ({ prefix, items: xs }))].filter((g) => g.items.length);
}

/** Agents sharing a name prefix (sleeper-digest, sleeper-retro) form a group, groups by prefix; the rest list first, ungrouped. */
export const agentGroups = (agents: AgentSummary[]): Array<{ prefix: string; agents: AgentSummary[] }> =>
  groupByPrefix(agents, '-', order).map(({ prefix, items }) => ({ prefix, agents: items }));

/** The model more than half the agents run on, if any: the lead names it and a row names its own only when it differs; with none, every row names its own. */
export function commonModel(agents: AgentSummary[]): { model?: string; all: boolean } {
  const [model, xs] = [...Map.groupBy(agents, modelOf)].sort(([, x], [, y]) => y.length - x.length)[0] ?? [undefined, []];
  return { model: xs.length * 2 > agents.length ? model : undefined, all: xs.length === agents.length };
}

function CatalogRow({ name, description, prefix, sep, title, icon, trailing }: {
  name: string; description?: string; prefix: string; sep: string; title?: string; icon: ReactNode; trailing?: ReactNode;
}) {
  return (
    <li>
      <a href={`#/agents/${encodeURIComponent(name)}`} title={title} className="focus-ring flex min-h-14 items-center gap-3 px-3.5 py-2.5 text-ink no-underline transition hover:bg-soft sm:px-4">
        {icon}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[14.5px] font-semibold [overflow-wrap:anywhere]">
            {prefix && <span className="font-normal text-muted">{`${prefix}${sep}`}</span>}
            {name.slice(prefix ? prefix.length + 1 : 0)}
          </span>
          {description && ' '}
          {description && <span className="truncate text-[12.5px] text-muted">{description}</span>}
        </span>{' '}
        {trailing}
        <span aria-hidden="true" className="flex-none text-muted">›</span>
      </a>
    </li>
  );
}

const AGENT_GLYPH = (
  <IconTile tone="accent" aria-hidden="true">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="8" width="16" height="12" rx="3" /><path d="M12 4v4M9 14h.01M15 14h.01" />
    </svg>
  </IconTile>
);

const WORKFLOW_GLYPH = (
  <IconTile tone="info" aria-hidden="true">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="12" r="2.5" /><circle cx="6" cy="18" r="2.5" /><path d="M8.5 7.2 15.5 10.8M8.5 16.8l7-3.6" />
    </svg>
  </IconTile>
);

function leadSummary(agents: AgentSummary[], workflowsCount: number, common: ReturnType<typeof commonModel>): { text: string; tip?: string } {
  const promoted = agents.filter((a) => a.status === 'promoted').length;
  const counts = [plural(agents.length, 'agent'), workflowsCount > 0 ? plural(workflowsCount, 'workflow') : ''].filter(Boolean).join(', ');
  const modelNote = common.model ? `${common.all ? 'all' : 'most'} on ${common.model === DEFAULT ? 'the default model' : common.model}` : '';
  const tip = [promoted > 0 ? `${promoted} promoted` : '', modelNote].filter(Boolean).join(', ') || undefined;
  return { text: common.model && common.model !== DEFAULT ? `${counts} (${common.model})` : counts, tip };
}

const loadAgentCatalog = async () => { const [agents, workflows] = await Promise.all([listAgents(), listWorkflows()]); return { agents, workflows }; };

export function AgentList() {
  const { data, error } = useLoad(loadAgentCatalog, [], undefined);
  const value = data?.agents;
  const workflows = data?.workflows ?? [];
  const common = commonModel(value ?? []);
  const summary = value?.length ? leadSummary(value, workflows.length, common) : undefined;
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 pt-3 pb-16 sm:px-6 lg:pt-8">
      <PageHeader title="Agents" desktopOnlyTitle lead={summary && <span title={summary.tip}>{summary.text}</span>} />
      {error && <p role="alert" className="m-0 px-1 text-sm text-danger">Could not load agents: {error}</p>}
      {value?.length === 0 && workflows.length === 0 && <p className="m-0 px-1 text-sm text-muted">No agents yet.</p>}
      {value && agentGroups(value).map((g) => (
        <Section key={g.prefix || 'agents'} label={g.prefix ? `${g.prefix} agents` : 'Agents'} title={<>{g.prefix || 'Agents'}{' '}<span className="font-normal tabular-nums">{g.agents.length}</span></>}>
          <ListCard>
            {g.agents.map((a) => (
              <CatalogRow
                key={a.name} name={a.name} description={a.description} prefix={g.prefix} sep="-" icon={AGENT_GLYPH}
                trailing={<>{modelOf(a) !== common.model && <><span className={chip}>{modelOf(a)}</span>{' '}</>}<VersionMark version={a.version} {...MARK[a.status]} /></>}
              />
            ))}
          </ListCard>
        </Section>
      ))}
      {workflows.length > 0 && groupByPrefix<WorkflowSummary>(workflows, '.', (a, b) => a.name.localeCompare(b.name)).map((g) => (
        <Section key={g.prefix || 'workflows'} label={g.prefix ? `${g.prefix} workflows` : 'Workflows'} title={<>{g.prefix || 'Workflows'}{' '}<span className="font-normal tabular-nums">{g.items.length}</span></>}>
          <ListCard>
            {g.items.map((w) => (
              <CatalogRow key={w.name} name={w.name} description={w.description} prefix={g.prefix} sep="." title={w.retention ? `Retained for ${w.retention.idleDays} idle days` : undefined} icon={WORKFLOW_GLYPH} />
            ))}
          </ListCard>
        </Section>
      ))}
    </div>
  );
}

const HIDDEN = new Set(['name', 'version', 'status', 'model', 'description', 'prompt', 'rubric']);
const SNAKE_ENUM = /^[a-z]+(?:_[a-z]+)+$/;

const formatScalar = (value: unknown) =>
  typeof value === 'boolean' ? (value ? 'Yes' : 'No')
    : typeof value === 'number' ? (Number.isInteger(value) && Math.abs(value) >= 1000 ? value.toLocaleString() : String(value))
      : typeof value === 'string' && SNAKE_ENUM.test(value) ? humanize(value) : String(value);

function Value({ value }: { value: unknown }) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (!entries.length) return <span>Enabled</span>;
    if (entries.length === 1 && entries[0]![0] === 'deferred' && entries[0]![1] === true) return <span title="Deferred: loaded on demand">On demand</span>;
    return <Fields entries={entries} nested />;
  }
  if (Array.isArray(value)) {
    if (value.some((x) => x && typeof x === 'object')) {
      return (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {value.map((item, idx) => (
            <li key={idx} className="rounded-lg border border-line bg-soft/60 px-2.5 py-1.5">
              {item && typeof item === 'object' && !Array.isArray(item)
                ? <Fields entries={Object.entries(item)} nested />
                : <span className="font-mono text-xs [overflow-wrap:anywhere]">{item == null ? '' : typeof item === 'object' ? JSON.stringify(item) : String(item)}</span>}
            </li>
          ))}
        </ul>
      );
    }
    if (value.length >= 3) {
      return <span className="flex flex-wrap gap-1">{value.map((item, idx) => <span key={idx} className="rounded-md border border-line bg-soft px-1.5 py-0.5 font-mono text-[11.5px] text-ink-2">{String(item)}</span>)}</span>;
    }
    return <span className="[overflow-wrap:anywhere]">{value.join(', ')}</span>;
  }
  const formatted = formatScalar(value);
  return <span title={typeof value === 'string' && formatted !== value ? value : undefined} className="[overflow-wrap:anywhere]">{formatted}</span>;
}

function Fields({ entries, nested }: { entries: Array<[string, unknown]>; nested?: boolean }) {
  return (
    <dl className={`m-0 flex flex-col gap-1.5 text-[13.5px] ${nested ? 'border-l border-line pl-3' : ''}`}>
      {entries.map(([k, v]) => (
        <div key={k} className={nested ? 'flex flex-col' : 'grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3'}>
          <dt className="text-muted">{humanize(k)}</dt>
          <dd className="m-0 min-w-0 text-ink"><Value value={v} /></dd>
        </div>
      ))}
    </dl>
  );
}

const rubricLines = (r?: AgentRubric) =>
  (r?.criteria ?? []).flatMap((c) => [`## ${humanize(c.id)}`, ...c.checks.map((k) => `- ${k.label ?? 'Check'}${k.weight === 'gate' ? ' (gate)' : k.weight === undefined ? '' : ` (weight ${k.weight})`}`)]).join('\n');

const DIFF_ROW: Record<Line['kind'], string> = { same: 'text-ink-2', add: 'bg-success-bg text-success', del: 'bg-danger-bg text-danger', gap: 'text-muted' };
const DIFF_MARK: Record<Line['kind'], string> = { same: ' ', add: '+', del: '−', gap: '…' };
const DIFF_NAME: Record<Line['kind'], string> = { same: '', add: 'Added: ', del: 'Removed: ', gap: 'Unchanged lines skipped' };

function Diff({ lines }: { lines: Line[] }) {
  if (!lines.length) return <p className="m-0 text-[13.5px] text-muted">No changes.</p>;
  return (
    <div className="overflow-hidden rounded-xl border border-line font-mono text-[12.5px] leading-[1.55]">
      {lines.map((l, i) => (
        <div key={i} className={`flex gap-2 px-2 py-0.5 ${DIFF_ROW[l.kind]}`}>
          <span aria-hidden="true" className="w-3 flex-none select-none">{DIFF_MARK[l.kind]}</span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]"><span className="sr-only">{DIFF_NAME[l.kind]}</span>{l.text}</span>
        </div>
      ))}
    </div>
  );
}

function Changes({ name, shown, others }: { name: string; shown: AgentDetail; others: number[] }) {
  const [against, setAgainst] = useState<number | undefined>(others.find((v) => v < shown.version) ?? others[0]);
  const { data: base, error } = useLoad(() => (against === undefined ? Promise.resolve(undefined) : getAgent(name, against)), [name, against], undefined);
  return (
    <section className={`${card} flex flex-col gap-3`}>
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Compare version {shown.version} with
        <select value={against} onChange={(e) => setAgainst(Number(e.target.value))} className="min-h-11 rounded-xl border border-line bg-surface px-3 text-[15px] text-ink">
          {others.map((v) => <option key={v} value={v}>Version {v}</option>)}
        </select>
      </label>
      {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      {base && (
        <>
          <details className="group"><summary className="min-h-11 cursor-pointer py-2.5 text-[14px] font-medium">Prompt changes</summary><Diff lines={lineDiff(base.prompt, shown.prompt)} /></details>
          <details className="group"><summary className="min-h-11 cursor-pointer py-2.5 text-[14px] font-medium">Rubric changes</summary><Diff lines={lineDiff(rubricLines(base.rubric), rubricLines(shown.rubric))} /></details>
        </>
      )}
    </section>
  );
}

function PromoteDialog({ agent, onClose, onDone }: { agent: AgentDetail; onClose: () => void; onDone: () => void }) {
  const { busy, error, go } = useAction(() => promoteAgent(agent.name, agent.version), onDone);
  return (
    <Modal title={`Promote ${agent.name}?`} onClose={onClose} onSubmit={go} action="Promote" busy={busy} error={error}>
      <p className="m-0 text-[14px]">Version {agent.version} will be allowed to run unattended, such as from webhooks.</p>
    </Modal>
  );
}

export function AgentsRoute({ hash }: { hash: string }) {
  const name = /^#\/agents\/([^/?]+)$/.exec(hash)?.[1];
  const decoded = name && (() => { try { return decodeURIComponent(name); } catch { return undefined; } })();
  return decoded ? <AgentView key={decoded} name={decoded} /> : <AgentList />;
}

function preloadedSkillsOf(def: Record<string, unknown>): string[] {
  const skills = (def.extensions as Record<string, Record<string, unknown>> | undefined)?.skills;
  return Array.isArray(skills?.preload) ? skills.preload.filter((s): s is string => typeof s === 'string') : [];
}

function PromptCard({ agent }: { agent: AgentDetail }) {
  if (agent.prompt) {
    return (
      <section className={card}>
        <details>
          <summary className="min-h-11 cursor-pointer py-2.5 text-[15px] font-semibold">Prompt</summary>
          <div className="md pb-2 text-[14px]"><Markdown text={agent.prompt} /></div>
        </details>
      </section>
    );
  }
  const preloaded = preloadedSkillsOf(agent.definition);
  return (
    <section className={card}>
      <h2 className="m-0 mb-1.5 font-sans text-[15px] font-semibold">Prompt</h2>
      <p className="m-0 text-[13.5px] text-muted">
        {preloaded.length ? `Uses preloaded ${preloaded.length === 1 ? 'skill' : 'skills'}: ${preloaded.join(', ')}` : 'No base prompt.'}
      </p>
    </section>
  );
}

function AgentHeader({ agent, isCurrent, onPromote }: { agent: AgentDetail; isCurrent: boolean; onPromote: () => void }) {
  return (
    <header className="flex flex-col gap-1.5 px-1">
      <div className="flex items-center gap-2">
        <h1 className="m-0 min-w-0 flex-1 text-[19px] [overflow-wrap:anywhere]">{agent.name}</h1>
        <VersionMark version={agent.version} {...MARK[agent.status]} />
      </div>
      {typeof agent.definition.description === 'string' && <p className="m-0 text-[14px] text-ink-2">{agent.definition.description}</p>}
      <p className="m-0 text-[12.5px] text-muted [overflow-wrap:anywhere]">{typeof agent.definition.model === 'string' ? agent.definition.model : DEFAULT}</p>
      {agent.status === 'draft' && isCurrent && (
        <button type="button" onClick={onPromote} className="mt-1 min-h-11 cursor-pointer self-start rounded-full border-0 bg-ink px-5 text-[14px] font-medium text-on-ink hover:bg-ink-2">Promote</button>
      )}
    </header>
  );
}

export function AgentView({ name }: { name: string }) {
  const [version, setVersion] = useState<number>();
  const [confirming, setConfirming] = useState(false);
  const { data: agent, error, reload } = useLoad<AgentDetail | undefined>(() => getAgent(name, version), [name, version], undefined);
  const current = agent && Math.max(...agent.versions.map((v) => v.version));
  const settings = agent ? Object.entries(agent.definition).filter(([k]) => !HIDDEN.has(k)) : [];
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-3 px-3 py-4 lg:py-8">
      <a href="#/agents" className="inline-flex min-h-11 items-center self-start text-[14px] text-link no-underline">‹ Agents</a>
      {error && <p role="alert" className="m-0 px-1 text-sm text-danger">Could not load {name}: {error}</p>}
      {agent && (
        <>
          <AgentHeader agent={agent} isCurrent={agent.version === current} onPromote={() => setConfirming(true)} />
          <PromptCard agent={agent} />
          <section className={card}>
            <h2 className="m-0 mb-2 font-sans text-[15px] font-semibold">Rubric</h2>
            {agent.rubric ? <div className="md text-[13.5px]"><Markdown text={rubricLines(agent.rubric)} /></div> : <p className="m-0 text-[13.5px] text-muted">This version has no rubric.</p>}
          </section>
          {settings.length > 0 && (
            <section className={`${card} flex flex-col gap-2`}>
              <h2 className="m-0 font-sans text-[15px] font-semibold">Settings</h2>
              <Fields entries={settings} />
            </section>
          )}
          <section>
            <h2 className={label}>Versions</h2>
            <div className="flex flex-wrap gap-2">
              {agent.versions.map((v) => (
                <button key={v.version} type="button" aria-pressed={v.version === agent.version} onClick={() => setVersion(v.version)} className="min-h-11 min-w-11 cursor-pointer rounded-full border border-line bg-surface px-4 text-[14px] text-ink aria-pressed:border-accent aria-pressed:bg-soft aria-pressed:font-semibold">
                  <VersionMark version={v.version} {...MARK[v.status]} />
                </button>
              ))}
            </div>
          </section>
          {agent.versions.length > 1 && <Changes key={agent.version} name={name} shown={agent} others={agent.versions.map((v) => v.version).filter((v) => v !== agent.version)} />}
          {confirming && <PromoteDialog agent={agent} onClose={() => setConfirming(false)} onDone={() => (setConfirming(false), reload())} />}
        </>
      )}
    </div>
  );
}
