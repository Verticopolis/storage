#!/bin/sh
# Builds the package into lib/: JavaScript plus declarations, from src/ alone.
set -eu
rm -rf lib
npx tsc -p tsconfig.build.json
