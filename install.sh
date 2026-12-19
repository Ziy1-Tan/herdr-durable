#!/bin/sh
set -eu

REPO_URL="${HERDR_DURABLE_URL:-https://raw.githubusercontent.com/Ziy1-Tan/herdr-durable/main}"
ACTION="${1:-install}"
case "$ACTION" in
  install|uninstall) ;;
  *) echo "Usage: install.sh [install|uninstall]" >&2; exit 2 ;;
esac
[ "$#" -le 1 ] || { echo "Usage: install.sh [install|uninstall]" >&2; exit 2; }

for command in curl node; do
  command -v "$command" >/dev/null 2>&1 || { echo "Error: '$command' is required." >&2; exit 1; }
done

DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
INSTALL_DIR="${HERDR_DURABLE_HOME:-$DATA_HOME/herdr-durable}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' 0 HUP INT TERM

FILES="core.js hc-lib.js hc-durable.js hc-pi.js hc-install.js"
for file in $FILES; do
  curl -fsSL --retry 3 --connect-timeout 10 "$REPO_URL/$file" -o "$TMP_DIR/$file"
done

mkdir -p "$INSTALL_DIR"
for file in $FILES; do
  cp "$TMP_DIR/$file" "$INSTALL_DIR/$file"
done

exec node "$INSTALL_DIR/hc-install.js" "$ACTION"
