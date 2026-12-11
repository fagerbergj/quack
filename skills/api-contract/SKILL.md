---
name: api-contract
description: Design, lint, diff, and iterate on REST OpenAPI, JSON Schema, or TypeScript interface contracts in Contract Studio.
tools: [ask_question, read_guide, extract_contract, propose_contract, discard_draft, reply_comment, submit_contract, artifact_schema, deliver_artifact]
---
# API Contract

Author a clear, evolvable API or type contract (`contract.spec`) rendered in Contract Studio with automated lint and breaking-change checks.

## Workflow
1. Clarify scope, consumers, and compatibility constraints with `ask_question` when requirements are genuinely ambiguous.
2. Call `artifact_schema` with `type: "contract.spec"` to verify the exact `ContractSpec` JSON structure (`kind`, `version`, `title`, `intent`, `document`, `choices`, and optional `baseline`/`changes`/`compatibility`).
3. Deliver the contract via `deliver_artifact` (`type: "contract.spec"`).
4. Address any review comments by either updating the spec and referencing comment ids in `changes[].addresses`, or explaining why a point was kept via `reply_comment`. Use `discard_draft` if the user wants to revert to the last approved version.
