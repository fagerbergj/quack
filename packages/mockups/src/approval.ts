import { awaitingArtifactSubmission, createArtifactApproval, type ArtifactKind } from '@quack/sdk';
import { MOCKUP_KIND, MOCKUP_PATH, parseMockupMeta } from './spec.ts';

export const MOCKUP_APPROVED_KIND = 'mockup.approved';
export const MOCKUP_CHANGES_KIND = 'mockup.changes';

function mockupChangesSummary(reason: string): string {
  const cleaned = reason.replace(/```mockup-review[\s\S]*?```/g, '').trim();
  const line = cleaned.split('\n').map((l) => l.trim()).find(Boolean);
  if (line) return line.slice(0, 80);
  const count = (reason.match(/"anchor"\s*:/g) ?? []).length;
  return count ? `${count} review ${count === 1 ? 'comment' : 'comments'}` : 'Changes requested';
}

const mockupStub: ArtifactKind = { kind: MOCKUP_KIND, path: MOCKUP_PATH, tool: 'submit_mockup' };

const approval = createArtifactApproval({
  kind: mockupStub,
  toolName: 'propose_mockup',
  approvedKind: MOCKUP_APPROVED_KIND,
  changesKind: MOCKUP_CHANGES_KIND,
  labelOf: (sealed) => parseMockupMeta(sealed.content).title || 'UI mockup',
  summaryOf: (label, version) => `Approve ${label} v${version}`,
  changesSummary: mockupChangesSummary,
  approvedMessage: (label, version) => `Mockup v${version} ("${label}") is approved.`,
  changesMessage: (reason) => {
    const next = reason.includes('```mockup-review')
      ? `Apply every pinned comment in the mockup-review block above by editing ${MOCKUP_PATH} in place (preserve untouched sections), then call submit_mockup.`
      : `Apply the requested changes by editing ${MOCKUP_PATH} in place, then call submit_mockup.`;
    return `${reason}\n\n${next}`;
  },
  staleMessage: `Only the newest sealed mockup can be proposed; edit ${MOCKUP_PATH} and call submit_mockup.`,
});

/** Withdraws open proposals for older mockup versions once a newer version is sealed. */
export const supersedeMockupProposals = approval.supersede;

/** Puts a sealed mockup version up for approval in Mockup Studio and waits for Approve or Request changes. */
export const proposeMockupVersion = approval.propose;

/** Keeps the agent from ending a run while a mockup file edit is unsubmitted. */
export const awaitingMockupApproval = (kind: ArtifactKind) =>
  awaitingArtifactSubmission(kind, `${kind.path} has unsubmitted changes. Call ${kind.tool} so the person sees it in Mockup Studio.`);
