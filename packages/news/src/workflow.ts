import { sealContent } from '@quack/sdk';
import { defineWorkflow, type Workflow } from '@quack/workflows';
import { newsReportKind } from './report.ts';

export const NEWS_PUBLISH_WORKFLOW = 'news.publish';

/** Deterministic zero-LLM workflow that validates and seals a published News Report as a `news.report` artifact. */
export function newsPublishWorkflow(): Workflow {
  return defineWorkflow({
    name: NEWS_PUBLISH_WORKFLOW,
    steps: [
      {
        name: 'seal',
        kind: 'code',
        async run({ input, api, ctx }) {
          const content = typeof input === 'string' ? input : JSON.stringify(input);
          const { artifact } = await sealContent(api, newsReportKind, content, ctx);
          return { kind: artifact.kind, version: artifact.version, hash: artifact.hash };
        },
      },
    ],
  });
}
