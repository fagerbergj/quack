---
name: ui-mockup
description: Design and iterate on a self-contained HTML/CSS UI prototype previewed in Mockup Studio.
tools: [ask_design_question, browser_screenshot, artifact_schema, deliver_artifact]
---
# UI Mockup

Design an interactive, self-contained HTML5 UI prototype (`mockup.html`) that opens in Mockup Studio for live preview and click-to-comment iteration.

## Workflow
1. If key layout or interaction choices are ambiguous, ask at most 2–3 targeted questions with `ask_design_question`; otherwise make opinionated, calm design decisions and state them briefly.
2. Call `artifact_schema` with `type: "mockup.html"` to confirm constraints (`<!doctype html>`, <= 200 KB, no external scripts/stylesheets, `data-mockup-id` on landmarks, Mallard CSS variables with `[data-theme="dark"]` support).
3. Write `artifacts/mockup.html` and call `browser_screenshot` (`path: "artifacts/mockup.html"`) to visually inspect desktop + mobile in light and dark themes; fix any overflow, clipping, dark-mode contrast defect, or visual clutter before delivering.
4. Deliver the HTML prototype via `deliver_artifact` (`type: "mockup.html"`), passing inline `content` or using `artifacts/mockup.html`.
5. When the user requests changes or pins comments, preserve untouched sections, update the requested parts, re-check with `browser_screenshot`, and deliver the revised version.

## Design Standards (Calm Developer Instrument, Never "AI Template")

### 1. Native Mallard Integration (No Fake Chrome)
- **No duplicate shell chrome:** Mockup Studio already provides viewport (`Desktop/Tablet/Mobile`) and theme (`Light/Dark`) controls, and Quack pages render inside `Shell`. Never invent a fake preview bar, fake top navbar, fake avatar badge, or decorative duck/emoji header inside the mockup unless the user specifically asks to redesign navigation chrome.
- **Use injected Mallard tokens:** Style against `--color-canvas`, `--color-surface`, `--color-soft`, `--color-line`, `--color-line-strong`, `--color-ink`, `--color-ink-2`, `--color-muted`, `--color-accent`, `--color-accent-ink`, `--color-success`, `--color-warning`, `--color-danger`, `--color-link`, and `--font-mono`. Never override the canvas with warm-beige washes (`#F6F5F0`) or ad-hoc color systems.

### 2. Mallard Native Surface Grammar & Glance → Scan → Study Hierarchy
- **Use Quack's one visual language (`packages/web/src/ui/`):** Every mockup must map 1:1 to real Mallard Native primitives so implementers never invent a second design system:
  - Soft **`22px` cards** (`Card`, `ListCard`, `DisclosureCard`) for grouped hairline-divided lists and collapsible info cards (`Sleeper` / `Artifacts` / `Sessions` style) — never nested boxes-inside-boxes or stacked card galleries for equal KPI blocks.
  - **`IconTile`** (`32px`, `rounded-[10px]` soft semantic tint + 16–18px icon) as the row lead on list views so rows scan instantly.
  - **`StatusStrip`** (slim 1-line neutral `bg-soft` strip with a tiny semantic dot and a quiet right-aligned text link) for pending/stale notices instead of loud tinted alert boxes.
  - **Pill `SearchBar`** (`rounded-full bg-soft` with inline magnifier and an icon-only circular submit button when explicit submit is needed — never a literal text `"Search"` button) paired with a circular ghost **`FilterButton`**.
  - **One top `TabBar` only:** never stack two underline tab bars vertically; use a **`Segmented`** pill control for secondary/track switches inside a tab.
- **One fact per line, zero middot soup or KPI walls:** Lead with a crisp title and one scannable status line (`1 critical, 4 of 5 probes passing`) with `tabular-nums`. Never concatenate multiple facts with middots (`a · b · c`) on card subtitles — put secondary metadata in a `title` tooltip, drop it, or separate it with real layout slots. Never open with a row of equal KPI cards or redundant stat chips repeating the same counts.
- **Terse, plain-English product copy:** Delete tutorial subtitles, internal path leaks (`artifacts/...`), stats/internal jargon (`κ`, opaque BT/Elo scores on mobile cards, cryptic abbreviations), redundant alerts (e.g. timeout badges already reflected in pass rate), repeated `"Approved"` pills where a green checkmark (`✓`) suffices, and fake design-review footers. Show plain-English verdicts (`Strong (81%)`, `62% (58)`) up front.
- **Progressive disclosure:** Default each list row to 1 bold headline + 1 single-fact muted line + 1 right-aligned cue (metric, recency, checkmark, or chevron). Tuck secondary breakdowns, raw logs, and detailed metrics inside `DisclosureCard`, row expansion, or a detail view. Never put full-width colored progress bars on dense ranking cards.

### 3. Mobile-First Layout (`390px` Zero-Overflow Rule)
- **Never crush text beside horizontal controls on mobile:** Below `640px`, desktop tables and multi-column rows MUST stack cleanly:
  - Compact meta line (`• Critical` left, `18m ago` right)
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
- **No AI-slop templates or buzzwords:** Never ship purple/indigo-to-cyan gradients, `bg-clip-text` headlines, `backdrop-blur` over solid backgrounds, 3–4px colored left-border accent stripes on cards, identical icon-card bento grids, centered marketing heroes on utility screens, dead `href="#"` / empty `onClick` placeholders without state, or hollow marketing copy (`supercharge`, `seamless`, `elevate`, `unleash`, `next-generation`, `10x`). Always mock real loading, empty, and error states alongside the happy path with concrete product data.
- **Native Android / Material 3 mockups:** When mocking an Android app instead of a Quack web page, follow Material Design 3 faithfully — one top app bar per screen (never duplicate ActionBar + title), tonal `surfaceContainer*` hierarchy instead of heavy web drop shadows or gradients, 3–5 distinct `NavigationBar` icons with pill indicator, tabular numerals (`font-variant-numeric: tabular-nums`) for live numbers, side-by-side non-wrapping controls, and scrollable forms with a sticky bottom CTA bar.
