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

# A successful module build alone can silently omit an unregistered directory.
# Check the files selected by the registry configuration before publishing.
"${buf[@]}" export "$stage" --output "$stage/selected"
python3 - "$stage" <<'PYTHON'
from pathlib import Path
import sys
stage = Path(sys.argv[1])
def protos(root):
    return {p.relative_to(root): p.read_bytes() for p in root.rglob("*.proto")}
source, selected = protos(stage / "contracts"), protos(stage / "selected")
if source != selected:
    missing = sorted(k for k in source.keys() | selected.keys() if source.get(k) != selected.get(k))
    raise SystemExit("Check buf.registry.yaml for " + ", ".join(map(str, missing)))
print(f"Verified all {len(source)} Cloud Protobuf files in the release workspace")
PYTHON
if [[ "${1:-}" == publish ]]; then
    [[ "${GITHUB_EVENT_NAME:-}" == workflow_dispatch && "${GITHUB_REF:-}" == refs/heads/main &&
       "${GITHUB_REPOSITORY:-}" == spitzli/cloud && "${RELEASE_VERSION:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
        { echo 'Publish via Core release on main.' >&2; exit 1; }
    "${buf[@]}" push "$stage" --create --create-visibility public --label main --label "v$RELEASE_VERSION" \
        --source-control-url https://github.com/spitzli/cloud
fi
