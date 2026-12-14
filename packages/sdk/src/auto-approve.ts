import type { Context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai';
import type { ConversationId, ToolExecutionApi, Tx } from '@earendil-works/pi-durable';
import { decide, type Resolver } from './decide.ts';
import type { Approval, AutoApprover, Verdict } from './gate.ts';

/** How a session handles gated tool approvals: always ask a person, or consult the decision model first. */
export type PermissionsMode = 'ask' | 'auto';

export const isPermissionsMode = (v: unknown): v is PermissionsMode => v === 'ask' || v === 'auto';

export const AUTO_APPROVE_MIN_CONFIDENCE = 0.85;

const USER_BUDGET_CHARS = 6_000;
const ARGS_BUDGET_CHARS = 6_000;
const SUBAGENT_PREFIX = /^\[Subagent [^\]]+\]/;

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}… [truncated]` : s);

async function rootHumanConversation(tx: Tx, start: ConversationId): Promise<ConversationId | undefined> {
  let id = start;
  for (let depth = 0; depth < 16; depth++) {
    const conv = await tx.conversation(id);
    if (!conv?.parent) return conv?.owner ? undefined : id;
    id = conv.parent.conversationId;
  }
  return undefined;
}

const userTextOf = (e: { kind: string; model?: readonly unknown[] }): string | undefined => {
  if (e.kind !== 'pi.user' || !e.model?.length) return undefined;
  const raw = (e.model[0] as { content?: Parameters<typeof contentText>[0] } | undefined)?.content;
  const text = raw ? contentText(raw).trim() : '';
  return text && !SUBAGENT_PREFIX.test(text) ? text : undefined;
};

async function firstHumanMessage(tx: Tx, rootId: ConversationId, beforeId: number | undefined): Promise<string | undefined> {
  let cursor: Parameters<typeof tx.scanEntries>[2];
  do {
    const page = await tx.scanEntries({ conversationId: rootId, order: 'ascending' }, 64, cursor);
    for (const e of page.items) {
      if (beforeId !== undefined && e.id >= beforeId) return undefined;
      const text = userTextOf(e);
      if (text) return text;
    }
    cursor = page.next;
  } while (cursor);
  return undefined;
}

/** Collects ONLY human-authored `pi.user` messages from the root conversation (bounded descending tail + opening goal). */
export async function collectUserMessages(api: ToolExecutionApi, ctx: Context): Promise<string[]> {
  const tail: string[] = [];
  let first: string | undefined;
  await api.commit(async (tx) => {
    const rootId = await rootHumanConversation(tx, api.conversationId);
    if (rootId === undefined) return;
    let cursor: Parameters<typeof tx.scanEntries>[2];
    let chars = 0;
    let earliestId: number | undefined;
    let stoppedEarly = false;
    do {
      const page = await tx.scanEntries({ conversationId: rootId, order: 'descending' }, 128, cursor);
      for (const e of page.items) {
        const text = userTextOf(e);
        if (!text) continue;
        tail.unshift(text);
        earliestId = e.id;
        chars += text.length;
        if (chars >= USER_BUDGET_CHARS + 2_000) { stoppedEarly = true; break; }
      }
      cursor = stoppedEarly ? undefined : page.next;
    } while (cursor);
    if (stoppedEarly) first = await firstHumanMessage(tx, rootId, earliestId);
  }, ctx);
  return first ? [first, ...tail] : tail;
}

function fitUserMessages(messages: readonly string[]): string {
  const joined = messages.map((m, i) => `[${i + 1}] ${m}`).join('\n\n');
  if (joined.length <= USER_BUDGET_CHARS) return joined;
  // Keep the opening goal plus as many recent turns as fit in the decision model's context budget.
  const first = `[1] ${clip(messages[0]!, 1_500)}`;
  const tail: string[] = [];
  let used = first.length + 32;
  for (let i = messages.length - 1; i >= 1; i--) {
    const line = `[${i + 1}] ${clip(messages[i]!, 2_000)}`;
    if (used + line.length > USER_BUDGET_CHARS && tail.length > 0) break;
    tail.unshift(line);
    used += line.length + 2;
  }
  return [first, ...(tail.length < messages.length - 1 ? ['[… earlier messages omitted …]'] : []), ...tail].join('\n\n');
}

/** Formats trusted human requests and the proposed gated call into compact evidence for the decision model. */
export function formatApprovalEvidence(userMessages: readonly string[], approval: Pick<Approval, 'tool' | 'args'>): string {
  const argsJson = clip(JSON.stringify(approval.args ?? null, null, 2), ARGS_BUDGET_CHARS);
  return [
    'Trusted human requests (only messages written by the person):',
    fitUserMessages(userMessages),
    '',
    'Proposed gated tool call:',
    `Tool: ${approval.tool}`,
    `Arguments:\n${argsJson}`,
  ].join('\n');
}

const QUESTION =
  'Should this gated tool call be auto-approved without interrupting the person? '
  + 'Choose "approve" ONLY if (1) the person explicitly requested or authorized this specific action in their trusted messages above, '
  + 'AND (2) the concrete targets and arguments strictly match the stated goal with no unintended scope expansion, surprise recipients, or unintended deletions. '
  + 'Choose "ask_person" whenever there is any ambiguity, risk, or lack of explicit authorization.';

export type AutoApproverOptions = {
  resolver: Resolver;
  isEnabled: () => boolean;
  minConfidence?: number;
};

/** Builds a fail-closed auto-approver backed by a decision model; artifact sign-offs (`subject`) are always left to a person. */
export function createAutoApprover(opts: AutoApproverOptions): AutoApprover {
  const minConfidence = opts.minConfidence ?? AUTO_APPROVE_MIN_CONFIDENCE;
  const approve: AutoApprover = async (id, approval, api, ctx): Promise<Verdict | undefined> => {
    if (approval.subject || !opts.isEnabled()) return undefined;
    const userMessages = await collectUserMessages(api, ctx);
    if (!userMessages.length) return undefined;
    const answer = await decide(
      api,
      {
        name: `auto-approve:${id}`,
        question: QUESTION,
        options: ['approve', 'ask_person'],
        evidence: formatApprovalEvidence(userMessages, approval),
        minConfidence,
      },
      [opts.resolver],
      ctx,
    );
    if (!answer || answer.choice !== 'approve' || !opts.isEnabled()) return undefined;
    const why = answer.reason.trim() || 'Matched explicit user request';
    return { decision: 'approve', reason: `[${answer.resolver}] ${why}`, by: { kind: 'auto' }, at: api.now() };
  };
  approve.isEnabled = opts.isEnabled;
  return approve;
}
