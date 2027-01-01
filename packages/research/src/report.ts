import type { Context } from '@earendil-works/chord/context';
import { ROOT_CONVERSATION_ID, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { factsOf, type Declaration, type Inputs, type Rubric } from '@quack/judge';
import { SourcesDoc, type ArtifactKind, type Found, type RecordedSession, type SourceRecord } from '@quack/sdk';
import { citedIds, fenced, findingItems, sectionBody, splitReport, type Section } from '@quack/sdk/report';
import { linksRetrieved, type FetchLog } from './links.ts';
import { CITATION_MARK } from './markdown.ts';
import { citedRepoRefs, liveVerifiedRepos, recordedVerifiedRepos, type VerifiedRepo } from './repos.ts';
import { styleChecks, styleDecls, styleScopes } from './style.ts';

export { citedIds, findingItems, sectionBody, splitReport };

const SECTIONS = ['summary', 'assumptions', 'findings'];
const heading = (s: string) => `## ${s[0].toUpperCase()}${s.slice(1)}`;

/** Why a required section is not there exactly once, naming the headings that look like it but do not count, so the writer can fix them. */
function sectionProblem(text: string, sections: Section[], s: string): string[] {
  const n = sections.filter((x) => x.name === s).length;
  if (n > 1) return [`"${heading(s)}" appears ${n} times; a report has one "${heading(s)}" section, so merge them`];
  if (n) return [];
  const near = fenced(text).filter(([line, code]) => !code && line.startsWith('#') && line.replace(/^#+/, '').trim().toLowerCase().startsWith(s)).map(([line]) => `"${line.trim()}"`);
  if (!near.length) return [`missing a "${heading(s)}" section`];
  return [`missing a "${heading(s)}" section: the heading must read exactly "${heading(s)}", once, and ${near.join(', ')} ${near.length > 1 ? 'do' : 'does'} not count`];
}

/** Structure problems, all at once; whether the citations and links are real is the judge's gate, since it needs the session's fetch log. */
export function validateReport(text: string): string[] {
  const { sections } = splitReport(text);
  const problems = SECTIONS.flatMap((s) => sectionProblem(text, sections, s));
  if (!citedIds(text).length && !citedRepoRefs(text).length) {
    problems.push('no source is cited; cite fetched sources as [s1], [s2] or cloned repo files as [repo:owner/repo/path]');
  }
  return problems;
}

const unmark = (s: string) => s.replace(CITATION_MARK, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim();

/** The first line of "## Summary", else the first heading; source marks and markdown are stripped. */
export function summarizeReport(text: string): string {
  const line = sectionBody(text, ['summary']).split('\n').map(unmark).find(Boolean);
  return line ?? unmark(/^#+ .+$/m.exec(text)?.[0] ?? '');
}

export const reportKind: ArtifactKind = {
  kind: 'research.report',
  path: 'artifacts/report.md',
  description: 'Cited research report with summary, assumptions, and findings.',
  schema: 'Write Markdown to artifacts/report.md starting with a concise "# <Title>" heading and exact headings "## Summary", "## Assumptions", and "## Findings" (each once), citing fetched sources as [s1] or cloned files as [repo:owner/repo/path].',
  tool: 'submit_report',
  validate: validateReport,
  summarize: summarizeReport,
};

/** The judge's named texts: the report whole, and the fetch/clone log it may link to. */
export function inputsOf(report: string, sources: SourceRecord[], found: Found[], repos: VerifiedRepo[] = [], noWorkspace = false): Inputs {
  const log: FetchLog = {
    fetched: sources.map((s) => ({ id: s.id, url: s.url, ...(s.asked && { asked: s.asked }) })),
    found: found.map((f) => f.url),
    ...(repos.length && { repos }),
    ...(noWorkspace && { noWorkspace: true }),
  };
  return { report, log: JSON.stringify(log) };
}

export function reportInputs() {
  return async (api: ToolExecutionApi, sealed: { content: string }, ctx: Context): Promise<Inputs> => {
    const doc = await api.snapshot(SourcesDoc, ROOT_CONVERSATION_ID, ctx);
    const repos = await liveVerifiedRepos(api, sealed.content, ctx);
    return inputsOf(sealed.content, doc?.sources ?? [], doc?.found ?? [], repos);
  };
}

/** The same inputs from a recording, as they stood when the report was sealed: pages fetched or found later were not in the log yet. */
export async function recordedReportInputs(session: RecordedSession, content: string): Promise<Inputs> {
  const sealed = session.artifacts[reportKind.kind]?.findLast((v) => v.content === content);
  if (!sealed) throw new Error('the report is not a version this session sealed, so what it had fetched by then is unknown');
  const doc = (session.docs['research.sources'] ?? {}) as unknown as { sources?: SourceRecord[]; found?: Found[] };
  const { repos, noWorkspace } = await recordedVerifiedRepos(session, content, sealed.sealedAt);
  return inputsOf(content, (doc.sources ?? []).filter((s) => s.fetchedAt <= sealed.sealedAt), (doc.found ?? []).filter((f) => f.at <= sealed.sealedAt), repos, noWorkspace);
}

/** The report's parsed form, as the research report artifact contract states it: its sections by name, the ids it cites and its findings. */
export function parseReport(report: string): { sections: Record<string, string>; citedIds: string[]; findings: Array<{ first: string; text: string }> } {
  const keys = [...new Set(splitReport(report).sections.map((s) => s.name))];
  return { sections: Object.fromEntries(keys.map((k) => [k, sectionBody(report, [k])])), citedIds: citedIds(report), findings: findingItems(report) };
}

/** How each model check of researchRubric is asked; the facts scope only carries the fetch log to the link gate. */
export const reportDeclaration: Declaration = {
  scopes: { facts: { split: { name: 'whole', from: 'log' }, piece: 'facts' }, ...styleScopes },
  checks: styleDecls,
};

// Style is feedback: the 8 held-out prod reports score 0.75 to 1 under Clef, and a report full of style problems scores well under 0.6.
export const researchRubric: Rubric = {
  name: 'research.report',
  version: 16,
  threshold: 0.6,
  criteria: [
    { id: 'links', checks: [{ id: 'links_retrieved', label: 'Links a page it never fetched or found', weight: 'gate', code: (report, ev) => linksRetrieved(report, factsOf<FetchLog>(ev)) }] },
    { id: 'style', checks: styleChecks },
  ],
};
