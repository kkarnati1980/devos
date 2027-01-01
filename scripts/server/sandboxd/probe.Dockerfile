# M3.1 c4 (docs/modules/M3.1.md, "c4 design" (1), AT11): the `probe` role's image, built by install-sandboxd.sh on the
# same digest-pinned base as the role placeholder (role.Dockerfile). It declares no ENV or VOLUME, so it passes the
# launcher's own `checkImageConfig`, and runs one fixed script that only measures (probe-inside.mjs). Its build context is
# this directory.
ARG NODE_IMAGE=unset
FROM ${NODE_IMAGE}
ARG NODE_IMAGE
RUN case "$NODE_IMAGE" in node:22-bookworm-slim@sha256:*) ;; *) echo "NODE_IMAGE must be node:22-bookworm-slim@sha256:<digest>" >&2; exit 1 ;; esac
COPY probe-inside.mjs /opt/devos/probe-inside.mjs
USER node
ENTRYPOINT ["node", "/opt/devos/probe-inside.mjs"]
