# The v1 image: one build serves the distributor (with its session processes), the GitHub, schedules, Sleeper and reMarkable services; compose picks
# the entrypoint. Session processes review code, so the image carries git and Go.
# oasdiff checks contract versions for breaking changes (packages/contracts); pinned to a release.
FROM golang:1.27.4-trixie AS oasdiff
RUN go install github.com/oasdiff/oasdiff@v1.34.0

FROM node:26.14-trixie-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/catalog/package.json packages/catalog/
COPY packages/cli/package.json packages/cli/
COPY packages/contracts/package.json packages/contracts/
COPY packages/distributor/package.json packages/distributor/
COPY packages/eval/package.json packages/eval/
COPY packages/github/package.json packages/github/
COPY packages/google/package.json packages/google/
COPY packages/home/package.json packages/home/
COPY packages/judge/package.json packages/judge/
COPY packages/memory/package.json packages/memory/
COPY packages/messages/package.json packages/messages/
COPY packages/research/package.json packages/research/
COPY packages/runtime/package.json packages/runtime/
COPY packages/remarkable/package.json packages/remarkable/
COPY packages/schedules/package.json packages/schedules/
COPY packages/capacity/package.json packages/capacity/
COPY packages/subagent/package.json packages/subagent/
COPY packages/sleeper/package.json packages/sleeper/
COPY packages/sdk/package.json packages/sdk/
COPY packages/session/package.json packages/session/
COPY packages/web/package.json packages/web/
COPY packages/workflows/package.json packages/workflows/
# The postinstall patches liqe's grammar (packages/catalog's query parser), so its script comes first.
COPY tools/patch-liqe.ts tools/
# typescript is a dev dependency the sessions run, so nothing is omitted.
RUN --mount=type=cache,target=/root/.npm npm ci

FROM deps AS web
# The page builds q strings with the sdk's escapeTerm (@quack/sdk/query), so the sdk's source is in the build too.
COPY packages/sdk packages/sdk
COPY packages/web packages/web
RUN npm run build -w packages/web

FROM node:26.14-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 python3-venv && rm -rf /var/lib/apt/lists/*
# rmc draws reMarkable notebooks (packages/remarkable); its venv comes first on PATH so python3 finds it.
COPY packages/remarkable/requirements.txt /tmp/rm-requirements.txt
RUN python3 -m venv /opt/rmc && /opt/rmc/bin/pip install --no-cache-dir --no-deps -r /tmp/rm-requirements.txt && rm /tmp/rm-requirements.txt
COPY --from=oasdiff /usr/local/go /usr/local/go
COPY --from=oasdiff /go/bin/oasdiff /usr/local/bin/oasdiff
ENV PATH=/opt/rmc/bin:/usr/local/go/bin:/app/node_modules/.bin:$PATH
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
# @quack/contracts nests typescript@6 for its runtime JS compiler API while root node_modules carries TS 7 tsc.
COPY --from=deps /app/packages/contracts/node_modules packages/contracts/node_modules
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
