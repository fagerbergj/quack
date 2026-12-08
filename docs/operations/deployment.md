# Production deployment

This guide explains how to deploy Quack in production with isolated gVisor (`runsc`) session containers, `quack-docker-gate`, a Squid egress proxy, forward-auth SSO, and read-only pre-rollout validation.

## Container topology

Every push to `main` publishes `ghcr.io/fagerbergj/quack:v1-<full-sha>`. Pin `quack-v1`, `quack-docker-gate`, and `QUACK_SESSION_IMAGE` to the exact same image digest or tag so the gate and distributor always agree.

### Network isolation

1. **Session network (`quack-sessions`)** - Internal Docker network with an isolated IPv4 gateway so session containers have no direct internet route and no host bridge access:

```bash
docker network create \
  --internal \
  -o com.docker.network.bridge.gateway_mode_ipv4=isolated \
  --subnet 10.213.0.0/24 \
  quack-sessions
```

2. **Distributor (`quack-v1`)** - Joins `quack-sessions` at a fixed IP (for example, `10.213.0.2`), exposing its session listener on `QUACK_SESSION_PORT` (`8081`). Set `QUACK_SESSION_DISTRIBUTOR_URL=http://10.213.0.2:8081`.
3. **Egress proxy (`quack-egress`)** - Runs `ubuntu/squid:6.6-24.04_edge` with `packages/distributor/egress/squid.conf` mounted at `/etc/squid/squid.conf`. Joins `quack-sessions` at a fixed IP (for example, `10.213.0.3`) and an external network. Allows public HTTP/HTTPS (ports `80`/`443`) while blocking private, loopback, link-local, and tailnet (`100.64.0.0/10`) destinations. Set `QUACK_SESSION_EGRESS_PROXY=http://10.213.0.3:3128`.
4. **Docker gate (`quack-docker-gate`)** - Runs `node packages/distributor/src/docker-gate.ts` as the only container mounting `/var/run/docker.sock:ro`, joined to an internal `quack-docker` network shared only with `quack-v1`. Point `quack-v1` at `QUACK_DOCKER_HOST=tcp://quack-docker-gate:2375`.

> Warning: Never run one-off containers via `docker compose run` on a service with Traefik labels; Traefik routes live UI and webhook traffic to the temporary container. Always use `docker run --rm -l traefik.enable=false`.

### Forward-auth proxy secret

When placing Quack behind a forward-auth reverse proxy (such as Authentik + Traefik):

1. Set `QUACK_PROXY_SECRET` in the distributor environment.
2. Add a reverse-proxy middleware **after** forward-auth that injects `X-Quack-Proxy-Secret: <secret>`.
3. Route `POST /github/webhook` (if using GitHub) directly to `/apps/github/webhook` without SSO; `@quack/github` verifies HMAC signatures directly.

## Pre-rollout validation

Before restarting production on a new image or `deployment.json`, run the read-only validator against the production data volume and config:

```bash
docker run --rm -l traefik.enable=false \
  -v quack_quack-v1-data:/data:ro \
  -v /path/to/v1-deployment.json:/config/deployment.json:ro \
  -e QUACK_CONFIG=/config/deployment.json \
  -e QUACK_AGENTS_DIR=/app/agents \
  -e QUACK_DATA_DIR=/data \
  ghcr.io/fagerbergj/quack:v1-<sha> \
  node packages/runtime/src/validate.ts
```

The validator checks `deployment.json`, every extension's `settingsProblems`, every agent bundle under `QUACK_AGENTS_DIR`, and every existing session's pinned `agent-def/agent.json`. Proceed only when it prints `N loaded, 0 failed` and exits `0`.

## Rolling deploy and rollback

1. Update the image pin and any matching `v1-deployment.json` change in the same commit.
2. Run pre-rollout validation against the new image and config (`0 failed`).
3. Drain `quack-v1` while the existing gate is still running so active sessions checkpoint cleanly on `SIGTERM`:

```bash
docker compose stop quack-v1
```

4. Recreate the gate, init container, sidecars (such as `quack-gmessages`), and `quack-v1` together:

```bash
docker compose up -d quack-docker-gate quack-v1-init quack-gmessages quack-v1
```

To roll back, revert the image pin and matching config commit, then repeat steps 3 and 4.

## Rebuilding the sessions catalog

If `catalog.sqlite` is ever out of sync with the session directories on disk, stop `quack-v1` and rebuild the catalog offline:

```bash
docker run --rm -l traefik.enable=false \
  -v quack_quack-v1-data:/data \
  -v /path/to/v1-deployment.json:/config/deployment.json:ro \
  -e QUACK_CONFIG=/config/deployment.json \
  -e QUACK_DATA_DIR=/data \
  ghcr.io/fagerbergj/quack:v1-<sha> \
  node packages/distributor/src/catalog-rebuild.ts
```

## Verification

- **Check running commit** - `curl -s http://<tailnet-host>:<port>/version` matches the deployed SHA.
- **Check SSO redirect** - `curl -s -o /dev/null -w "%{http_code}\n" https://<your-quack-host>/` returns `302`.
- **Check GitHub webhook** - An unsigned `POST` to `https://<your-quack-host>/github/webhook` returns HTTP `401` with `{"error":"bad signature"}`.
- **Check extensions** - `quack app google /status`, `quack app messages /status`, and `quack app schedules /` return HTTP `200` with expected state.
