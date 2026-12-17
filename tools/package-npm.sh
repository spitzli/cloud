#!/usr/bin/env bash
set -euo pipefail

package="${1:?Use client or ui}"
out="${2:?Provide an output directory}"
case "$package" in
    client|ui) ;;
    *) echo "Unknown npm package: $package" >&2; exit 1 ;;
esac
source="packages/$package"
mkdir -p "$out"
cp "$source/package.json" "$source/README.md" "$out/"
cp LICENSES/Apache-2.0.txt "$out/LICENSE"
cp NOTICE "$out/NOTICE"
node_modules/.bin/tsc -p "$source/tsconfig.build.json" --outDir "$out/dist"

if [[ "$package" == ui ]]; then
    cp -R "$source/src/assets" "$source/src/design.css" "$out/dist/"
    cp "$source"/src/svelte/*.svelte "$out/dist/svelte/"
fi

bun - "$out/package.json" <<'JS'
const manifestPath = process.argv[2];
const manifest = await Bun.file(manifestPath).json();
for (const [name, source] of Object.entries(manifest.exports)) {
  if (typeof source !== 'string') continue;
  const built = source.replace('./src/', './dist/').replace(/\.ts$/, '');
  if (built.endsWith('.css')) {
    manifest.exports[name] = built;
    continue;
  }
  manifest.exports[name] = { types: built + '.d.ts' };
  if (manifest.name === '@spitzli/ui' && name === '.') manifest.exports[name].svelte = built + '.js';
  manifest.exports[name].default = built + '.js';
}
manifest.files = ['dist', 'NOTICE'];
await Bun.write(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
JS
