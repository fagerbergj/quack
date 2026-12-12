import { createHash } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import { defineTool, GenerationTask, hook, LiveDoc, ROOT_CONVERSATION_ID, type ConversationId, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { Artifacts, latestSealed, sealedVersion, unsubmitted, type ArtifactKind, type SealedArtifact } from './artifacts.ts';
import { Approvals, gated, withdrawApprovals, type Approval } from './gate.ts';
import type { GateVerdict } from './gates.ts';
import { hasPendingWork } from './signals.ts';
import { setDefaultSessionTitle } from './title.ts';

type ProposalArgs = { version: number; hash?: string; title?: string };

export type ArtifactApprovalSpec = {
  kind: ArtifactKind;
  /** Tool name shown on the approval ask (e.g. `propose_mockup`, `propose_plan`). */
  toolName: string;
  approvedKind: string;
  changesKind: string;
  /** Extracts a short display label for a sealed artifact. */
  labelOf: (sealed: SealedArtifact) => string;
  /** Formats the summary shown on the approval card. */
  summaryOf: (label: string, version: number) => string;
  /** Optional one-line summary extractor for rejected/changes-requested decision records. */
  changesSummary?: (reason: string) => string;
  /** Message returned to the agent when the artifact is approved. */
  approvedMessage: (label: string, version: number) => string;
  /** Message returned to the agent when changes are requested. */
  changesMessage: (reason: string) => string;
  /** Error message if an older sealed version is proposed instead of the newest. */
  staleMessage?: string;
};

const reply = (text: string, isError = false) => ({ output: [{ type: 'text' as const, text }], isError });
const textOf = (r: { output?: Array<{ type: string; text?: string }> }) => r.output?.map((p) => p.text ?? '').join('') ?? '';

function defaultChangesSummary(reason: string): string {
  const line = reason.split('\n').map((l) => l.trim()).find(Boolean);
  return line ? line.slice(0, 80) : 'Changes requested';
}

function decisionArtifact(spec: ArtifactApprovalSpec, approvalId: string, item: Approval, versionIndex: number, now: number): SealedArtifact {
  const args = item.args as ProposalArgs;
  const approved = item.verdict?.decision === 'approve';
  const kind = approved ? spec.approvedKind : spec.changesKind;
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
    version: versionIndex,
    hash: createHash('sha256').update(content).digest('hex'),
    content,
    sealedAt: now,
    verdict: null,
    outcome: `v${args.version}`,
    summary: approved ? `Approved v${args.version}` : (spec.changesSummary ?? defaultChangesSummary)(note),
  };
}

/** Builds reusable approval reconciliation, proposal superseding, and `artifact.sealed` gate handlers for a reviewable artifact kind. */
export function createArtifactApproval(spec: ArtifactApprovalSpec) {
  const proposalTool = gated(defineTool({
    name: spec.toolName,
    description: spec.toolName,
    parameters: obj({}, { open: true }),
    async execute() { return reply('approved'); },
  }) as ToolRegistration, { subject: (args) => ({ kind: spec.kind.kind, version: (args as ProposalArgs).version }) });

  async function reconcile(api: ToolExecutionApi, ctx: Context): Promise<void> {
    await api.commit(async (tx) => {
      const approvals = (await tx.doc(Approvals, api.conversationId)).items;
      const artifacts = await tx.doc(Artifacts, api.conversationId);
      for (const [approvalId, item] of Object.entries(approvals)) {
        if (item.tool !== spec.toolName || !item.verdict || item.withdrawn) continue;
        const targetKind = item.verdict.decision === 'approve' ? spec.approvedKind : spec.changesKind;
        // Read back through the draft: `??=` returns the plain object, losing mutations.
        artifacts.kinds[targetKind] ??= { versions: [] };
        const bucket = artifacts.kinds[targetKind];
        if (bucket.versions.some((v) => (JSON.parse(v.content) as { approval?: string }).approval === approvalId)) continue;
        bucket.versions.push(decisionArtifact(spec, approvalId, item, bucket.versions.length + 1, api.now()));
      }
    }, ctx);
  }

  async function supersede(version: number, api: ToolExecutionApi, ctx: Context): Promise<void> {
    const older = (a: Approval) => a.tool === spec.toolName && ((a.args as ProposalArgs).version ?? Infinity) < version;
    await api.commit(async (tx) => {
      withdrawApprovals(await tx.doc(Approvals, api.conversationId), (_, a) => older(a), {
        at: api.now(),
        reason: 'superseded',
        supersededBy: `${spec.kind.kind}:${version}`,
      });
    }, ctx);
  }

  async function propose(sealed: SealedArtifact, api: ToolExecutionApi, ctx: Context): Promise<{ text: string; isError?: boolean }> {
    await reconcile(api, ctx);
    const newest = latestSealed(await api.snapshot(Artifacts, api.conversationId, ctx), spec.kind.kind);
    if (newest?.version !== sealed.version) {
      return { text: spec.staleMessage ?? `Only the newest sealed ${spec.kind.kind} can be proposed.`, isError: true };
    }
    const label = spec.labelOf(sealed);
    const verdict = await proposalTool.execute({
      summary: spec.summaryOf(label, sealed.version),
      title: label,
      version: sealed.version,
      hash: sealed.hash,
    } as never, api, ctx);
    await reconcile(api, ctx);
    if (!verdict.isError) return { text: spec.approvedMessage(label, sealed.version) };
    return { text: spec.changesMessage(textOf(verdict as never)), isError: true };
  }

  function sealGate() {
    return async (event: { data: SealedArtifact }, host: { api?: ToolExecutionApi; ctx?: Context }): Promise<GateVerdict | undefined> => {
      if (event.data.kind !== spec.kind.kind || !host.api || !host.ctx) return undefined;
      await supersede(event.data.version, host.api, host.ctx);
      const artifact = await sealedVersion(host.api, spec.kind.kind, event.data.version, host.ctx);
      if (!artifact) return undefined;
      const title = spec.labelOf(artifact);
      if (title) await setDefaultSessionTitle(host.api, title, host.ctx);
      const outcome = await propose(artifact, host.api, host.ctx);
      return outcome.isError ? { kind: 'continue', feedback: outcome.text } : { kind: 'pass', note: outcome.text };
    };
  }

  return { reconcile, supersede, propose, sealGate };
}

const MAX_UNSUBMITTED_RETRIES = 2;

/** Prevents the agent from ending a run while workspace edits to `kind.path` remain unsubmitted. */
export function awaitingArtifactSubmission(kind: ArtifactKind, firstNudge: string) {
  const retries = new Map<ConversationId, { run: string; count: number }>();
  return hook(GenerationTask, {
    async onYield(_answer, api, ctx) {
      if (api.conversationId !== ROOT_CONVERSATION_ID || await hasPendingWork(api, ctx)) return undefined;
      const run = String((await api.snapshot(LiveDoc, api.conversationId, ctx))?.run?.inputs[0] ?? '');
      const state = retries.get(api.conversationId);
      const count = state?.run === run ? state.count : 0;
      const doc = await api.snapshot(Artifacts, api.conversationId, ctx);
      if (!doc?.kinds[kind.kind]?.written) return undefined;
      const last = latestSealed(doc, kind.kind);
      const why = (await unsubmitted(api, kind, ctx)) ?? (!last ? firstNudge : undefined);
      if (!why || count >= MAX_UNSUBMITTED_RETRIES) return undefined;
      retries.set(api.conversationId, { run, count: count + 1 });
      return { kind: 'continue', continue: why };
    },
  });
}
