import type { ConfigFieldDef, ExtensionManifest } from '@quack/sdk';
import { tracesFromEnv } from './session.ts';

const TRACES_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'baseUrl',
    label: 'Langfuse base URL',
    description: 'Origin URL of the Langfuse server receiving OTLP session traces.',
    kind: 'url',
    section: 'essential',
    required: true,
    placeholder: 'https://traces.example.com',
    envVar: 'LANGFUSE_BASE_URL',
    envOnly: true,
    aliases: ['langfuse', 'otel', 'telemetry', 'observability'],
  },
  {
    key: 'publicKey',
    label: 'Langfuse public key',
    description: 'Project public key used for OTLP trace authentication.',
    kind: 'string',
    section: 'essential',
    required: true,
    placeholder: 'pk-lf-...',
    envVar: 'LANGFUSE_PUBLIC_KEY',
    envOnly: true,
    aliases: ['langfuse', 'otel'],
  },
  {
    key: 'secretKey',
    label: 'Langfuse secret key',
    description: 'Project secret key used for OTLP trace authentication.',
    kind: 'secret',
    section: 'essential',
    required: true,
    envVar: 'LANGFUSE_SECRET_KEY',
    aliases: ['langfuse', 'otel', 'telemetry key'],
  },
];

export const manifest: ExtensionManifest = {
  name: 'traces',
  description: 'Records session activity traces for debugging and performance',
  // Public-safe: write-only telemetry sink; reads no personal data or secrets into the session.
  trust: 'public',
  deployment: true,
  configSchema: TRACES_CONFIG_SCHEMA,
  env: ['LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY'],
  proxiedServices: [{ name: 'LANGFUSE', urlEnv: 'LANGFUSE_BASE_URL', secretEnv: 'LANGFUSE_SECRET_KEY', userEnv: 'LANGFUSE_PUBLIC_KEY', userPlaceholder: 'session', auth: 'basic' }],
  session: () => tracesFromEnv(),
};
