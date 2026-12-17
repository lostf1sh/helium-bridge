#!/bin/sh
# Maintainer only: packs extension/ into release/helium-bridge.crx, signed with extension-key.pem (never committed),
# so `hb setup` can hand Helium a ready extension and nobody needs Developer mode. Run after changing extension/.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
key=${HB_EXTENSION_KEY:-$root/extension-key.pem}
[ -f "$key" ] || { echo "pack-extension: no signing key at $key" >&2; exit 1; }
helium=${HELIUM_BIN:-/Applications/Helium.app/Contents/MacOS/Helium}
[ -x "$helium" ] || helium=$(command -v helium || true)
[ -n "$helium" ] || { echo "pack-extension: Helium is needed to pack (set HELIUM_BIN)" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/helium-bridge" "$root/release"
# the extension as shipped: no userscripts someone installed locally
(cd "$root/extension" && tar cf - --exclude 'userscripts/*.js' .) | (cd "$tmp/helium-bridge" && tar xf -)
"$helium" --user-data-dir="$tmp/profile" --no-first-run --pack-extension="$tmp/helium-bridge" --pack-extension-key="$key" >/dev/null 2>&1 || true
[ -s "$tmp/helium-bridge.crx" ] || { echo "pack-extension: Helium didn't produce a package" >&2; exit 1; }
cp "$tmp/helium-bridge.crx" "$root/release/helium-bridge.crx"
version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$root/extension/manifest.json" | head -n 1)
sum=$(shasum -a 256 "$root/release/helium-bridge.crx" | cut -d' ' -f1)
printf '{\n  "version": "%s",\n  "sha256": "%s"\n}\n' "$version" "$sum" > "$root/release/extension.json"
echo "release/helium-bridge.crx  $version  $sum"
