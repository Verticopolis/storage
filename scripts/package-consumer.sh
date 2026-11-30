#!/usr/bin/env sh
# Installs the packed package into an empty project, as a consumer would, and
# checks that every entry point imports in Node and typechecks under nodenext
# resolution. Run from the repository root after `npm ci`.
set -eu

root=$(pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

tgz=$(sh scripts/pack-storage.sh 0.0.0-consumer "$work/pack")
cd "$work"
npm init -y > /dev/null
npm install --silent --no-audit --no-fund "$tgz" > /dev/null
ln -s "$root/node_modules/typescript" node_modules/typescript
ln -s "$root/node_modules/@types" node_modules/@types

cat > check.mts <<'TS'
import { memoryStore, isKey, type GameStore } from "@verticopolis/storage";
import { openIndexedDbStore } from "@verticopolis/storage/indexeddb";
import { openShellStore } from "@verticopolis/storage/shell";
import { createFileStore, flushPage, storageRoute } from "@verticopolis/storage/node";

const store: GameStore = memoryStore();
void [store, isKey, openIndexedDbStore, openShellStore, createFileStore, flushPage, storageRoute];
TS
cat > tsconfig.json <<'JSON'
{ "compilerOptions": { "module": "nodenext", "moduleResolution": "nodenext", "strict": true, "noEmit": true, "lib": ["ES2022", "DOM"], "types": ["node"] }, "files": ["check.mts"] }
JSON
node node_modules/typescript/bin/tsc -p tsconfig.json

node --input-type=module -e '
  const entries = ["@verticopolis/storage", "@verticopolis/storage/indexeddb", "@verticopolis/storage/shell", "@verticopolis/storage/node"];
  for (const name of entries) await import(name);
  const { createFileStore } = await import("@verticopolis/storage/node");
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const store = await createFileStore(join(mkdtempSync(join(tmpdir(), "consumer-")), "game"));
  await store.write("slot", new Uint8Array([1, 2]));
  if ((await store.read("slot"))?.join() !== "1,2") throw new Error("round trip failed");
  console.log("package consumer: every entry point imports and typechecks");
'
