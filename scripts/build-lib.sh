#!/usr/bin/env sh
# Builds the package into lib/ (`npm run build`): one ES module per source
# module and its declarations (tsconfig.build.json), with `.js` on every
# relative import in the declarations (scripts/dts-extensions.ts), so a
# project with nodenext resolution follows them. Run from the repository root.
set -eu

rm -rf lib
npx tsc -p tsconfig.build.json
node scripts/dts-extensions.ts lib
