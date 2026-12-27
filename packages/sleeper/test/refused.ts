import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { runWorkflow, WorkflowDoc, type Workflow } from '@quack/workflows';
import { withCardSession } from './helpers.ts';

/** Runs a job whose model host refuses the call; returns the outcome and the failed step. */
export const refusedRun = (workflow: Workflow, input: object) =>
  withCardSession(
    { workflow, responses: [fauxAssistantMessage('', { stopReason: 'error', errorMessage: '503 no slot free' })], prefix: 'quack-refused-', withJudge: false },
    async (s) => {
      const outcome = await runWorkflow(s.harness, s.root, workflow, JSON.stringify(input));
      return { outcome, failed: (await s.harness.snapshot(WorkflowDoc, s.root.id, ctx))!.steps.find((x) => x.status === 'failed') };
    },
  );
