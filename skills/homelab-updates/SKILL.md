---
name: homelab-updates
description: Review overnight Komodo auto-updates, triage pending major/stateful container updates against upstream release notes, and seal a homelab.update_digest artifact.
tools: [homelab_overview, homelab_updates, homelab_check_updates, homelab_get_stack, homelab_containers, homelab_container_logs, homelab_apply_safe_update, web_search, web_fetch, artifact_schema, deliver_artifact]
---
# Homelab Updates

Komodo's `Global Auto Update` handles routine low-risk / patch / minor container updates automatically. Quack handles the **major, stateful, breaking, and skip-listed updates** — researching release notes, verifying overnight auto-deploys stayed healthy, and publishing a concise `homelab.update_digest` artifact.

## Workflow

1. **Review overnight Komodo activity and current state**:
   - Call `homelab_updates` (page 0) to see what Komodo's `Global Auto Update` deployed in the last 24 hours and whether any `DeployStack` / `DeployStackService` failed.
   - Call `homelab_overview` to see server health, unhealthy containers, and stacks with `updatesAvailable > 0`. If Komodo hasn't polled recently, call `homelab_check_updates` (dry-check, never deploys).
2. **Exit quietly when nothing changed**:
   - If Komodo deployed nothing in the last 24 hours, no deploys failed, no containers are unhealthy, and there are no new pending updates since the last digest in this session, reply in one line ("All stacks are up to date with no new updates.") and **do not** call `deliver_artifact`.
3. **Verify overnight auto-updates**:
   - For any stack Komodo auto-deployed overnight, check container health with `homelab_containers` (and `homelab_container_logs` if anything failed or is restarting).
   - Briefly check upstream release notes for notable new features or security fixes worth highlighting.
4. **Inspect and research held-back major / stateful updates**:
   - For each stack with remaining `updatesAvailable > 0` (typically `autoUpdate: false` or services in `autoUpdateSkipServices` such as Immich, Authentik, Langfuse, Headscale, Postgres, Redis, Gluetun, Minecraft), call `homelab_get_stack` to inspect its compose config and pins.
   - Use `web_search` and `web_fetch` to read upstream release notes for each pending update, checking specifically for:
     - Breaking changes, renamed env vars, or compose/config changes affecting this stack.
     - Database or storage migrations, version-jump constraints, or multi-service lockstep requirements.
     - Security fixes and notable new features that actually matter for how the service is used here.
   - **Do not** auto-deploy major, stateful, or skip-listed updates autonomously; record them in `skipped` with a clear `reason` and concrete `actionNeeded` (and when the user asks in chat to run one, plan the migration and use the approval-gated stack tools).
   - Only call `homelab_apply_safe_update` if an opted-in low-risk service was missed by Komodo and release notes confirm it is strictly non-breaking.
5. **Seal the digest artifact**:
   - Call `artifact_schema` for `"homelab.update_digest"` if needed, then call `deliver_artifact` with `type: "homelab.update_digest"` containing `title`, `summary`, `checkedStacks`, `highlights` (0–5 bullets of features/fixes/warnings that matter), `updated` (services updated overnight by Komodo or Quack), and `skipped` (major/held-back updates with `reason` and `actionNeeded`).
   - Never include raw environment secret values in the digest.
   - Finish with a crisp 2–3 line plain-text summary.
