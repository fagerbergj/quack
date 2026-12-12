import { awaitingArtifactSubmission, createArtifactApproval, type ArtifactKind } from '@quack/sdk';

export const PLAN_KIND = 'implementation.plan';
export const PLAN_PATH = 'artifacts/plan.md';
export const PLAN_APPROVED_KIND = 'implementation.plan.approved';
export const PLAN_CHANGES_KIND = 'implementation.plan.changes';

export const REQUIRED_PLAN_SECTIONS = ['Goal', 'Approach', 'Files & Changes', 'Verification'] as const;
const MAX_PLAN_BYTES = 100 * 1024;

export type PlanSection = { heading: string; slug: string; body: string };
export type ParsedPlan = { title: string; sections: PlanSection[] };

const slugOf = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';
const normHeading = (heading: string) => heading.trim().toLowerCase().replace(/\s+/g, ' ');

/** Parses an implementation plan's top-level `# Title` and `## Section` blocks, ignoring headings inside code fences. */
export function parsePlan(markdown: string): ParsedPlan {
  let title = '';
  const sections: PlanSection[] = [];
  let current: { heading: string; lines: string[] } | undefined;
  let fenced = false;

  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*```/.test(line)) { fenced = !fenced; current?.lines.push(line); continue; }
    if (!fenced) {
      const h1 = /^#\s+(.+)$/.exec(line);
      if (h1 && !title) { title = h1[1]!.trim(); continue; }
      const h2 = /^##\s+(.+)$/.exec(line);
      if (h2) {
        if (current) sections.push({ heading: current.heading, slug: slugOf(current.heading), body: current.lines.join('\n').trim() });
        current = { heading: h2[1]!.trim(), lines: [] };
        continue;
      }
    }
    current?.lines.push(line);
  }
  if (current) sections.push({ heading: current.heading, slug: slugOf(current.heading), body: current.lines.join('\n').trim() });
  return { title, sections };
}

/** Validates an `implementation.plan` document and returns every schema problem in one pass. */
export function validatePlan(markdown: string): string[] {
  if (!markdown.trim()) return ['implementation plan is empty'];
  const problems: string[] = [];
  if (Buffer.byteLength(markdown, 'utf8') > MAX_PLAN_BYTES) {
    problems.push(`implementation plan exceeds the ${MAX_PLAN_BYTES / 1024} KB limit`);
  }
  const { title, sections } = parsePlan(markdown);
  if (!title) problems.push('start with a top-level "# <Title>" heading naming the change');
  const byName = new Map(sections.map((s) => [normHeading(s.heading), s.body]));
  for (const req of REQUIRED_PLAN_SECTIONS) {
    const body = byName.get(normHeading(req));
    if (body === undefined) problems.push(`missing required "## ${req}" section`);
    else if (!body.trim()) problems.push(`"## ${req}" section is empty`);
  }
  return problems;
}

/** One-line summary stored on the sealed implementation plan version. */
export const summarizePlan = (markdown: string): string => parsePlan(markdown).title || 'Implementation plan';

const PLAN_SCHEMA = [
  `Write a concise Markdown implementation plan to ${PLAN_PATH} (<= 100 KB).`,
  'Required structure:',
  '# <Short title of the change>',
  '## Goal — what problem is solved and the acceptance criteria.',
  '## Approach — architectural decisions, edge cases, and trade-offs.',
  '## Files & Changes — exact files to add/modify and what changes in each.',
  '## Verification — concrete commands, tests, and checks to run.',
].join('\n');

export const planKind: ArtifactKind = {
  kind: PLAN_KIND,
  path: PLAN_PATH,
  description: 'Structured Markdown implementation plan reviewed and approved before coding begins.',
  schema: PLAN_SCHEMA,
  tool: 'submit_plan',
  validate: validatePlan,
  summarize: summarizePlan,
};

function planChangesSummary(reason: string): string {
  const cleaned = reason.replace(/```plan-review[\s\S]*?```/g, '').trim();
  const line = cleaned.split('\n').map((l) => l.trim()).find(Boolean);
  if (line) return line.slice(0, 80);
  const count = (reason.match(/"section"\s*:/g) ?? []).length;
  return count ? `${count} plan ${count === 1 ? 'comment' : 'comments'}` : 'Changes requested';
}

const approval = createArtifactApproval({
  kind: planKind,
  toolName: 'propose_plan',
  approvedKind: PLAN_APPROVED_KIND,
  changesKind: PLAN_CHANGES_KIND,
  labelOf: (sealed) => parsePlan(sealed.content).title || 'Implementation plan',
  summaryOf: (label, version) => `Approve plan: ${label} (v${version})`,
  changesSummary: planChangesSummary,
  approvedMessage: (label, version) => `Implementation plan v${version} ("${label}") is approved. Planning is complete; briefly confirm and stop so implementation can continue.`,
  changesMessage: (reason) => `${reason}\n\nRevise ${PLAN_PATH} in place to address the feedback above, then call submit_plan (or deliver_artifact with type "${PLAN_KIND}").`,
  staleMessage: `Only the newest sealed plan can be proposed; edit ${PLAN_PATH} and call submit_plan.`,
});

export const supersedePlanProposals = approval.supersede;
export const proposePlanVersion = approval.propose;
export const planSealGate = approval.sealGate;

/** Keeps the agent from ending a run while edits to `artifacts/plan.md` remain unsubmitted. */
export const awaitingPlanApproval = (kind: ArtifactKind) =>
  awaitingArtifactSubmission(kind, `${kind.path} has unsubmitted changes. Call ${kind.tool ?? 'deliver_artifact'} so the person can review and approve the plan.`);
