import { defineTool } from '@earendil-works/pi-durable';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';
import { decide, person } from '@quack/sdk';

const params = obj({
  id: str({ pattern: '^[a-z][a-z0-9-]*$', description: 'Short slug for this design question, e.g. "nav-layout"' }),
  question: str({ minLength: 1, description: 'One concise UX or visual design question' }),
  context: opt(str({ minLength: 1, description: '1-2 sentences explaining how this changes the screen' })),
  options: arr(str({ minLength: 1, maxLength: 80 }), { minItems: 2, description: 'Short choices, recommended option first' }),
}, { open: true });

/** Asks one focused UI design question with the recommended choice listed first. */
export const askDesignQuestionTool = defineTool({
  name: 'ask_design_question',
  description: 'Ask the person one focused UX or layout question when the brief leaves an important design choice open. Put your recommended choice first in options.',
  parameters: params,
  replay: 'safe',
  async execute({ id, question, context, options }, api, ctx) {
    const choices = [...new Set([...options, 'You decide'])];
    const picked = await decide(
      api,
      { name: id, question, options: choices, evidence: context, detail: context, suggested: 0, freeText: true },
      [person(ctx.abortSignal)],
      ctx,
    );
    if (!picked) return { output: [{ type: 'text', text: 'No answer received.' }], isError: true };
    const value = picked.text ?? (picked.choice === 'You decide' ? `Use recommended: ${choices[0]}` : picked.choice);
    return { output: [{ type: 'text', text: `Design answer: ${value}${picked.note ? ` (${picked.note})` : ''}` }] };
  },
});
