# M3.1-c2-b-ii (docs/modules/M3.1.md, design note "The launcher runs on the host from a pinned build"): builds the host
# launcher `devos-sandboxd`. The installer never runs this image: it copies the `out` stage's files to the host with
# `docker create` + `docker cp` and runs them there as a root systemd service. The base is passed by digest
# (`--build-arg NODE_IMAGE=node:22-bookworm-slim@sha256:…`); the build stops without one, so the same SHA always builds
# from the same base. The bookworm (glibc) node binary runs on the Ubuntu host.
ARG NODE_IMAGE=unset
FROM ${NODE_IMAGE} AS build
ARG NODE_IMAGE
RUN case "$NODE_IMAGE" in node:22-bookworm-slim@sha256:*) ;; *) echo "NODE_IMAGE must be node:22-bookworm-slim@sha256:<digest>" >&2; exit 1 ;; esac
WORKDIR /src
COPY packages/sandbox/package.json packages/sandbox/tsconfig.json ./
COPY tsconfig.base.json /tsconfig.base.json
COPY packages/sandbox/src ./src
RUN npm install --no-save --no-audit --no-fund typescript@5.6.3 @types/node@22.7.0 && npx tsc -p tsconfig.json \
 && mkdir -p /out && cp /usr/local/bin/node /out/node && cp -r dist /out/dist && cp package.json /out/package.json

FROM scratch AS out
COPY --from=build /out/ /
