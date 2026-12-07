# M3.1-c2-b-ii (docs/modules/M3.1.md, "The role image (first version)"): one sandbox image for the builder, tester and
# architect roles until M3.2 defines the Builder's own contents (a catalogue change). From the same pinned base as the
# launcher; user 1000, no VOLUME and no ENV beyond the base's NODE_VERSION, YARN_VERSION and PATH, so
# checkImageConfig(…, "sandbox") accepts it. The installer builds it on the server and pins it by its local image id.
ARG NODE_IMAGE=unset
FROM ${NODE_IMAGE}
ARG NODE_IMAGE
RUN case "$NODE_IMAGE" in node:22-bookworm-slim@sha256:*) ;; *) echo "NODE_IMAGE must be node:22-bookworm-slim@sha256:<digest>" >&2; exit 1 ;; esac
USER 1000:1000
WORKDIR /work
