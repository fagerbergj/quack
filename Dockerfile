# The v1 image: one build serves the distributor (with its session processes), the GitHub, automations, Sleeper and reMarkable services; compose picks
# the entrypoint. Session processes review code, so the image carries git and Go.
# oasdiff checks contract versions for breaking changes (packages/contracts); pinned to a release.
FROM golang:1.27.5-trixie AS oasdiff
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build go install github.com/oasdiff/oasdiff@v1.34.0

FROM node:26.15.1-trixie-slim AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/automations/package.json packages/automations/
COPY packages/browser/package.json packages/browser/
COPY packages/capacity/package.json packages/capacity/
COPY packages/catalog/package.json packages/catalog/
COPY packages/cli/package.json packages/cli/
COPY packages/computer-use/package.json packages/computer-use/
COPY packages/contracts/package.json packages/contracts/
COPY packages/distributor/package.json packages/distributor/
COPY packages/doctor/package.json packages/doctor/
COPY packages/eval/package.json packages/eval/
COPY packages/github/package.json packages/github/
COPY packages/google/package.json packages/google/
COPY packages/home/package.json packages/home/
COPY packages/homelab/package.json packages/homelab/
COPY packages/judge/package.json packages/judge/
COPY packages/memory/package.json packages/memory/
COPY packages/mockups/package.json packages/mockups/
COPY packages/news/package.json packages/news/
COPY packages/remarkable/package.json packages/remarkable/
COPY packages/research/package.json packages/research/
COPY packages/runtime/package.json packages/runtime/
COPY packages/sdk/package.json packages/sdk/
COPY packages/sentry/package.json packages/sentry/
COPY packages/session/package.json packages/session/
COPY packages/sleeper/package.json packages/sleeper/
COPY packages/subagent/package.json packages/subagent/
COPY packages/traces/package.json packages/traces/
COPY packages/web/package.json packages/web/
COPY packages/workflows/package.json packages/workflows/
# The postinstall patches liqe's grammar (packages/catalog's query parser), so its script comes first.
COPY tools/patch-liqe.ts tools/

FROM manifests AS deps
# Keep devDependencies (vitest, tsc, oxlint, knip) so review/impl sandboxes can hydrate repo/node_modules and run web tests offline.
RUN --mount=type=cache,target=/root/.npm npm ci

FROM deps AS web
# The page builds q strings with the sdk's escapeTerm (@quack/sdk/query), so the sdk's source is in the build too.
COPY packages/sdk packages/sdk
COPY packages/web packages/web
RUN npm run build -w packages/web

FROM node:26.15.1-trixie-slim
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked --mount=type=cache,target=/var/lib/apt/lists,sharing=locked apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates python3 python3-venv gcc libc6-dev
# Fallback author identity for sandbox commits; repo config and GIT_AUTHOR_*/GIT_COMMITTER_* override it.
RUN git config --system user.name "Quack" && git config --system user.email "quack@local"
# rmc draws reMarkable notebooks (packages/remarkable); its venv comes first on PATH so python3 finds it.
COPY packages/remarkable/requirements.txt /tmp/rm-requirements.txt
RUN --mount=type=cache,target=/root/.cache/pip python3 -m venv /opt/rmc && /opt/rmc/bin/pip install --no-deps -r /tmp/rm-requirements.txt && rm /tmp/rm-requirements.txt
COPY --from=oasdiff /usr/local/go /usr/local/go
COPY --from=oasdiff /go/bin/oasdiff /usr/local/bin/oasdiff
ENV PATH=/opt/rmc/bin:/usr/local/go/bin:/app/node_modules/.bin:$PATH
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY . .
COPY --from=web /app/packages/web/dist /app/web
# npm ci runs before the sources exist, so it links no bin for the workspace CLI.
RUN printf '#!/bin/sh\nexec node /app/packages/cli/src/main.ts "$@"\n' > /usr/local/bin/quack && chmod +x /usr/local/bin/quack
ENV QUACK_WEB_DIR=/app/web
# Declared last so a new commit invalidates no earlier layer; unset in local builds.
ARG QUACK_COMMIT
ARG QUACK_BUILT_AT
ENV QUACK_COMMIT=$QUACK_COMMIT QUACK_BUILT_AT=$QUACK_BUILT_AT
LABEL org.opencontainers.image.revision=$QUACK_COMMIT
USER node
