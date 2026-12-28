#!/usr/bin/env bash
set -euo pipefail

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/contracts" "$work/packages/client" "$work/packages/ui" "$work/crates/cloud-sdk" "$work/examples/ui-only-plugin" "$work/docs" target
cp -R contracts/. "$work/contracts/"
cp -R docs/reference "$work/docs/"
bash tools/package-npm.sh client "$work/packages/client"
bash tools/package-npm.sh ui "$work/packages/ui"
cp -R packages/client/src packages/client/examples "$work/packages/client/"
cp -R crates/cloud-sdk/src crates/cloud-sdk/schema crates/cloud-sdk/Cargo.toml crates/cloud-sdk/build.rs crates/cloud-sdk/README.md crates/cloud-sdk/LICENSE crates/cloud-sdk/NOTICE "$work/crates/cloud-sdk/"
cp -R examples/ui-only-plugin/{.gitignore,plugin.test.ts,isolated-page.ts,build.ts,plugin.json,vite.config.ts,tsconfig.json,src,package.json,README.md} "$work/examples/ui-only-plugin/"
ui_archive="$(npm pack "$work/packages/ui" --pack-destination "$work/examples/ui-only-plugin" --ignore-scripts --silent)"
bun - "$work/examples/ui-only-plugin/package.json" "$ui_archive" <<'JS'
const [examplePath, archive] = process.argv.slice(2);
const example = await Bun.file(examplePath).json();
example.dependencies['@spitzli/ui'] = 'file:./' + archive;
await Bun.write(examplePath, JSON.stringify(example, null, 2) + '\n');
JS
for directory in "$work" "$work/contracts" "$work/examples/ui-only-plugin"; do
    cp LICENSES/Apache-2.0.txt "$directory/LICENSE"
    cp NOTICE "$directory/NOTICE"
done
node_modules/.bin/buf build --path contracts/spitzli/cloud/v1 --path contracts/spitzli/iam/v1 --as-file-descriptor-set -o "$work/docs/reference/cloud.bin"
node_modules/.bin/buf build --path contracts/spitzli/provider/hosting/v1 --as-file-descriptor-set -o "$work/contracts/provider.bin"
node_modules/.bin/buf build --path contracts/spitzli/provider/identity/v1 --as-file-descriptor-set -o "$work/contracts/identity-provider.bin"
node_modules/.bin/buf build --path contracts/spitzli/provider/queue/v1 --path contracts/spitzli/plugin/control/v1 --path contracts/spitzli/plugin/events/v1 --as-file-descriptor-set -o "$work/contracts/plugin.bin"
(
    cd "$work"
    find . -type f ! -name SHA256SUMS.tmp -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS.tmp
    mv SHA256SUMS.tmp SHA256SUMS
)
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$work" --use-compress-program='gzip -n' -cf target/spitzli-cloud-contracts.tar.gz .
