import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable';
import { loadSkillsDir, parseSkillMarkdown, skillsExtension } from '../src/index.ts';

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
