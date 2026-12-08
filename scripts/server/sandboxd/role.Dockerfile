# M3.1 c2-b-ii-a (docs/modules/M3.1.md, decision C as amended by Codex PR424-r1 (1)): the interim role image is a
# fail-closed placeholder until M3.2 publishes the role images. M0.5's spike runner cannot serve a sandboxed run: it reads
# the model key from /run/secrets and needs MODEL, while a sandbox has no key and reaches the model only through its
# proxy (ANTHROPIC_BASE_URL, decisions 5 and 6). So no run is served by a broken runner: this image exits at once with
# the fixed line `sandbox-role-not-installed` and code 78, and quotes nothing. It is on a base pinned by digest and
# declares no ENV or VOLUME, so it passes the launcher's own `checkImageConfig`. Its build context is this directory.
ARG NODE_IMAGE=unset
FROM ${NODE_IMAGE}
ARG NODE_IMAGE
RUN case "$NODE_IMAGE" in node:22-bookworm-slim@sha256:*) ;; *) echo "NODE_IMAGE must be node:22-bookworm-slim@sha256:<digest>" >&2; exit 1 ;; esac
USER node
ENTRYPOINT ["node", "-e", "process.stderr.write('sandbox-role-not-installed\\n'); process.exit(78)"]
