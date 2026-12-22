---
name: ui-mockup
description: Design and iterate on a self-contained HTML/CSS UI prototype previewed in Mockup Studio.
tools: [ask_design_question, artifact_schema, deliver_artifact]
---
# UI Mockup

Design an interactive, self-contained HTML5 UI prototype (`mockup.html`) that opens in Mockup Studio for live preview and click-to-comment iteration.

## Workflow
1. If key layout or interaction choices are ambiguous, ask at most 2–3 targeted questions with `ask_design_question`; otherwise make opinionated, calm design decisions and state them briefly.
2. Call `artifact_schema` with `type: "mockup.html"` to confirm constraints (`<!doctype html>`, <= 200 KB, no external scripts/stylesheets, `data-mockup-id` on landmarks, Mallard CSS variables with `[data-theme="dark"]` support).
3. Deliver the HTML prototype via `deliver_artifact` (`type: "mockup.html"`), passing inline `content` or writing `artifacts/mockup.html` first.
4. When the user requests changes or pins comments, preserve untouched sections, update the requested parts, and deliver the revised version.

## Design Standards (Calm Developer Instrument, Never "AI Template")

### 1. Native Mallard Integration (No Fake Chrome)
- **No duplicate shell chrome:** Mockup Studio already provides viewport (`Desktop/Tablet/Mobile`) and theme (`Light/Dark`) controls, and Quack pages render inside `Shell`. Never invent a fake preview bar, fake top navbar, fake avatar badge, or decorative duck/emoji header inside the mockup unless the user specifically asks to redesign navigation chrome.
- **Use injected Mallard tokens:** Style against `--color-canvas`, `--color-surface`, `--color-soft`, `--color-line`, `--color-line-strong`, `--color-ink`, `--color-ink-2`, `--color-muted`, `--color-accent`, `--color-accent-ink`, `--color-success`, `--color-warning`, `--color-danger`, `--color-link`, and `--font-mono`. Never override the canvas with warm-beige washes (`#F6F5F0`) or ad-hoc color systems.

### 2. Glance → Scan → Study Hierarchy (High Signal, Low Prose)
- **One factual answer line, zero KPI card walls:** Lead with a crisp title and one scannable status line (`1 critical · 2 warn · 4 of 5 probes passing · checked 2m ago`) with `tabular-nums`. Never open with a row of equal KPI cards or redundant stat chips repeating the same counts.
- **Terse, jargon-free product copy:** Delete tutorial subtitles (*"Probes ping integrations directly..."*), internal path leaks (`artifacts/...`), cryptic abbreviations (`occ · sess`, `TO`), and fake design-review footers (*"Sample data for design review"*, *"All-clear state..."*). Every visible word must belong in the shipped product.
- **Hairline lists & real tables over card walls:** Default to hairline-separated rows (`divide-y`) and real `<table>`s with right-aligned `tabular-nums` numeric columns instead of stacked `rounded-2xl` card galleries or nested boxes-inside-boxes.
- **Progressive disclosure:** Keep decision columns visible when collapsed (severity dot, title, concise 1-line summary, count, recency). Hide raw logs, stack traces, and secondary evidence behind row expansion.

### 3. Mobile-First Layout (`390px` Zero-Overflow Rule)
- **Never crush text beside horizontal controls on mobile:** Below `640px`, desktop tables and multi-column rows MUST stack cleanly:
  - Compact meta line (`• Critical · tool` left, `3 sessions · 18m ago` right)
  - Full-width bold title
  - Full-width 1-line summary
  - Actions revealed inside row expansion or a single `⋯` menu—never squeeze `Investigate ⋯ ›` beside a narrow 2-word text column.
- **Compact mobile rows for status tables:** On `< 640px`, healthy probe/status rows should fit on 1 clean line (`• LLM` left, `312 ms` right), adding a 2nd line only when a failure/degraded detail needs to be shown inline.
- **No horizontal overflow at `390px`:** Check that every tab strip, toolbar, and button row fits within `390px` without clipping.

### 4. Icon-First Universal Controls & Restrained Filters
- **Prefer universal 16px SVG icons over text clutter:** Use clean 1.5–1.8px stroke icons (`aria-label` + `title`) for universally understood actions—funnel for **Filter**, circular arrows for **Refresh**, magnifier for **Scan/Search**, `⋯` for row **More actions**, clipboard for **Copy**, `×` for **Close**. Never use emojis (`🦆`, `☀`, `☾`, `✨`).
- **Hide secondary filters behind one collapsed funnel icon:** Never render a multi-row filter button wall (`All / High / Medium / Low` + `Area` + search box) open by default. Keep a single clean status switcher plus one compact funnel `Filter` icon button (showing a tiny active count badge only when filters are applied) that toggles the filter drawer on demand.

### 5. Restrained Severity, Badges, Actions & Graphs
- **Dot + plain text, no badge rainbows:** Use a small semantic status dot (`--color-danger` for critical/error, `--color-warning` for warn/degraded, `--color-success` for ok/loaded, `--color-muted` for info/unloaded) + plain text instead of stacking colored pill badges on every row.
- **Quiet, consistent resting row actions:** Never put large bordered CTAs, repeated primary buttons, or filled red destructive buttons (`Unload (+1)`) in resting list rows. Keep row actions small/ghost or inside a `⋯` menu. Reversible actions get an `Undo` toast; cascading/irreversible actions open one named confirmation dialog (`Unload "memory"?` listing every affected dependent, `Cancel` focused first, outlined destructive confirm).
- **Graphs & diagrams:** Place a whisper-quiet single-line micro-legend inside the graph canvas (never a bulky boxed legend card); make arrow direction unambiguous; visually separate optional add-ons from hard dependencies; never print boilerplate like `"no hard dependencies"`—show subtle relationship indicators only where dependencies exist.
- **No decorative motion:** Zero infinite pulsing dots, bobbing mascots, or `linear-gradient` accents.
