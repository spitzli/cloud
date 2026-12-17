#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || -z "$1" ]]; then
  echo "Usage: $0 IMAGE_TAG" >&2
  exit 2
fi

app_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
upstream="$(mktemp -d)"
trap 'rm -rf -- "$upstream"' EXIT

version=v4.21.0
revision=09bc53d6b7ff8008fa412aa785abde111fe775dd
git clone --quiet --single-branch --depth 1 --branch "$version" https://github.com/zitadel/zitadel.git "$upstream"
if [[ "$(git -C "$upstream" rev-parse HEAD)" != "$revision" ]]; then
  echo "Unexpected ZITADEL revision for $version" >&2
  exit 1
fi

git -C "$upstream" apply "$app_dir/spitzli.patch"
cp -R -- "$app_dir/brand/." "$upstream/apps/login/"

cd -- "$upstream"
pnpm --filter @zitadel/login... install --frozen-lockfile
NEXT_TELEMETRY_DISABLED=1 NX_DAEMON=false NX_NO_CLOUD=true pnpm nx run @zitadel/login:build
# Next serves public assets relative to the generated server in the standalone tree.
cp -R -- apps/login/public apps/login/.next/standalone/apps/login/
cp -- apps/login/LICENSE apps/login/.next/standalone/ZITADEL-LICENSE
docker build --tag "$1" apps/login
