#!/usr/bin/env bash
set -euo pipefail

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/contracts" "$work/packages/client" "$work/docs" target
cp -R contracts/. "$work/contracts/"
cp -R docs/reference "$work/docs/"
cp -R packages/client/src packages/client/examples packages/client/package.json "$work/packages/client/"
node_modules/.bin/tsc -p packages/client/tsconfig.build.json --outDir "$work/packages/client/dist"
node --input-type=module - "$work/packages/client/package.json" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const path = process.argv[2];
const manifest = JSON.parse(readFileSync(path, 'utf8'));
for (const [name, source] of Object.entries(manifest.exports)) {
  const built = source.replace('./src/', './dist/').replace(/\.ts$/, '');
  manifest.exports[name] = { types: built + '.d.ts', default: built + '.js' };
}
writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
JS
cp docs/architecture.md docs/operations.md docs/acceptance.md "$work/docs/"
cp LICENSE NOTICE "$work/"
cp LICENSE NOTICE "$work/packages/client/"
node_modules/.bin/buf build --path contracts/spitzli/cloud/v1 --as-file-descriptor-set -o "$work/docs/reference/cloud.bin"
node_modules/.bin/buf build --path contracts/spitzli/provider/v1 --as-file-descriptor-set -o "$work/contracts/provider.bin"
(
    cd "$work"
    find . -type f ! -name SHA256SUMS.tmp -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS.tmp
    mv SHA256SUMS.tmp SHA256SUMS
)
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$work" --use-compress-program='gzip -n' -cf target/spitzli-cloud-contracts.tar.gz .
