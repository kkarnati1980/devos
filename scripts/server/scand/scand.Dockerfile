# S6-c2-b-3b (docs/modules/S6.md, decision 20): the host scan service's build. The installer has Docker write this
# build's files to a directory (`--output type=local`) and runs them on the host; no image is kept or run. The base is glibc, so the
# extracted node runs on the host, and it is passed by digest, as for the sandbox launcher (packages/sandbox/sandboxd.Dockerfile).
ARG NODE_IMAGE=unset
FROM ${NODE_IMAGE} AS build
ARG NODE_IMAGE
RUN case "$NODE_IMAGE" in node:22-bookworm-slim@sha256:*) ;; *) echo "NODE_IMAGE must be node:22-bookworm-slim@sha256:<digest>" >&2; exit 1 ;; esac
ENV CI=1
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate
WORKDIR /src
COPY . .
RUN sh scripts/server/scand/build.sh /out && echo "$NODE_IMAGE" > /out/base-image

FROM scratch
COPY --from=build /out/ /
