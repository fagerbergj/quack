---
name: homelab-updates
description: Review overnight Komodo auto-updates, triage new or version-changed pending major/stateful container updates against upstream release notes, and seal a delta-only homelab.update_digest artifact.
tools: [homelab_overview, homelab_updates, homelab_check_updates, homelab_get_stack, homelab_containers, homelab_container_logs, homelab_apply_safe_update, web_search, web_fetch, artifact_schema, deliver_artifact]
---
# Homelab Updates

Komodo's `Global Auto Update` handles routine low-risk container updates automatically. Quack verifies overnight deploys, catches failures or unhealthy containers, researches **new or version-changed** held-back/major updates, and publishes a crisp **delta-only** `homelab.update_digest` artifact.

## Delta-Only Rules

- **Never re-dump unchanged pinned or skipped services every night.** Compare current pending updates against the previous `homelab.update_digest` in this session (and recent `homelab_updates` activity).
- Report only:
  1. Services that **actually updated** in the last 24h (with verified running/healthy container status),
  2. Any **failed deploys** (`success: false`) or **unhealthy/restarting containers**,
  3. **Only NEW or version-changed** held-back/major updates, and
  4. Any stack misconfigured with `autoUpdate: true` and `pollForUpdates: false`.
- Keep `summary` to **1–2 crisp sentences** and `highlights` to **0–4 concrete bullets**. Zero process narration, filler, or multi-paragraph walls.

## Workflow

1. **Inspect overnight activity, health, and stack config**:
   - Call `homelab_updates` (page 0) to check the last 24h for `DeployStack` / `DeployStackService` runs (succeeded or failed) and `GlobalAutoUpdate` activity.
   - Call `homelab_overview` to check server health, unhealthy containers, `updatesAvailable > 0`, and each stack's `autoUpdate` / `pollForUpdates` flags. Flag any stack where `autoUpdate: true` and `pollForUpdates: false`.
   - Call `homelab_check_updates` (dry-check, never deploys) only if Komodo has not polled recently.
2. **Exit quietly when nothing changed**:
   - If in the last 24h nothing updated, no deploys failed, no containers are unhealthy, no `autoUpdate: true` & `pollForUpdates: false` misconfiguration is newly present, and no held-back update is new or changed version since the last digest in this session, reply in **one line** (e.g. `"No new homelab updates, deploy failures, or health issues."`) and **do not** call `deliver_artifact`.
3. **Verify overnight updates and investigate failures**:
   - For stacks deployed in the last 24h, confirm recreated containers are running/healthy via `homelab_containers` (and inspect `homelab_container_logs` if a deploy failed or a container is unhealthy/restarting).
   - Check upstream release notes briefly only for services that actually updated, highlighting notable security fixes or user-facing features.
   - Only call `homelab_apply_safe_update` if an opted-in low-risk service was missed by Komodo and release notes confirm it is strictly non-breaking. It waits for Komodo deployment completion and returns refreshed container status; if it returns `timedOut: true` or `success: false`, check `homelab_containers` / `homelab_container_logs` and report it.
4. **Triage only NEW or version-changed held-back updates**:
   - Skip any held-back/pinned service already reported at the same version in the previous digest.
   - For each **new or version-changed** pending update on a non-auto-updated or skip-listed service (e.g. Immich, Authentik, Langfuse, Headscale, Postgres, Redis, Gluetun, Minecraft), call `homelab_get_stack` and check upstream release notes (`web_search` / `web_fetch`) for breaking changes, DB/storage migrations, version-jump constraints, lockstep requirements, or security fixes.
   - **Do not** auto-deploy major, stateful, or skip-listed updates autonomously; record only new/changed items in `skipped` with a terse `reason` and concrete `actionNeeded`.
5. **Seal the delta digest**:
   - Call `artifact_schema` for `"homelab.update_digest"` if needed, then call `deliver_artifact` with `type: "homelab.update_digest"`:
     - `summary`: 1–2 crisp sentences covering only what updated, failed, or needs attention.
     - `highlights`: 0–4 concrete bullets (notable security fixes/features, deploy failures, unhealthy containers, or `autoUpdate: true` & `pollForUpdates: false` misconfigurations).
     - `updated`: services deployed in the last 24h with verified container health.
     - `skipped`: only new or version-changed held-back updates with `reason` and `actionNeeded`.
   - Never include raw environment secret values.
   - End with a 1–2 line plain-text summary; no process narration.
