---
name: ui-mockup
description: Design and iterate on a self-contained HTML/CSS UI prototype previewed in Mockup Studio.
tools: [artifact_schema, deliver_artifact]
---
# UI Mockup

Design clean, realistic, self-contained HTML/CSS prototypes that open directly in Mockup Studio with Light/Dark and Desktop/Mobile preview.

## Workflow
1. Call `artifact_schema` with `type: "mockup.html"` to check the exact HTML/CSS constraints and Mallard theme variables.
2. Write the complete single-file HTML5 prototype to `artifacts/mockup.html` with realistic domain content, responsive CSS, `[data-theme="dark"]` support, and `data-mockup-id` attributes on major sections.
3. Call `deliver_artifact` with `type: "mockup.html"` to validate, seal, and present the live preview for review.
4. On change requests, edit `artifacts/mockup.html` in place to preserve untouched sections, then call `deliver_artifact` again.
