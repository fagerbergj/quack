import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable';
import { duplicateTargetProblems, loadAgentBundles, loadSkillsDir, parseSkillMarkdown, resolveTargetBundle, skillsExtension, type WorkflowBundle } from '../src/index.ts';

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

test('parseSkillMarkdown parses inline, block, and multi-line fields, hashes content, and rejects invalid frontmatter', () => {
  const briefing = parseSkillMarkdown(BRIEFING_MD, 'daily-briefing/SKILL.md');
  assert.equal(briefing.name, 'daily-briefing');
  assert.equal(briefing.description, 'Build a morning dashboard from Gmail and Calendar.');
  assert.deepEqual(briefing.tools, ['gmail_search', 'calendar_events', 'deliver_artifact']);
  assert.match(briefing.body, /^# Daily Briefing/);
  assert.match(briefing.hash, /^[a-f0-9]{64}$/);

  const mockup = parseSkillMarkdown(MOCKUP_MD, 'ui-mockup/SKILL.md');
  assert.equal(mockup.description, 'Design interactive HTML/CSS prototypes for live review.');
  assert.deepEqual(mockup.tools, ['artifact_schema', 'deliver_artifact']);

  const flushLeft = parseSkillMarkdown('---\nname: flush\ndescription: Flush list.\ntools:\n- alpha\n- beta\n---\nBody', 'flush/SKILL.md');
  assert.deepEqual(flushLeft.tools, ['alpha', 'beta']);

  assert.throws(() => parseSkillMarkdown('# No frontmatter', 'bad/SKILL.md'), /frontmatter/i);
  assert.throws(() => parseSkillMarkdown('---\nname: only-name\n---\nbody', 'bad/SKILL.md'), /description/i);
});

test('loadSkillsDir loads skills sorted by name, returns [] when missing, and rejects duplicates', async () => {
  assert.deepEqual(loadSkillsDir('/nonexistent/quack-skills-dir'), []);

  const dir = await mkdtemp(join(tmpdir(), 'quack-skills-'));
  try {
    await mkdir(join(dir, 'ui-mockup'));
    await mkdir(join(dir, 'daily-briefing'));
    await writeFile(join(dir, 'ui-mockup', 'SKILL.md'), MOCKUP_MD);
    await writeFile(join(dir, 'daily-briefing', 'SKILL.md'), BRIEFING_MD);

    const skills = loadSkillsDir(dir);
    assert.deepEqual(skills.map((s) => s.name), ['daily-briefing', 'ui-mockup']);

    await mkdir(join(dir, 'dup'));
    await writeFile(join(dir, 'dup', 'SKILL.md'), MOCKUP_MD);
    assert.throws(() => loadSkillsDir(dir), /duplicate skill/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('skillsExtension renders a compact index and load_skill returns body + addTools for deferred tools only', async () => {
  const skills = [
    parseSkillMarkdown(BRIEFING_MD, 'daily-briefing/SKILL.md'),
    parseSkillMarkdown(MOCKUP_MD, 'ui-mockup/SKILL.md'),
  ];
  const ext = skillsExtension(skills) as unknown as {
    tools: ToolRegistration[];
    sections: Array<{ name: string; render: () => string }>;
  };

  // System prompt section lists names + descriptions without inlining full bodies.
  const promptText = ext.sections[0]!.render();
  assert.match(promptText, /daily-briefing: Build a morning dashboard/);
  assert.match(promptText, /ui-mockup: Design interactive HTML\/CSS/);
  assert.doesNotMatch(promptText, /Check today's calendar events/);

  const loadTool = ext.tools.find((t) => t.name === 'load_skill')!;
  const api = {
    agent: async () => ({
      tools: [{ name: 'deliver_artifact' }],
      deferred: [
        { name: 'gmail_search' },
        { name: 'calendar_events' },
        { name: 'unrelated_tool' },
      ],
    }),
  } as unknown as ToolExecutionApi;

  const ok = await loadTool.execute({ name: 'daily-briefing' }, api, BACKGROUND_CONTEXT);
  assert.equal(ok.isError, undefined);
  assert.match(JSON.stringify(ok.output), /Check today's calendar events/);
  // deliver_artifact is already offered, so only gmail_search and calendar_events are added and nothing is missing.
  assert.deepEqual((ok as { control?: { addTools?: string[] } }).control?.addTools, ['gmail_search', 'calendar_events']);
  assert.doesNotMatch(JSON.stringify(ok.output), /Unavailable tools/);

  // Declared tools absent from both offered and deferred are reported explicitly rather than dropped silently.
  const partial = await loadTool.execute({ name: 'ui-mockup' }, api, BACKGROUND_CONTEXT);
  assert.match(JSON.stringify(partial.output), /Unavailable tools in this session: artifact_schema/);

  const missing = await loadTool.execute({ name: 'nope' }, api, BACKGROUND_CONTEXT);
  assert.equal(missing.isError, true);
  assert.match(JSON.stringify(missing.output), /daily-briefing/);
});

test('skillsExtension supports only, exclude, and preload options without leaking excluded skills or extra load_skill tools', () => {
  const skills = [
    parseSkillMarkdown(BRIEFING_MD, 'daily-briefing/SKILL.md'),
    parseSkillMarkdown(MOCKUP_MD, 'ui-mockup/SKILL.md'),
  ];

  // Exclude hides a skill from the index and from load_skill.
  const excluded = skillsExtension(skills, { exclude: ['ui-mockup'] }) as unknown as {
    tools: ToolRegistration[];
    sections: Array<{ name: string; render: () => string }>;
  };
  assert.equal(excluded.sections.length, 1);
  assert.match(excluded.sections[0]!.render(), /daily-briefing/);
  assert.doesNotMatch(excluded.sections[0]!.render(), /ui-mockup/);
  assert.equal(excluded.tools.length, 1);

  // Preloading the sole allowed skill injects its body directly and omits the index + load_skill tool.
  const preloaded = skillsExtension(skills, { only: ['ui-mockup'], preload: ['ui-mockup'] }) as unknown as {
    tools: ToolRegistration[];
    sections: Array<{ key: string; render: () => string }>;
  };
  assert.deepEqual(preloaded.tools, []);
  assert.deepEqual(preloaded.sections.map((s) => s.key), ['skill_ui-mockup']);
  assert.match(preloaded.sections[0]!.render(), /Write self-contained HTML/);
  assert.doesNotMatch(preloaded.sections[0]!.render(), /Available skills/);

  // Preloading one skill while leaving another indexed renders both sections and only indexes the non-preloaded skill.
  const mixed = skillsExtension(skills, { preload: ['daily-briefing'] }) as unknown as {
    tools: ToolRegistration[];
    sections: Array<{ key: string; render: () => string }>;
  };
  assert.deepEqual(mixed.sections.map((s) => s.key), ['skill_daily-briefing', 'skills']);
  assert.match(mixed.sections[0]!.render(), /Check today's calendar events/);
  assert.match(mixed.sections[1]!.render(), /ui-mockup/);
  assert.doesNotMatch(mixed.sections[1]!.render(), /daily-briefing/);
  assert.equal(mixed.tools.length, 1);
});

test('loadAgentBundles, resolveTargetBundle, and duplicateTargetProblems share one resolution model', async () => {
  assert.deepEqual(loadAgentBundles('/nonexistent/quack-agents-dir'), []);

  const root = await mkdtemp(join(tmpdir(), 'quack-bundles-'));
  try {
    await mkdir(join(root, 'quack'));
    await mkdir(join(root, 'broken'));
    await mkdir(join(root, 'alpha'));
    await writeFile(join(root, 'broken', 'agent.json'), '{not-json');
    await writeFile(join(root, 'quack', 'prompt.md'), 'Parent prompt.');
    await writeFile(join(root, 'quack', 'agent.json'), JSON.stringify({
      name: 'quack',
      version: 20,
      status: 'draft',
      prompt: 'prompt.md',
      aliases: ['contracts'],
      extensions: { home: {} },
    }));
    await writeFile(join(root, 'alpha', 'agent.json'), JSON.stringify({
      name: 'alpha',
      version: 1,
      aliases: ['shared-alias'],
      extensions: { coding: {} },
    }));

    const loaded = loadAgentBundles(root);
    assert.deepEqual(loaded.map((b) => b.name), ['alpha', 'quack'], 'ignores malformed bundles and sorts deterministically');
    assert.deepEqual(loaded[1]!.aliases, ['contracts']);

    // Resolution precedence: exact agent > agent alias > workflow (name/alias).
    const workflows: WorkflowBundle[] = [
      { name: 'sleeper.lineup', aliases: ['sleeper-lineup'], prompt: '', definition: { name: 'sleeper.lineup' } },
      { name: 'contracts', prompt: '', definition: { name: 'contracts' } },
    ];
    assert.equal(resolveTargetBundle(loaded, workflows, 'quack')?.kind, 'agent');
    assert.deepEqual([resolveTargetBundle(loaded, workflows, 'contracts')?.kind, resolveTargetBundle(loaded, workflows, 'contracts')?.name], ['agent', 'quack']);
    assert.deepEqual([resolveTargetBundle(loaded, workflows, 'sleeper-lineup')?.kind, resolveTargetBundle(loaded, workflows, 'sleeper-lineup')?.name], ['workflow', 'sleeper.lineup']);
    assert.equal(resolveTargetBundle(loaded, workflows, 'missing'), undefined);

    // Duplicate target detection catches collisions across agents and workflows.
    const problems = duplicateTargetProblems(loaded, workflows);
    assert.deepEqual(problems, ['duplicate target "contracts" claimed by both agent:quack and workflow:contracts']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
