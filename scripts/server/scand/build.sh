#!/bin/sh
# S6-c2-b-3b (docs/modules/S6.md, decision 20): makes one build of the host scan service in $1, from the DevOS checkout it
# is run in. Run by scand.Dockerfile; needs node, pnpm, npm's registry and GitHub.
#   app/        the service and its packages (entry: app/dist/scan-service-main.js)
#   house/      DevOS's own checks at this commit, at their paths in the repo, with the one package that they load
#   bin/, lib/  node, and the npm that came with it
#   gitleaks    the version that CI pins, by its checksum
#   unit/       devos-scand.service and devosscan.slice
#   settings.json  the owner of the projects' repos, as the host review service has it
set -eu
OUT="$1"
[ ! -e "$OUT" ] || { echo "build: $OUT exists" >&2; exit 1; }

pnpm install --frozen-lockfile --filter . --filter '@devos/readiness...'
pnpm --filter '@devos/sandbox...' run build
pnpm --filter @devos/readiness run build
mkdir -p "$OUT/house/node_modules" "$OUT/bin" "$OUT/lib" "$OUT/unit"
pnpm --filter @devos/readiness deploy --prod "$OUT/app"
rm -rf "$OUT/app/src" "$OUT/app/test" "$OUT/app/test-db"

for f in scripts/template/floor-check.mjs scripts/security/licence-check.mjs docs/security/licence-policy.json templates/golden-path; do
  mkdir -p "$OUT/house/$(dirname "$f")"
  cp -R "$f" "$OUT/house/$f"
done
cp -RL node_modules/yaml "$OUT/house/node_modules/yaml"
# Each check loads from the build alone, so a check that gets a new import fails here and not in a scan.
for f in scripts/template/floor-check.mjs scripts/security/licence-check.mjs templates/golden-path/addons/SM-06/files/src/migrations-check.mjs templates/golden-path/addons/SM-14/files/scripts/deps-check.mjs; do
  # By the environment: a check whose path is an argument takes itself for the program and runs.
  CHECK="$OUT/house/$f" node --input-type=module -e 'await import("file://" + process.env.CHECK)'
done

cp "$(command -v node)" "$OUT/bin/node"
cp -R "$(dirname "$(dirname "$(readlink -f "$(command -v npm)")")")" "$OUT/lib/npm"
ln -s ../lib/npm/bin/npm-cli.js "$OUT/bin/npm"
PATH="$OUT/bin:/usr/bin:/bin" npm --version
cp "$(node scripts/security/install-gitleaks.mjs)" "$OUT/gitleaks"
"$OUT/gitleaks" version

cp scripts/server/scand/devos-scand.service scripts/server/scand/devosscan.slice "$OUT/unit/"
cp scripts/server/reviewd/settings.json "$OUT/settings.json"
# The scans' own account reads all of it; nothing here is a secret.
chmod -R u=rwX,go=rX "$OUT"
