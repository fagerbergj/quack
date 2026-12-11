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
- **One fact per entry:** Each `intent.guarantees` and `intent.nonGoals` entry states one checkable fact as an `{"id", "text"}` object (never a `Label: text` string), with a stable unique lowercase dotted/dashed `id` and `text` <= 160 characters.
- **Choices:** Write one per consumer-visible decision (`id`, `pointer` into `document` or `""` for whole spec / `"/ExportName"` for TypeScript, one-sentence `decision`, and `why` items using `answer`, `guide`, or `code` with workspace-relative file `ref`).
- **Baseline & compatibility:** Set `baseline` only to the last approved version number or `"shipped"` (never a rejected/failed draft; omit `baseline`, `changes`, and `compatibility` on greenfield surfaces). With a baseline, include `changes` (`choice`, `was`, `now`, `why`, `facts`, `addresses`) and `compatibility` (`breaking` with `callers` + `migration`, and `safe`).
