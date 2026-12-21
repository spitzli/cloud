#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
if [[ -n "${BUF_BIN:-}" ]]; then buf=("$BUF_BIN"); else buf=(bun --no-env-file "$PWD/node_modules/.bin/buf"); fi
stage="$(mktemp -d)"
trap 'python3 -c "import shutil, sys; shutil.rmtree(sys.argv[1])" "$stage"' EXIT

"${buf[@]}" export . -o "$stage/contracts"
cp buf.registry.yaml "$stage/buf.yaml"
cp LICENSES/Apache-2.0.txt "$stage/contracts/LICENSE"
"${buf[@]}" lint "$stage"
"${buf[@]}" build "$stage" -o /dev/null
if [[ "${1:-}" == publish ]]; then
    "${buf[@]}" push "$stage" --create --create-visibility public \
        --source-control-url https://github.com/spitzli/cloud
fi
