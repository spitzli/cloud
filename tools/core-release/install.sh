#!/bin/sh
set -eu

# The release build pins the same version in the installer and npm launcher.
version='@VERSION@'
base="https://github.com/spitzli/cloud/releases/download/v$version"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-gnu ;;
  Linux-aarch64|Linux-arm64) target=aarch64-unknown-linux-gnu ;;
  Darwin-x86_64) target=x86_64-apple-darwin ;;
  Darwin-arm64) target=aarch64-apple-darwin ;;
  *) echo 'The CLI requires macOS or Linux (glibc) on x86-64 or ARM64. On Windows use install.ps1.' >&2; exit 1 ;;
esac
name="spitzli-v$version-$target"
archive="$name.tar.gz"
if [ "${1:-}" = --exec ]; then
  shift
  dest="${XDG_CACHE_HOME:-$HOME/.cache}/spitzli/cli/$name"
  if [ -x "$dest/spitzli" ]; then exec "$dest/spitzli" "$@"; fi
  run=yes
else
  dest="${SPITZLI_INSTALL_DIR:-$HOME/.local/bin}"
  run=no
fi

install_spitzli() (
  umask 077
  mkdir -p "$dest"
  tmp=$(mktemp -d "$dest/.spitzli.XXXXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' HUP INT TERM
  for file in SHA256SUMS "$archive"; do
    curl -fsSL --proto '=https' --proto-redir '=https' "$base/$file" -o "$tmp/$file"
  done
  (
    cd "$tmp"
    expected=$(awk -v file="$archive" '$2 == file && NF == 2 { print $1 }' SHA256SUMS)
    if command -v sha256sum >/dev/null 2>&1; then
      actual=$(sha256sum "$archive")
    else
      actual=$(shasum -a 256 "$archive")
    fi
    [ -n "$expected" ] && [ "$expected" = "${actual%% *}" ] || { echo 'Missing or invalid CLI checksum' >&2; exit 1; }
    tar -xzf "$archive" "$name/spitzli"
    chmod 755 "$name/spitzli"
    test "$("./$name/spitzli" --version)" = "spitzli $version"
  )
  test ! -d "$dest/spitzli"
  mv -f "$tmp/$name/spitzli" "$dest/spitzli"
)

install_spitzli
if [ "$run" = yes ]; then exec "$dest/spitzli" "$@"; fi
echo "Installed spitzli $version in $dest"
case ":$PATH:" in
  *":$dest:"*) ;;
  *) printf 'Add it to your PATH with export PATH="%s:$PATH"\n' "$dest" ;;
esac
