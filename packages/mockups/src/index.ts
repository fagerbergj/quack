import type { Context } from '@earendil-works/chord/context';
import { defineExtension, type Extension, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { artifactsExtension, deferTools, gate, isPlanningSessionKey, sealedVersion, setDefaultSessionTitle, type ArtifactKind, type GateVerdict, type SealedArtifact } from '@quack/sdk';
import { awaitingMockupApproval, proposeMockupVersion, supersedeMockupProposals } from './approval.ts';
import { askDesignQuestionTool } from './ask.ts';
import { previewScreenshotTool } from './screenshot.ts';
import { MOCKUP_KIND, MOCKUP_PATH, parseMockupMeta, summarizeMockup, validateMockupHtml } from './spec.ts';

export { designMockup } from './action.ts';
export { MOCKUP_PAGE_ROUTE, mockupRecordOf, mockupsApp, mockupVersionsOf, type MockupAppDeps, type MockupRecord, type MockupVersion, type MockupVersionStatus } from './app.ts';
export { MOCKUP_APPROVED_KIND, MOCKUP_CHANGES_KIND } from './approval.ts';
export { askDesignQuestionTool } from './ask.ts';
export { mockupDeclaration, mockupEvalAdapter, mockupRubric } from './eval.ts';
export { manifest } from './manifest.ts';
export { mockupSettingsProblems, previewScreenshotTool, renderPreviewScreenshots, wrapPreviewHtml, type PreviewCapture, type PreviewColorScheme, type PreviewViewport } from './screenshot.ts';
export { MOCKUP_KIND, MOCKUP_PATH, parseMockupMeta, summarizeMockup, validateMockupHtml, type MockupMeta } from './spec.ts';

const MOCKUP_SCHEMA = [
  'Write a single self-contained HTML5 document to artifacts/mockup.html (<= 200 KB).',
  'Requirements: <!doctype html>, non-empty <title>, visible <body> content, no external <script src>, <link rel="stylesheet">, @import, <iframe>, <object>, <embed>, or javascript: URLs.',
  'Add data-mockup-id="<section-name>" on major landmarks for click-to-comment anchoring, and use Mallard CSS variables (--color-canvas, --color-surface, --color-soft, --color-ink, --color-ink-2, --color-muted, --color-line, --color-accent) with [data-theme="dark"] support.',
].join('\n');

export const mockupKind: ArtifactKind = {
  kind: MOCKUP_KIND,
  path: MOCKUP_PATH,
  description: 'Self-contained interactive HTML/CSS UI prototype previewed in Mockup Studio.',
  schema: MOCKUP_SCHEMA,
  tool: 'submit_mockup',
  validate: validateMockupHtml,
  summarize: summarizeMockup,
};

let stopGate: (() => void) | undefined;

/** Session-side extension for Mockup Studio: design questions, workspace HTML sealing, and approval gate. */
export function mockupsSessionExtensions(opts: { deferred?: boolean } = {}): Extension[] {
  stopGate?.();
  stopGate = gate('artifact.sealed', async (event: { data: SealedArtifact }, host: { api?: ToolExecutionApi; ctx?: Context }): Promise<GateVerdict | undefined> => {
    if (event.data.kind !== MOCKUP_KIND || !host.api || !host.ctx) return undefined;
    await supersedeMockupProposals(event.data.version, host.api, host.ctx);
    const artifact = await sealedVersion(host.api, MOCKUP_KIND, event.data.version, host.ctx);
    if (!artifact) return undefined;
    const meta = parseMockupMeta(artifact.content);
    // A planning session keeps the title its trigger gave it; only a mockup session takes the mockup's title.
    if (meta.title && !isPlanningSessionKey(process.env.QUACK_SESSION_KEY)) await setDefaultSessionTitle(host.api, meta.title, host.ctx);
    const outcome = await proposeMockupVersion(artifact, host.api, host.ctx);
    return outcome.isError ? { kind: 'continue', feedback: outcome.text } : { kind: 'pass', note: outcome.text };
  }, { timeoutMs: 60 * 60_000 });
  return [
    defineExtension({
      name: 'mockups',
      tools: deferTools([askDesignQuestionTool as unknown as ToolRegistration, previewScreenshotTool() as unknown as ToolRegistration], opts.deferred),
      hooks: [awaitingMockupApproval(mockupKind)],
    }),
    artifactsExtension([mockupKind], { deferred: opts.deferred }),
  ];
}
