---
name: api-contract
description: Design, lint, diff, and iterate on REST OpenAPI, JSON Schema, or TypeScript interface contracts in Contract Studio.
tools: [ask_question, read_guide, extract_contract, propose_contract, discard_draft, reply_comment, submit_contract, artifact_schema, deliver_artifact]
---
# API Contract

Turn a contract description into a high-level, versioned `contract.spec` artifact (`artifacts/spec.json`) stating outward behaviour: surface (`rest` OpenAPI 3.1, `json-schema` 2020-12, or `typescript` `.d.ts`), guarantees and non-goals, consumer-visible decisions with short reasons, and compatibility.

## What stays out
- Internals: locks, leases, queues, retries, helper functions, or which hook backs what. State what a consumer sees and can rely on.
- Line numbers (lines move with merges). A `ref` is always a workspace-relative file path such as `repo/packages/sdk/src/gate.ts`; symbols belong in `text`.
- PR/issue numbers, commit hashes, and deploy history. Mark unbuilt behaviour "Planned" and name what is unbuilt.
- Other contracts' version numbers (name them by what they cover) and unrequested edits during revisions.

## Workflow
1. Call `read_guide` with the kind (`rest`, `json-schema`, or `typescript`). Clone any named repo into `repo` (`git clone --depth 1 -b <branch> <url> repo`) and read existing contracts (`extract_contract` for OpenAPI), servers, and callers; ask for a repo URL via `ask_question` if none is named and code is needed. Never ask what you can read.
2. Ask what code and guide cannot settle with `ask_question`, one at a time (intent first, then key guide choices). Provide `header` (<= 12 chars), `title` (< 80 chars), `detail` (1–3 sentences), `suggested`, and short `alternatives` with one-line trade-offs.
3. Write `artifacts/spec.json` and call `submit_contract` (or `deliver_artifact` with `type: "contract.spec"`). In the same message, state in 1–2 sentences what this version defines or changes. Revise until checks pass; passing versions automatically ask the person for approval.
4. Once approved, reply in one sentence naming what the spec defines and its version.
5. On rejection or a ` ```quack-review ` comment block: address every comment id in `changes[].addresses` on the next version (`version + 1`) or call `reply_comment` before submitting to explain why it was kept. Use `discard_draft` if the person wants to drop the draft and restore the last approved version.

## Spec structure (`artifacts/spec.json`)
- Top-level JSON object: `kind` (`"rest" | "json-schema" | "typescript"`), `title`, `version`, `intent` (`purpose`, `nonGoals`, `audience`, `consumers`, `guarantees`), `document`, and `choices`.

An entry of intent.guarantees or intent.nonGoals states one checkable fact: give it a stable id — lowercase, dotted or dashed, unique across both lists, kept while the fact stays the same fact — and text of at most 160 characters. Why: the judge's rubric must measure one piece of the output against one specific criterion, so a large quality goal is decomposed into smaller checks that are aggregated. To split a long entry, remove it, add the short entries, and name every id the split removes or adds in a changes row's facts.

Write each guarantee and non-goal a revision adds or changes as an `{"id", "text"}` object, e.g. `{"id": "gate.names-only", "text": "..."}`, never as a `Label: text` string.

- **Choices:** Write one per consumer-visible decision (`id`, `pointer` into `document` or `""` for whole spec / `"/ExportName"` for TypeScript, one-sentence `decision`, and `why` items using `answer`, `guide`, or `code` where `ref` is the file's path relative to your workspace).
- **Baseline & compatibility:** Set `baseline` only to the last approved version number or `"shipped"` (never a rejected/failed draft; omit `baseline`, `changes`, and `compatibility` on greenfield surfaces). With a baseline, include `changes` (`choice`, `was`, `now`, `why`, `facts`, `addresses`) and `compatibility` (`breaking` with `callers` + `migration`, and `safe`).
