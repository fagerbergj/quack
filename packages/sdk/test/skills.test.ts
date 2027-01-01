import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable';
import { ActiveSkills, duplicateTargetProblems, loadAgentBundles, loadSkillsDir, parseSkillMarkdown, resolveTargetBundle, skillsExtension, skillsOf, type WorkflowBundle } from '../src/index.ts';
import { tempDirs } from '../src/testing.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const BRIEFING_MD = `---
name: daily-briefing
description: Build a morning dashboard from Gmail and Calendar.
tools: [gmail_search, calendar_events, deliver_artifact]
---
# Daily Briefing

1. Check today's calendar events.
2. Summarize unread inbox items.
`;

const MOCKUP_MD = `---
name: ui-mockup
description: >
  Design interactive HTML/CSS prototypes
  for live review.
tools:
  - artifact_schema
  - deliver_artifact
---
# UI Mockup

Write self-contained HTML to artifacts/mockup.html.
`;

const SAMPLE_SKILLS = () => [
  parseSkillMarkdown(BRIEFING_MD, 'daily-briefing/SKILL.md'),
  parseSkillMarkdown(MOCKUP_MD, 'ui-mockup/SKILL.md'),
];

test('parseSkillMarkdown parses inline, block, and multi-line fields, hashes content, and rejects invalid frontmatter', () => {
  const [briefing, mockup] = SAMPLE_SKILLS();
  assert.deepEqual([briefing.name, briefing.description, briefing.tools], ['daily-briefing', 'Build a morning dashboard from Gmail and Calendar.', ['gmail_search', 'calendar_events', 'deliver_artifact']]);
  assert.match(briefing.body, /^# Daily Briefing/);
  assert.match(briefing.hash, /^[a-f0-9]{64}$/);
  assert.deepEqual([mockup.description, mockup.tools], ['Design interactive HTML/CSS prototypes for live review.', ['artifact_schema', 'deliver_artifact']]);
  assert.deepEqual(parseSkillMarkdown('---\nname: flush\ndescription: Flush list.\ntools:\n- alpha\n- beta\n---\nBody', 'flush/SKILL.md').tools, ['alpha', 'beta']);
  assert.throws(() => parseSkillMarkdown('# No frontmatter', 'bad/SKILL.md'), /frontmatter/i);
  assert.throws(() => parseSkillMarkdown('---\nname: only-name\n---\nbody', 'bad/SKILL.md'), /description/i);
});

test('loadSkillsDir loads skills sorted by name, returns [] when missing, and rejects duplicates', async () => {
  assert.deepEqual(loadSkillsDir('/nonexistent/quack-skills-dir'), []);
  const dir = dirs.make('quack-skills-');
  for (const [sub, md] of [['ui-mockup', MOCKUP_MD], ['daily-briefing', BRIEFING_MD]] as const) {
    await mkdir(join(dir, sub));
    await writeFile(join(dir, sub, 'SKILL.md'), md);
  }
  assert.deepEqual(loadSkillsDir(dir).map((s) => s.name), ['daily-briefing', 'ui-mockup']);

  await mkdir(join(dir, 'dup'));
  await writeFile(join(dir, 'dup', 'SKILL.md'), MOCKUP_MD);
  assert.throws(() => loadSkillsDir(dir), /duplicate skill/i);
});

test('skillsExtension renders a compact index and load_skill returns body + addTools for deferred tools only', async () => {
  const ext = skillsExtension(SAMPLE_SKILLS()) as unknown as { tools: ToolRegistration[]; sections: Array<{ key: string; render: (input?: unknown, ctx?: unknown) => string | undefined | Promise<string | undefined> }> };
  const skillsSection = ext.sections.find((s) => s.key === 'skills')!;
  const promptText = await skillsSection.render();
  assert.ok(promptText);
  assert.match(promptText, /daily-briefing: Build a morning dashboard/);
  assert.match(promptText, /ui-mockup: Design interactive HTML\/CSS/);
  assert.doesNotMatch(promptText, /Check today's calendar events/);

  const loadTool = ext.tools.find((t) => t.name === 'load_skill')!;
  const api = {
    agent: async () => ({ tools: [{ name: 'deliver_artifact' }], deferred: [{ name: 'gmail_search' }, { name: 'calendar_events' }, { name: 'unrelated_tool' }] }),
  } as unknown as ToolExecutionApi;

  const ok = await loadTool.execute({ name: 'daily-briefing' }, api, BACKGROUND_CONTEXT);
  assert.equal(ok.isError, undefined);
  assert.match(JSON.stringify(ok.output), /Check today's calendar events/);
  assert.deepEqual((ok as { control?: { addTools?: string[] } }).control?.addTools, ['gmail_search', 'calendar_events']);
  assert.doesNotMatch(JSON.stringify(ok.output), /Unavailable tools/);

  const partial = await loadTool.execute({ name: 'ui-mockup' }, api, BACKGROUND_CONTEXT);
  assert.match(JSON.stringify(partial.output), /Unavailable tools in this session: artifact_schema/);

  const missing = await loadTool.execute({ name: 'nope' }, api, BACKGROUND_CONTEXT);
  assert.equal(missing.isError, true);
  assert.match(JSON.stringify(missing.output), /daily-briefing/);
});

test('skillsExtension supports only, exclude, preload, and dynamic ActiveSkills rendering', async () => {
  const skills = SAMPLE_SKILLS();
  type ExtShape = { tools: ToolRegistration[]; sections: Array<{ key: string; render: (input?: unknown, ctx?: unknown) => string | undefined | Promise<string | undefined> }> };

  const excluded = skillsExtension(skills, { exclude: ['ui-mockup'] }) as unknown as ExtShape;
  assert.equal(excluded.tools.length, 1);
  assert.deepEqual(skillsOf([excluded as never]).map((s) => s.name), ['daily-briefing']);
  const excludedIndex = await excluded.sections.find((s) => s.key === 'skills')!.render();
  assert.match(excludedIndex!, /daily-briefing/);
  assert.doesNotMatch(excludedIndex!, /ui-mockup/);

  const preloaded = skillsExtension(skills, { only: ['ui-mockup'], preload: ['ui-mockup'] }) as unknown as ExtShape;
  assert.deepEqual(preloaded.tools, []);
  assert.deepEqual(skillsOf([preloaded as never]).map((s) => s.name), ['ui-mockup']);
  assert.deepEqual(preloaded.sections.map((s) => s.key), ['skill_ui-mockup']);
  assert.match((await preloaded.sections[0]!.render())!, /Write self-contained HTML/);
  assert.doesNotMatch((await preloaded.sections[0]!.render())!, /Available skills/);

  const mixed = skillsExtension(skills, { preload: ['daily-briefing'] }) as unknown as ExtShape;
  assert.deepEqual(skillsOf([mixed as never]).map((s) => s.name), ['daily-briefing', 'ui-mockup']);
  assert.match((await mixed.sections.find((s) => s.key === 'skill_daily-briefing')!.render())!, /Check today's calendar events/);
  assert.match((await mixed.sections.find((s) => s.key === 'skills')!.render())!, /ui-mockup/);
  assert.doesNotMatch((await mixed.sections.find((s) => s.key === 'skills')!.render())!, /daily-briefing/);
  assert.equal(mixed.tools.length, 1);

  // Dynamic ActiveSkills rendering: activated skills emit their body and disappear from the index.
  const dyn = skillsExtension(skills) as unknown as ExtShape;
  const fakeInput = (activeNames: string[]) => ({
    conversationId: 'conv-1',
    read: {
      snapshot: async (token: unknown) => (token === ActiveSkills ? { names: activeNames } : undefined),
    },
  });
  const oneActive = fakeInput(['daily-briefing']);
  assert.match((await dyn.sections.find((s) => s.key === 'skill_daily-briefing')!.render(oneActive, BACKGROUND_CONTEXT))!, /Check today's calendar events/);
  assert.equal(await dyn.sections.find((s) => s.key === 'skill_ui-mockup')!.render(oneActive, BACKGROUND_CONTEXT), undefined);
  const partialIdx = await dyn.sections.find((s) => s.key === 'skills')!.render(oneActive, BACKGROUND_CONTEXT);
  assert.match(partialIdx!, /ui-mockup/);
  assert.doesNotMatch(partialIdx!, /daily-briefing/);

  // When every indexed skill is active, the index section is omitted cleanly.
  const allActive = fakeInput(['daily-briefing', 'ui-mockup']);
  assert.equal(await dyn.sections.find((s) => s.key === 'skills')!.render(allActive, BACKGROUND_CONTEXT), undefined);
});

test('loadAgentBundles, resolveTargetBundle, and duplicateTargetProblems share one resolution model', async () => {
  assert.deepEqual(loadAgentBundles('/nonexistent/quack-agents-dir'), []);
  const root = dirs.make('quack-bundles-');
  for (const name of ['quack', 'broken', 'alpha']) await mkdir(join(root, name));
  await writeFile(join(root, 'broken', 'agent.json'), '{not-json');
  await writeFile(join(root, 'quack', 'prompt.md'), 'Parent prompt.');
  await writeFile(join(root, 'quack', 'agent.json'), JSON.stringify({ name: 'quack', version: 20, status: 'draft', prompt: 'prompt.md', aliases: ['contracts'], extensions: { home: {} } }));
  await writeFile(join(root, 'alpha', 'agent.json'), JSON.stringify({ name: 'alpha', version: 1, aliases: ['shared-alias'], extensions: { coding: {} } }));

  const loaded = loadAgentBundles(root);
  assert.deepEqual(loaded.map((b) => b.name), ['alpha', 'quack'], 'ignores malformed bundles and sorts deterministically');
  assert.deepEqual(loaded[1]!.aliases, ['contracts']);

  const workflows: WorkflowBundle[] = [
    { name: 'sleeper.lineup', aliases: ['sleeper-lineup'], prompt: '', definition: { name: 'sleeper.lineup' } },
    { name: 'contracts', prompt: '', definition: { name: 'contracts' } },
  ];
  assert.equal(resolveTargetBundle(loaded, workflows, 'quack')?.kind, 'agent');
  assert.deepEqual([resolveTargetBundle(loaded, workflows, 'contracts')?.kind, resolveTargetBundle(loaded, workflows, 'contracts')?.name], ['agent', 'quack']);
  assert.deepEqual([resolveTargetBundle(loaded, workflows, 'sleeper-lineup')?.kind, resolveTargetBundle(loaded, workflows, 'sleeper-lineup')?.name], ['workflow', 'sleeper.lineup']);
  assert.equal(resolveTargetBundle(loaded, workflows, 'missing'), undefined);
  assert.deepEqual(duplicateTargetProblems(loaded, workflows), ['duplicate target "contracts" claimed by both agent:quack and workflow:contracts']);
});
