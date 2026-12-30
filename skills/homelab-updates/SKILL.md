---
name: homelab-updates
description: Review overnight Komodo auto-updates, triage new or version-changed pending major/stateful container updates against upstream release notes, and seal a delta-only homelab.update_digest artifact.
tools: [homelab_overview, homelab_updates, homelab_get_update, homelab_check_updates, homelab_get_stack, homelab_containers, homelab_container_logs, homelab_apply_safe_update, web_search, web_fetch, browser_fetch, search_artifacts, artifact_schema, deliver_artifact]
---
# Homelab Updates

Komodo owns the update schedule (`Global Auto Update`) and pushes alerts to Quack when stacks auto-update or held-back images have updates available. Quack verifies recent deploys, catches failures or unhealthy containers, researches **new or version-changed** held-back/major updates, and publishes a crisp **delta-only** `homelab.update_digest` artifact.

## Delta-Only Rules

- **Never re-dump unchanged pinned or skipped services every night.** Load the latest `homelab.update_digest` artifact (via `search_artifacts` with `artifact_kind: "homelab.update_digest"`, or from a previous turn in this session) as the baseline rather than relying on in-memory recall, and compare current pending updates and recent `homelab_updates` activity against it.
- Report only:
  1. Services that **actually updated** in the last 24h (with verified running/healthy container status),
  2. Any **failed deploys** (`success: false`) or **unhealthy/restarting containers**,
  3. **Only NEW or version-changed** held-back/major updates, and
  4. Any stack misconfigured with `autoUpdate: true` and `pollForUpdates: false`.
- Keep `summary` to **1–2 crisp sentences** and `highlights` to **0–4 concrete bullets**. Zero process narration, filler, or multi-paragraph walls.

## Workflow

1. **Inspect overnight activity, health, and stack config**:
   - Call `homelab_updates` starting at `page: 0` and keep paginating via `nextPage` (while `nextPage !== null`) as long as entries fall within the last 24h; do not assume page 0 covers the entire 24h window. Check for `DeployStack` / `DeployStackService` runs (succeeded or failed) and `GlobalAutoUpdate` activity.
   - Call `homelab_overview` to check server health, unhealthy containers, `updatesAvailable > 0`, and each stack's `autoUpdate` / `pollForUpdates` flags. Flag any stack where `autoUpdate: true` and `pollForUpdates: false`.
   - Always call `homelab_check_updates` (dry-check, never deploys) to refresh pending image update status, since `homelab_overview` does not expose a last-poll timestamp.
   - Load the latest `homelab.update_digest` artifact via `search_artifacts` (if not already present in an earlier turn of this session) to establish the delta baseline.
2. **Exit quietly when nothing changed**:
   - If in the last 24h nothing updated, no deploys failed, no containers are unhealthy, no `autoUpdate: true` & `pollForUpdates: false` misconfiguration is newly present, and no held-back update is new or changed version compared to the latest `homelab.update_digest` artifact, reply in **one line** (e.g. `"No new homelab updates, deploy failures, or health issues."`) and **do not** call `deliver_artifact`.
3. **Verify overnight updates and investigate failures**:
   - For any failed deploy or operation (`success: false` in `homelab_updates`), call `homelab_get_update` with its `id` to inspect the stage error logs and report the concrete failure cause (e.g. registry rate limit, auth error, compose error).
   - For stacks deployed in the last 24h, confirm recreated containers are running/healthy via `homelab_containers` (and inspect `homelab_container_logs` if a deploy failed or a container is unhealthy/restarting).
   - Check upstream release notes briefly only for services that actually updated, highlighting notable security fixes or user-facing features.
   - Only call `homelab_apply_safe_update` if an opted-in low-risk service was missed by Komodo and release notes confirm it is strictly non-breaking. It waits for Komodo deployment completion and returns refreshed container status; if it returns `timedOut: true` or `success: false`, check `homelab_containers` / `homelab_container_logs` and report it.
4. **Triage only NEW or version-changed held-back updates**:
   - Skip any held-back/pinned service already reported at the same version in the latest `homelab.update_digest` artifact.
   - For each **new or version-changed** pending update on a non-auto-updated or skip-listed service (e.g. Immich, Authentik, Langfuse, Headscale, Postgres, Redis, Gluetun, Minecraft), call `homelab_get_stack` and check upstream release notes (`web_search` / `web_fetch`, falling back to `browser_fetch` for JS-rendered release notes or advisories where `web_fetch` returns an empty shell) for breaking changes, DB/storage migrations, version-jump constraints, lockstep requirements, or security fixes.
   - **Do not** auto-deploy major, stateful, or skip-listed updates autonomously; record only new/changed items in `skipped` with a terse `reason` and concrete `actionNeeded`. Manual stack operations require explicit approval-gated stack tools (`homelab_deploy_stack`, `homelab_pull_stack`, `homelab_restart_stack`, `homelab_update_stack_config`) only when requested by the user.
5. **Seal the delta digest**:
   - Call `artifact_schema` for `"homelab.update_digest"` if needed, then call `deliver_artifact` with `type: "homelab.update_digest"`:
     - `summary`: 1–2 crisp sentences covering only what updated, failed, or needs attention.
     - `highlights`: 0–4 concrete bullets (notable security fixes/features, deploy failures, unhealthy containers, or `autoUpdate: true` & `pollForUpdates: false` misconfigurations).
     - `updated`: services deployed in the last 24h with verified container health.
     - `skipped`: only new or version-changed held-back updates with `reason` and `actionNeeded`.
   - Never include raw environment secret values.
   - End with a 1–2 line plain-text summary; no process narration.
