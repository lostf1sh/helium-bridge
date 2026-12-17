#!/bin/sh
# hb installer: builds hb, wires it into Helium and gives every coding agent on this Mac the helium skill.
#
#   ./install.sh                 from a clone of this repo
#   HB_REPO=https://github.com/lostf1sh/helium-bridge.git sh -c "$(curl -fsSL https://raw.githubusercontent.com/lostf1sh/helium-bridge/main/install.sh)"   clones into ~/.local/share/helium-bridge first
#
# Safe to run again: it updates what it set up before.
set -eu

say() { printf '\033[1m%s\033[0m\n' "$*"; }
die() { printf 'install: %s\n' "$*" >&2; exit 1; }

os=$(uname -s)
case $os in Darwin|Linux) ;; *) die "this installer is for macOS and Linux (Windows: install.ps1)" ;; esac

# 1. the source
here=$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)
if [ -n "$here" ] && [ -f "$here/src/main.ts" ]; then
  root=$here
else
  [ -n "${HB_REPO:-}" ] || die "run ./install.sh from the repo, or set HB_REPO to its git url"
  root=${HB_HOME:-$HOME/.local/share/helium-bridge}
  if [ -d "$root/.git" ]; then git -C "$root" pull -q --ff-only; else git clone -q "$HB_REPO" "$root"; fi
fi
cd "$root"

# 2. Helium
helium=
if [ "$os" = Darwin ]; then
  for p in /Applications/Helium.app "$HOME/Applications/Helium.app"; do [ -d "$p" ] && helium=$p && break; done
  data="$HOME/Library/Application Support/net.imput.helium"
else
  helium=$(command -v helium 2>/dev/null || command -v helium-browser 2>/dev/null || true)
  data="${CHROME_CONFIG_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}}/net.imput.helium"
  [ -n "$helium" ] || [ ! -d "$data" ] || helium=appimage   # an AppImage isn't on PATH; its profile shows it ran
fi
[ -n "$helium" ] || die "Helium isn't installed (or hasn't been opened once): get it from https://helium.computer, then run this again"

# 3. Bun (builds hb)
bun=$(command -v bun 2>/dev/null || true)
[ -n "$bun" ] || { [ -x "$HOME/.bun/bin/bun" ] && bun=$HOME/.bun/bin/bun; } || true
if [ -z "$bun" ]; then
  # Bun's installer is a script from the network: never run it without a yes.
  if [ "${HB_INSTALL_BUN:-}" != 1 ]; then
    [ -r /dev/tty ] || die "Bun is needed to build hb: install it (https://bun.sh), or run again with HB_INSTALL_BUN=1"
    printf 'Bun is needed to build hb. Install it now with its official script from https://bun.sh/install? [y/N] '
    read -r answer </dev/tty
    case $answer in y|Y|yes) ;; *) die "install Bun (https://bun.sh), then run this again" ;; esac
  fi
  say "Installing Bun"
  curl --proto '=https' --tlsv1.2 -fsSL https://bun.sh/install | bash >/dev/null
  bun=$HOME/.bun/bin/bun
fi
command -v cc >/dev/null 2>&1 || die "a C compiler is needed: $([ "$os" = Darwin ] && echo 'run xcode-select --install' || echo 'install gcc or clang')"

# 4. build (stage inside dist/ so replacing a running binary is atomic and cleans Bun temp files)
say "Building hb"
mkdir -p "$root/dist"
staging=$(mktemp -d "$root/dist/.install-staging.XXXXXX")
trap 'rm -rf "$staging"' EXIT
(cd "$staging" && "$bun" build "$root/src/main.ts" --compile --outfile "$staging/hb" >/dev/null)
mv -f "$staging/hb" "$root/dist/hb"
(cd "$root/vendor/browse-core" && sh scripts/build.sh --bun-only --out "$staging/hb-browse" >/dev/null)
rm -f "$root/vendor/browse-core"/.*.bun-build
mv -f "$staging/hb-browse" "$root/dist/hb-browse"
mv -f "$staging/hb-libc.so" "$root/dist/hb-libc.so"
rm -rf "$staging"
trap - EXIT

# 5. Helium: native host, DevTools endpoint, command on PATH
# Helium keeps SingletonLock in its profile while it runs
if [ -L "$data/SingletonLock" ] && ! grep -q '"user-enabled":true' "$data/Local State" 2>/dev/null; then
  say "Helium is open: quit it so hb can turn on its DevTools endpoint, then press Enter"
  read -r _ </dev/tty || true
fi
say "Connecting hb to Helium"
./dist/hb setup

# 6. skills for the coding agents found here
say "Installing the helium skill for your coding agents"
./dist/hb skills install --auto

# Refresh running hooks service and native host on updates (no-ops on a fresh install)
./dist/hb hooks restart --if-installed || true
if ./dist/hb call ping >/dev/null 2>&1; then
  ./dist/hb reload >/dev/null 2>&1 || true
fi

# 7. what's left is in hb setup's last line above: on macOS Helium adds the extension itself at its next start
# and asks to enable it; on Linux it is loaded once from its folder.
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) say "Add ~/.local/bin to your PATH to type hb anywhere";; esac
echo
if [ "$os" = Darwin ]; then
  say "Last step: open (or restart) Helium, click \"Action Required\" at the top right and enable Helium Bridge."
  echo "Helium then asks once per launch to allow remote debugging: allow it."
else
  say "Last step, once: helium://extensions → Developer mode → Load unpacked → $root/extension"
fi
echo "Then check everything with:  hb doctor"
