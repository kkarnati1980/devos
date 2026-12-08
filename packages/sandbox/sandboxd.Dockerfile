# M3.1 c2-b-ii (docs/modules/M3.1.md, decision A): the host launcher's build. The installer builds this image, copies
# `/node` and `/app` out of it with `docker create` + `docker cp`, and runs them on the host as `devos-sandboxd` (the image
# itself is never run). The base is glibc (the M0.5 base), so the extracted binary runs on the host; it is passed by
# digest (`--build-arg NODE_IMAGE=node:22-bookworm-slim@sha256:…`) and the build stops without one, so the same SHA
# always builds from the same base (as proxy.Dockerfile).
ARG NODE_IMAGE=unset
FROM ${NODE_IMAGE} AS build
ARG NODE_IMAGE
RUN case "$NODE_IMAGE" in node:22-bookworm-slim@sha256:*) ;; *) echo "NODE_IMAGE must be node:22-bookworm-slim@sha256:<digest>" >&2; exit 1 ;; esac
WORKDIR /src
COPY packages/sandbox/package.json packages/sandbox/tsconfig.json ./
COPY tsconfig.base.json /tsconfig.base.json
COPY packages/sandbox/src ./src
RUN npm install --no-save --no-audit --no-fund typescript@5.6.3 @types/node@22.7.0 && npx tsc -p tsconfig.json \
 && mkdir -p /out/app && cp -r dist /out/app/dist && cp package.json /out/app/ && cp /usr/local/bin/node /out/node

FROM scratch
COPY --from=build /out/ /
