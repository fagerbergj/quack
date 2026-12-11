---
name: ui-mockup
description: Design and iterate on a self-contained HTML/CSS UI prototype previewed in Mockup Studio.
tools: [ask_design_question, submit_mockup, artifact_schema, deliver_artifact]
---
# UI Mockup

Design an interactive, self-contained HTML5 UI prototype (`mockup.html`) that opens in Mockup Studio for live preview and click-to-comment iteration.

## Workflow
1. If key layout or interaction choices are ambiguous, ask at most 2–3 targeted questions with `ask_design_question`; otherwise make opinionated, calm design decisions and state them briefly.
2. Call `artifact_schema` with `type: "mockup.html"` to confirm constraints (`<!doctype html>`, <= 200 KB, no external scripts/stylesheets, `data-mockup-id` on landmarks, Mallard CSS variables with `[data-theme="dark"]` support).
3. Deliver the HTML prototype via `deliver_artifact` (`type: "mockup.html"`), passing inline `content` or writing `artifacts/mockup.html` first.
4. When the user requests changes or pins comments, preserve untouched sections, update the requested parts, and deliver the revised version.
