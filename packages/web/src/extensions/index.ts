import type { Extension } from '../extension.ts';
import { computerUseExtension } from './computer-use/index.ts';
import { contracts } from './contracts/index.ts';
import { doctorExtension } from './doctor/index.ts';
import { evalExt } from './eval/index.ts';
import { github } from './github.ts';
import { googleExtension } from './google/index.ts';
import { homelabExtension } from './homelab/index.ts';
import { memoryExtension } from './memory/index.ts';
import { mockupsExtension } from './mockups/index.ts';
import { newsExtension } from './news/index.ts';
import { remarkable } from './remarkable/index.ts';
import { research } from './research.tsx';
import { sentryExtension } from './sentry/index.ts';
import { automations } from './automations/index.ts';
import { sleeper } from './sleeper/index.ts';
import { subagent } from './subagent.tsx';

// A new extension adds one import and one entry; session kinds match in this order.
export const EXTENSIONS: Extension[] = [github, research, sleeper, remarkable, automations, contracts, mockupsExtension, newsExtension, evalExt, memoryExtension, googleExtension, doctorExtension, homelabExtension, sentryExtension, computerUseExtension, subagent];
