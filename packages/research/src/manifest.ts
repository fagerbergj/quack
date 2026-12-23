import type { ConfigFieldDef, ExtensionManifest } from '@quack/sdk';
import { researchQuestion } from './action.ts';
import { researchConfigProblems, researchSessionExtensions } from './index.ts';
import { recordedReportInputs, reportDeclaration, reportKind, researchRubric } from './report.ts';
import type { ResearchConfig } from './tools.ts';

const RESEARCH_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'exaApiKey',
    label: 'Exa API key',
    description: 'API key used by web_search to query Exa.',
    kind: 'secret',
    section: 'essential',
    required: true,
    envVar: 'QUACK_EXA_API_KEY',
    aliases: ['exa', 'web search', 'search api key'],
  },
  {
    key: 'exaUrl',
    label: 'Exa API URL',
    description: 'Override the Exa API base URL.',
    kind: 'url',
    section: 'advanced',
    default: 'https://api.exa.ai',
    placeholder: 'https://api.exa.ai',
    envVar: 'QUACK_EXA_URL',
    envOnly: true,
    aliases: ['exa', 'search endpoint'],
  },
  {
    key: 'maxFetchBytes',
    label: 'Max fetch size (bytes)',
    description: 'Maximum response body size allowed for web_fetch.',
    kind: 'number',
    section: 'advanced',
    default: 5_000_000,
    placeholder: '5000000',
    aliases: ['web fetch', 'download limit'],
  },
  {
    key: 'report',
    label: 'Enable cited reports',
    description: 'Install the submit_report artifact and judge rubric for research sessions.',
    kind: 'boolean',
    section: 'advanced',
    default: true,
    aliases: ['research report', 'rubric'],
  },
];

export const manifest: ExtensionManifest = {
  name: 'research',
  description: 'Deep web research workflows with cited report artifacts',
  trust: 'public',
  optional: ['judge'],
  validate: researchConfigProblems,
  configSchema: RESEARCH_CONFIG_SCHEMA,
  actions: [researchQuestion],
  env: ['QUACK_EXA_API_KEY'],
  proxiedServices: [{ name: 'QUACK_EXA', urlEnv: 'QUACK_EXA_URL', defaultUrl: 'https://api.exa.ai', secretEnv: 'QUACK_EXA_API_KEY', header: 'x-api-key' }],
  evalAdapters: [{ kind: reportKind.kind, judge: { rubric: researchRubric, declaration: reportDeclaration, inputs: recordedReportInputs } }],
  artifactNotifications: [{ kind: reportKind.kind, label: 'Research done' }],
  session: (config) => researchSessionExtensions(config as ResearchConfig),
};
