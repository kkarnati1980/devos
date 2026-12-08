# M3.1 c2-b-ii-a (docs/modules/M3.1.md, decision C; pre-review 1, high): the interim role image. It runs M0.5's spike
# runner (scripts/phase0/agent-spike, unchanged) on a base pinned by digest, and declares no ENV or VOLUME of its own, so
# it passes the launcher's own `checkImageConfig` (the spike's Dockerfile sets `NODE_ENV`, which that check refuses, and
# `HOME`, which the plan sets on every run anyway). The installer checks the built image's config before it is pinned.
# Pre-review 2 (high): the build context is scripts/phase0/agent-spike itself, because the repo's .dockerignore (which
# guards the app image) excludes scripts/phase0; that directory has no ignore file of its own.
ARG NODE_IMAGE=unset
FROM ${NODE_IMAGE}
ARG NODE_IMAGE
RUN case "$NODE_IMAGE" in node:22-bookworm-slim@sha256:*) ;; *) echo "NODE_IMAGE must be node:22-bookworm-slim@sha256:<digest>" >&2; exit 1 ;; esac
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY run.mjs ./
USER node
ENTRYPOINT ["node", "/app/run.mjs"]
