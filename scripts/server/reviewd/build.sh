#!/bin/sh
# M3.4-c3-b-3c-2a (docs/modules/M3.4.md, design note "One build holds everything that runs"): makes one build of the host
# review service in $1, from the DevOS checkout it is run in. Run by reviewd.Dockerfile; needs node, pnpm and the registry.
#   app/    the service and its packages (entry: app/dist/main.js)
#   house/  DevOS's own rules at this commit: rules.md and the catalogue as JSON
#   codex/  the pinned Codex CLI with its bwrap beside it
#   unit/   devos-reviewd.service, devos-reviewer.nft and the AppArmor profile
#   settings.json  the models, the account and the number of places (the installer makes config.json from it)
set -eu
OUT="$1"
[ ! -e "$OUT" ] || { echo "build: $OUT exists" >&2; exit 1; }
# The platform package of one version, by its registry checksum: the same commit always runs the same Codex.
CODEX_URL=https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-linux-x64.tgz
CODEX_SHA512='DRvCCqRt4krDATyxcEYVHHniCshGkSlDOAyZXp0APe1y9F3ZFlDnNKZSnGVtQVUPhjR/h5t4GeT8jCp/kUnfFw=='

pnpm install --frozen-lockfile --filter . --filter '@devos/review-host...'
pnpm --filter '@devos/review-host...' run build
mkdir -p "$OUT/house" "$OUT/codex" "$OUT/unit"
pnpm --filter @devos/review-host deploy --prod "$OUT/app"
rm -rf "$OUT/app/src" "$OUT/app/test"

cp rules.md "$OUT/house/rules.md"
node -e '
  const fs = require("node:fs");
  fs.writeFileSync(process.argv[1], JSON.stringify(require("yaml").parse(fs.readFileSync("docs/standards/build-standard.yaml", "utf8"))));
' "$OUT/house/build-standard.json"

node -e '
  const { createHash } = require("node:crypto");
  const [url, want, out] = process.argv.slice(1);
  (async () => {
    const r = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!r.ok) throw new Error("codex download " + r.status);
    const b = Buffer.from(await r.arrayBuffer());
    if (createHash("sha512").update(b).digest("base64") !== want) throw new Error("codex checksum");
    require("node:fs").writeFileSync(out, b);
  })().catch((e) => { console.error("build: " + e.message); process.exit(1); });
' "$CODEX_URL" "$CODEX_SHA512" "$OUT/codex.tgz"
tar -xzf "$OUT/codex.tgz" -C "$OUT/codex" --strip-components=3 --no-same-owner package/vendor/x86_64-unknown-linux-musl
rm "$OUT/codex.tgz"
[ -x "$OUT/codex/bin/codex" ]
[ -x "$OUT/codex/codex-resources/bwrap" ]

cp scripts/server/reviewd/devos-reviewd.service scripts/server/reviewd/devos-reviewer.nft scripts/server/reviewd/devos-review-codex.apparmor "$OUT/unit/"
cp scripts/server/reviewd/settings.json "$OUT/settings.json"
