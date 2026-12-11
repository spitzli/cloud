#!/usr/bin/env bash
set -euo pipefail

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/contracts" "$work/packages/client" "$work/packages/ui" "$work/crates/cloud-sdk" "$work/examples/ui-only-plugin" "$work/docs" target
cp -R contracts/. "$work/contracts/"
cp -R docs/reference "$work/docs/"
cp -R packages/client/src packages/client/examples packages/client/package.json "$work/packages/client/"
cp -R packages/ui/src packages/ui/package.json "$work/packages/ui/"
cp -R crates/cloud-sdk/src crates/cloud-sdk/schema crates/cloud-sdk/Cargo.toml crates/cloud-sdk/build.rs crates/cloud-sdk/README.md crates/cloud-sdk/LICENSE crates/cloud-sdk/NOTICE "$work/crates/cloud-sdk/"
cp examples/ui-only-plugin/build.ts examples/ui-only-plugin/page.ts examples/ui-only-plugin/README.md "$work/examples/ui-only-plugin/"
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
for directory in "$work" "$work/contracts" "$work/packages/client" "$work/packages/ui" "$work/examples/ui-only-plugin"; do
    cp LICENSES/Apache-2.0.txt "$directory/LICENSE"
    cp LICENSES/NOTICE-Apache-2.0.txt "$directory/NOTICE"
done
node_modules/.bin/buf build --path contracts/spitzli/cloud/v1 --as-file-descriptor-set -o "$work/docs/reference/cloud.bin"
node_modules/.bin/buf build --path contracts/spitzli/provider/hosting/v1 --as-file-descriptor-set -o "$work/contracts/provider.bin"
node_modules/.bin/buf build --path contracts/spitzli/provider/identity/v1 --as-file-descriptor-set -o "$work/contracts/identity-provider.bin"
node_modules/.bin/buf build --path contracts/spitzli/provider/queue/v1 --path contracts/spitzli/plugin/control/v1 --path contracts/spitzli/plugin/events/v1 --as-file-descriptor-set -o "$work/contracts/plugin.bin"
(
    cd "$work"
    find . -type f ! -name SHA256SUMS.tmp -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS.tmp
    mv SHA256SUMS.tmp SHA256SUMS
)
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$work" --use-compress-program='gzip -n' -cf target/spitzli-cloud-contracts.tar.gz .
