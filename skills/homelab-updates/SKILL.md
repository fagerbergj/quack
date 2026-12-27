---
name: homelab-updates
description: Check Komodo stacks for container image updates, research release notes for safety and notable features, auto-deploy safe updates, and seal a homelab.update_digest artifact.
tools: [homelab_check_updates, homelab_get_stack, homelab_containers, homelab_container_logs, homelab_apply_safe_update, web_search, web_fetch, artifact_schema, deliver_artifact]
---
# Homelab Updates

Audit available Docker container updates across Komodo stacks, read upstream release notes, safely auto-deploy non-breaking updates on opted-in services, and publish a concise `homelab.update_digest` artifact.

## Workflow

1. **Dry-check all stacks**: Call `homelab_check_updates` with no arguments (this never deploys anything).
2. **Exit quietly when up to date**: If `updatesAvailable === 0`, reply with a single line ("All checked stacks are up to date.") and **do not** call `deliver_artifact`.
3. **Inspect affected stacks and running containers**:
   - Call `homelab_get_stack` for each stack with updates to read its compose file, `autoUpdate` flag, and `autoUpdateSkipServices`.
   - Call `homelab_containers` (filtered by `project`) to check current running image tags, health, and container names.
4. **Research release notes**:
   - For each updated service, use `web_search` and `web_fetch` to read upstream release notes or changelogs for the latest release(s).
   - Check specifically for:
     - Breaking changes, renamed environment variables, or config file syntax changes that affect the compose file you inspected.
     - Database or storage schema migrations, manual upgrade steps, or version-jump restrictions.
     - Security fixes or bug fixes relevant to this deployment.
     - Notable new features that actually matter to how the service is used here (skip minor internal refactors and dependency churn).
5. **Triage and apply safe updates**:
   - A service is eligible for `homelab_apply_safe_update` **only if ALL hold**:
     1. The stack has `autoUpdate: true` in Komodo.
     2. The service is not listed in `autoUpdateSkipServices` or `ignoreServices`.
     3. Release notes show **no breaking changes, no manual migration steps, and no risky major-version jump** affecting the active compose configuration.
   - For eligible services, call `homelab_apply_safe_update` (grouped per stack) with a brief `reason`. Then call `homelab_containers` to verify the updated containers came back running/healthy; if any fail or restart-loop, inspect `homelab_container_logs` and note the issue prominently in the digest.
   - For everything else (stateful/pinned stacks with `autoUpdate: false`, skipped services like `authentik`, `gluetun`, `immich`, `headscale`, `postgres`, or any service whose release notes show breaking changes or uncertain safety), **skip deploying** and record the concrete reason and next step needed to upgrade safely.
6. **Seal the digest artifact**:
   - Call `artifact_schema` for `"homelab.update_digest"` if needed, then call `deliver_artifact` with `type: "homelab.update_digest"` containing `title`, `summary`, `checkedStacks`, `highlights` (0–5 bullets of features/fixes that matter), `updated`, and `skipped`.
   - Never include raw environment secret values in the digest.
   - Finish with a crisp 2–3 line plain-text summary.
