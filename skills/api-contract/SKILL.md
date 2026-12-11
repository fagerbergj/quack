---
name: api-contract
description: Draft and refine a REST OpenAPI, JSON Schema, or TypeScript interface contract in Contract Studio.
tools: [artifact_schema, deliver_artifact]
---
# API Contract

Specify a crisp, reviewable interface contract before writing implementation code.

## Workflow
1. Call `artifact_schema` with `type: "contract.spec"` to confirm the exact `ContractSpec` JSON shape (`kind`, `version`, `title`, `intent`, `document`, `choices`).
2. Clarify genuine ambiguities up front rather than inventing unstated business rules; document every meaningful design trade-off in `choices`.
3. Write the contract to `artifacts/spec.json` and call `deliver_artifact` with `type: "contract.spec"`.
4. When changes are requested, revise `artifacts/spec.json` in place and re-deliver.
