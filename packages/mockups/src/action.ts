import { randomUUID } from 'node:crypto';
import { obj, str } from '@earendil-works/pi-schema';
import { submitToSession, type Action } from '@quack/sdk';

const params = obj({
  description: str({ minLength: 1, description: 'The screen, flow, or interface to mock up, including who uses it and key actions' }),
}, { open: true });

function draftTitle(description: string): string {
  const first = description.replace(/\s+/g, ' ').trim().split(/(?<=[^\s]):\s|\.\s|\s\(/)[0]!;
  return first.length <= 60 ? first : `${first.slice(0, 60).replace(/\s+\S*$/, '')}…`;
}

/** Home action that launches a Mockup Studio session (`mockups:<uuid>`) with the mockups agent. */
export const designMockup: Action<typeof params> = {
  name: 'design_mockup',
  summary: 'Design an interactive HTML/CSS UI mockup in Mockup Studio with live Desktop/Mobile and Light/Dark preview, click-to-comment review, and approval',
  params,
  async start({ description }, ctx) {
    const id = randomUUID();
    const session = `mockups:${id}`;
    const title = draftTitle(description);
    const res = await submitToSession(
      ctx.distributorUrl,
      { key: session, agent: 'mockups', title, requestId: `home-mockup:${id}`, input: description },
      ctx.fetch,
    );
    if (!res.ok) throw new Error(`the distributor refused the mockup session: HTTP ${res.status}`);
    return { session, title };
  },
};
