import { createElement, Suspense } from 'react';
import type { SealedArtifact } from '../../api.ts';
import { BLUE, lazyPick, plain, type Extension } from '../../extension.ts';
import { VersionMark } from '../../StatusIcon.tsx';
import { mockupRecords, mockupRowOf, mockupVersions, standOf } from './api.ts';

const loadStudio = () => import('./Studio.tsx');
const Mockups = lazyPick(() => import('./Mockups.tsx'), 'Mockups');
const MockupStudio = lazyPick(loadStudio, 'MockupStudio');
const ApprovedMockup = lazyPick(loadStudio, 'ApprovedMockup');
const ChangesRequestedCard = lazyPick(loadStudio, 'ChangesRequestedCard');
const StandaloneMockup = lazyPick(loadStudio, 'StandaloneMockup');

const KIND = 'mockup.html';
const NAMES: Record<string, string> = { 'mockup.approved': 'Approval', 'mockup.changes': 'Changes requested' };
// Layout frame icon: outer window + top bar + sidebar split.
const ICON = 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-13ZM4 9h16M9.5 9v11';

const parseApproved = (content: string) => {
  try {
    const r = JSON.parse(content) as { version?: unknown; hash?: unknown; title?: unknown };
    return typeof r.version === 'number'
      ? { version: r.version, hash: typeof r.hash === 'string' ? r.hash : undefined, title: typeof r.title === 'string' ? r.title : undefined }
      : undefined;
  } catch {
    return undefined;
  }
};

const renderCard = (a: SealedArtifact) => {
  if (a.kind === 'mockup.approved' && a.content !== undefined) {
    const rec = parseApproved(a.content);
    return rec ? createElement(Suspense, { key: a.version, fallback: null }, createElement(ApprovedMockup, { approval: rec })) : undefined;
  }
  if (a.kind === 'mockup.changes' && a.content !== undefined) {
    return createElement(Suspense, { key: a.version, fallback: null }, createElement(ChangesRequestedCard, { content: a.content }));
  }
  if (a.kind === KIND && a.content !== undefined) {
    return createElement(Suspense, { key: a.version, fallback: null }, createElement(StandaloneMockup, { html: a.content }));
  }
  return undefined;
};

export const mockupsExtension: Extension = {
  artifact: (a) => (a.kind === KIND ? { name: 'Mockup' } : NAMES[a.kind] ? { name: NAMES[a.kind]! } : undefined),
  card: renderCard,
  listRow: ([a]) => (a?.session.startsWith('mockups:') ? { open: KIND, line: null } : undefined),
  listRows: async (rows) => {
    const records = await mockupRecords();
    return new Map(
      rows
        .filter((r) => r.key.startsWith('mockups:') || records.has(r.key))
        .map((r) => {
          const item = mockupRowOf(r, records.get(r.key));
          return [r.key, { line: 'UI mockup', end: createElement(VersionMark, { version: item.version, mark: item.mark, label: item.status }) }];
        }),
    );
  },
  standing: (key, kind) => (kind === KIND ? mockupVersions(key).then((m) => m && standOf(m)) : undefined),
  studio: {
    match: (key) => key.startsWith('mockups:'),
    kinds: [KIND],
    label: 'Mockup',
    owns: (a) => a.tool === 'propose_mockup',
    Pane: MockupStudio,
  },
  nav: { route: 'mockups', label: 'Mockups', icon: ICON, page: Mockups },
  session: {
    label: 'mockup',
    match: (r) => r.key.startsWith('mockups:'),
    icon: ICON,
    tint: BLUE,
    name: (r) => plain(r.title ?? 'New mockup'),
    words: () => ({ run: 'Designing mockup', done: 'Mockup ready', none: 'Starting' }),
  },
  steps: {
    submit_mockup: () => 'Submitting mockup for preview',
    ask_design_question: () => 'Asking a design question',
  },
};
