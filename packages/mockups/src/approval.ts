import { createHash } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import { defineTool, GenerationTask, hook, LiveDoc, ROOT_CONVERSATION_ID, type ConversationId, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { Approvals, Artifacts, gated, hasPendingWork, latestSealed, unsubmitted, withdrawApprovals, type Approval, type ArtifactKind, type SealedArtifact } from '@quack/sdk';
import { MOCKUP_KIND, MOCKUP_PATH, parseMockupMeta } from './spec.ts';

export const MOCKUP_APPROVED_KIND = 'mockup.approved';
export const MOCKUP_CHANGES_KIND = 'mockup.changes';

type ProposedMockup = { version: number; hash?: string; title?: string };

const reply = (text: string, isError = false) => ({ output: [{ type: 'text' as const, text }], isError });
const textOf = (r: { output?: Array<{ type: string; text?: string }> }) => r.output?.map((p) => p.text ?? '').join('') ?? '';

function firstLine(reason: string): string {
  const cleaned = reason.replace(/```mockup-review[\s\S]*?```/g, '').trim();
  const line = cleaned.split('\n').map((l) => l.trim()).find(Boolean);
  if (line) return line.slice(0, 80);
  const count = (reason.match(/"anchor"\s*:/g) ?? []).length;
  return count ? `${count} review ${count === 1 ? 'comment' : 'comments'}` : 'Changes requested';
}

function buildDecisionArtifact(approvalId: string, item: Approval, versionIndex: number, now: number): { kind: string; sealed: SealedArtifact } {
  const args = item.args as ProposedMockup;
  const approved = item.verdict?.decision === 'approve';
  const kind = approved ? MOCKUP_APPROVED_KIND : MOCKUP_CHANGES_KIND;
  const note = approved ? `Approved v${args.version}` : (item.verdict?.reason ?? '');
  const content = JSON.stringify({
    version: args.version,
    ...(args.hash ? { hash: args.hash } : {}),
    ...(args.title ? { title: args.title } : {}),
    note,
    approval: approvalId,
  });
  return {
    kind,
    sealed: {
      kind,
      version: versionIndex,
      hash: createHash('sha256').update(content).digest('hex'),
      content,
      sealedAt: now,
      verdict: null,
      outcome: `v${args.version}`,
      summary: approved ? `Approved v${args.version}` : firstLine(note),
    },
  };
}

// Persists decided propose_mockup approvals into mockup.approved or mockup.changes artifacts.
async function reconcileMockupDecisions(api: ToolExecutionApi, ctx: Context): Promise<void> {
  await api.commit(async (tx) => {
    const approvals = (await tx.doc(Approvals, api.conversationId)).items;
    const artifacts = await tx.doc(Artifacts, api.conversationId);
    for (const [approvalId, item] of Object.entries(approvals)) {
      if (item.tool !== 'propose_mockup' || !item.verdict || item.withdrawn) continue;
      const targetKind = item.verdict.decision === 'approve' ? MOCKUP_APPROVED_KIND : MOCKUP_CHANGES_KIND;
      // Read back through the draft: `??=` returns the plain object, losing mutations.
      artifacts.kinds[targetKind] ??= { versions: [] };
      const bucket = artifacts.kinds[targetKind];
      const alreadyRecorded = bucket.versions.some((v) => (JSON.parse(v.content) as { approval?: string }).approval === approvalId);
      if (alreadyRecorded) continue;
      const { sealed } = buildDecisionArtifact(approvalId, item, bucket.versions.length + 1, api.now());
      bucket.versions.push(sealed);
    }
  }, ctx);
}

/** Withdraws open proposals for older mockup versions once a newer version is sealed. */
export async function supersedeMockupProposals(version: number, api: ToolExecutionApi, ctx: Context): Promise<void> {
  const older = (a: Approval) => a.tool === 'propose_mockup' && ((a.args as ProposedMockup).version ?? Infinity) < version;
  await api.commit(async (tx) => {
    withdrawApprovals(await tx.doc(Approvals, api.conversationId), (_, a) => older(a), {
      at: api.now(),
      reason: 'superseded',
      supersededBy: `${MOCKUP_KIND}:${version}`,
    });
  }, ctx);
}

const proposalTool = gated(defineTool({
  name: 'propose_mockup',
  description: 'propose_mockup',
  parameters: obj({}, { open: true }),
  async execute() { return reply('approved'); },
}) as ToolRegistration, { subject: (args) => ({ kind: MOCKUP_KIND, version: (args as ProposedMockup).version }) });

/** Puts a sealed mockup version up for approval in Mockup Studio and waits for Approve or Request changes. */
export async function proposeMockupVersion(sealed: SealedArtifact, api: ToolExecutionApi, ctx: Context): Promise<{ text: string; isError?: boolean }> {
  await reconcileMockupDecisions(api, ctx);
  const doc = await api.snapshot(Artifacts, api.conversationId, ctx);
  const newest = latestSealed(doc, MOCKUP_KIND);
  if (newest?.version !== sealed.version) {
    return { text: `Only the newest sealed mockup can be proposed; edit ${MOCKUP_PATH} and call submit_mockup.`, isError: true };
  }
  const { title } = parseMockupMeta(sealed.content);
  const label = title || 'UI mockup';
  const verdict = await proposalTool.execute({
    summary: `Approve ${label} v${sealed.version}`,
    title: label,
    version: sealed.version,
    hash: sealed.hash,
  } as never, api, ctx);
  await reconcileMockupDecisions(api, ctx);
  if (!verdict.isError) return { text: `Mockup v${sealed.version} ("${label}") is approved.` };
  const reason = textOf(verdict as never);
  const hasReview = reason.includes('```mockup-review');
  const next = hasReview
    ? `Apply every pinned comment in the mockup-review block above by editing ${MOCKUP_PATH} in place (preserve untouched sections), then call submit_mockup.`
    : `Apply the requested changes by editing ${MOCKUP_PATH} in place, then call submit_mockup.`;
  return { text: `${reason}\n\n${next}`, isError: true };
}

const MAX_UNSUBMITTED_RETRIES = 2;

/** Keeps the agent from ending a run while a mockup file edit is unsubmitted. */
export function awaitingMockupApproval(kind: ArtifactKind) {
  const retries = new Map<ConversationId, { run: string; count: number }>();
  return hook(GenerationTask, {
    async onYield(_answer, api, ctx) {
      if (api.conversationId !== ROOT_CONVERSATION_ID || await hasPendingWork(api, ctx)) return undefined;
      const run = String((await api.snapshot(LiveDoc, api.conversationId, ctx))?.run?.inputs[0] ?? '');
      const state = retries.get(api.conversationId);
      const count = state?.run === run ? state.count : 0;
      const doc = await api.snapshot(Artifacts, api.conversationId, ctx);
      const written = doc?.kinds[kind.kind]?.written;
      if (!written) return undefined;
      const last = latestSealed(doc, kind.kind);
      const why = (await unsubmitted(api, kind, ctx)) ?? (!last
        ? `${kind.path} has unsubmitted changes. Call ${kind.tool} so the person sees it in Mockup Studio.`
        : undefined);
      if (!why || count >= MAX_UNSUBMITTED_RETRIES) return undefined;
      retries.set(api.conversationId, { run, count: count + 1 });
      return { kind: 'continue', continue: why };
    },
  });
}
