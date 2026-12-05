# M3.1-b (docs/modules/M3.1.md, decision 3/5/7): the per-run egress proxy image. Built from the repo root by the
# launcher's installer (part c), which pins the result by digest in the catalogue (`proxyImage`).
# The final stage is `scratch` with only the node binary, its musl libraries, the CA bundle and the compiled package, so
# the image config declares no volume and no env name except PATH (checkImageConfig, PROXY_IMAGE_ENV).
# The base is passed by digest (`--build-arg NODE_IMAGE=node:22-alpine@sha256:…`); the build stops without one, so the
# same SHA always builds from the same base (pre-review).
ARG NODE_IMAGE=unset
FROM ${NODE_IMAGE} AS build
ARG NODE_IMAGE
RUN case "$NODE_IMAGE" in node:22-alpine@sha256:*) ;; *) echo "NODE_IMAGE must be node:22-alpine@sha256:<digest>" >&2; exit 1 ;; esac
WORKDIR /src
COPY packages/sandbox/package.json packages/sandbox/tsconfig.json ./
COPY tsconfig.base.json /tsconfig.base.json
COPY packages/sandbox/src ./src
RUN npm install --no-save --no-audit --no-fund typescript@5.6.3 @types/node@22.7.0 && npx tsc -p tsconfig.json \
 && mkdir -p /out/lib /out/usr/lib /out/etc/ssl/certs /out/app \
 && cp /lib/ld-musl-*.so.1 /out/lib/ && cp /usr/lib/libstdc++.so.6 /usr/lib/libgcc_s.so.1 /out/usr/lib/ \
 && cp /etc/ssl/certs/ca-certificates.crt /out/etc/ssl/certs/ && cp -r dist /out/app/dist && cp package.json /out/app/

FROM scratch
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /out/ /
ENV PATH=/usr/local/bin:/usr/bin:/bin
USER 1000:1000
EXPOSE 3128 8080
# Pre-review PR360 r3: a 96 MB heap makes V8 collect between model requests, so repeated 8 MiB bodies stay near 200 MB
# resident in the 512 MB container (AT6 memory test runs with these same flags, read from this line).
ENTRYPOINT ["/usr/local/bin/node", "--max-old-space-size=96", "/app/dist/proxy-main.js"]
