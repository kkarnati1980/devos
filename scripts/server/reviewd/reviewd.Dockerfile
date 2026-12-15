# M3.4-c3-b-3c-2a (docs/modules/M3.4.md): the host review service's build. The installer builds this image, copies its files
# out with `docker create` + `docker cp`, and runs them on the host; the image itself is never run. The base is glibc, so the
# extracted node runs on the host, and it is passed by digest, as for the sandbox launcher (packages/sandbox/sandboxd.Dockerfile).
ARG NODE_IMAGE=unset
FROM ${NODE_IMAGE} AS build
ARG NODE_IMAGE
RUN case "$NODE_IMAGE" in node:22-bookworm-slim@sha256:*) ;; *) echo "NODE_IMAGE must be node:22-bookworm-slim@sha256:<digest>" >&2; exit 1 ;; esac
ENV CI=1
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate
WORKDIR /src
COPY . .
RUN sh scripts/server/reviewd/build.sh /out && cp /usr/local/bin/node /out/node

FROM scratch
COPY --from=build /out/ /
