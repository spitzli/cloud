#!/bin/sh
set -eu

# The release build pins the same version in the installer and npm launcher.
version='@VERSION@'
base="https://github.com/spitzli/cloud/releases/download/v$version"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) arch=x86_64 ;;
  Linux-aarch64|Linux-arm64) arch=aarch64 ;;
  *) echo 'The prebuilt Spitzli CLI requires Linux x86-64 or ARM64 with glibc.' >&2; exit 1 ;;
esac
name="spitzli-v$version-$arch-unknown-linux-gnu"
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
    awk -v file="$archive" '$2 == file { print $1 "  " file }' SHA256SUMS | sha256sum --check --status
    tar -xzf "$archive" "$name/spitzli"
    chmod 755 "$name/spitzli"
    test "$("./$name/spitzli" --version)" = "spitzli $version"
  )
  mv -fT "$tmp/$name/spitzli" "$dest/spitzli"
)

install_spitzli
if [ "$run" = yes ]; then exec "$dest/spitzli" "$@"; fi
echo "Installed spitzli $version in $dest"
case ":$PATH:" in
  *":$dest:"*) ;;
  *) printf 'Add it to your PATH with export PATH="%s:$PATH"\n' "$dest" ;;
esac
