import type { Context } from '@earendil-works/chord/context';
import { defineDoc, ROOT_CONVERSATION_ID, type ToolExecutionApi } from '@earendil-works/pi-durable';

/** An operator-facing alert raised by an extension (e.g. exhausted third-party API credits), emitted on the lifecycle channel. */
export type Alert = {
  id: string;
  type: string;
  title: string;
  body: string;
  dedupeKey?: string;
  url?: string;
  at: number;
};

export type AlertInput = Omit<Alert, 'at'>;
export type AlertsDoc = { items: Alert[] };

/** Session-scoped operator alerts stored on ROOT_CONVERSATION_ID so subagent tool calls flow out the root lifecycle stream. */
export const Alerts = defineDoc<AlertsDoc>({
  kind: 'quack.alerts',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

/** Records an alert once per id on the root conversation; re-raising the same id in the same session is a no-op. */
export async function raiseAlert(api: ToolExecutionApi, input: AlertInput, ctx: Context): Promise<void> {
  await api.commit(async (tx) => {
    const doc = await tx.doc(Alerts, ROOT_CONVERSATION_ID);
    if (doc.items.some((a) => a.id === input.id)) return;
    doc.items = [...doc.items, { ...input, at: api.now() }];
  }, ctx);
}
