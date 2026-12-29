#!/bin/sh
# Runs hb browse's commands against a real Helium, to see which ones work there.
#
#   tests/browse-smoke.sh [--keep] [filter]
#
# Starts its own Helium with a throwaway profile (a plain debugging port, so it asks nothing), loads the
# extension from extension/, serves tests/site on 127.0.0.1 and runs each command in one session. Nothing of
# yours is touched: hb's state, Helium's profile and the downloads all live in one temp folder.
# Prints PASS or FAIL per command and exits 1 if any failed. `filter` runs only the checks whose name has it.
set -u
root=$(cd "$(dirname "$0")/.." && pwd)
hb=$root/dist/hb
[ -x "$hb" ] || { echo "build first: bun run build" >&2; exit 2; }
helium=${HELIUM_BIN:-/Applications/Helium.app/Contents/MacOS/Helium}
[ -x "$helium" ] || helium=$(command -v helium || true)
[ -n "$helium" ] || { echo "Helium not found (set HELIUM_BIN)" >&2; exit 2; }

keep= filter=
for a in "$@"; do case $a in --keep) keep=1 ;; *) filter=$a ;; esac; done

tmp=$(mktemp -d) || exit 2
tmp=$(cd "$tmp" && pwd -P) || exit 2
unset HB_SOCKET
export HB_HELIUM_DATA="$tmp/profile" HB_STATE_DIR="$tmp/state" HB_CONFIG_DIR="$tmp/config"
mkdir -p "$HB_HELIUM_DATA" "$HB_STATE_DIR" "$tmp/home" "$tmp/out" || exit 2
port=$((20000 + $$ % 20000))
site=http://127.0.0.1:$port

python3 -m http.server "$port" --bind 127.0.0.1 --directory "$root/tests/site" >/dev/null 2>&1 &
server=$!
# setup sees our profile as the default and links ~/.local/bin/hb. Give
# setup its own home without changing where the browser looks for one.
HOME="$tmp/home" XDG_CONFIG_HOME="$tmp/home/.config" \
"$hb" setup --profile "$HB_HELIUM_DATA" --dev >/dev/null 2>&1
# headless unless HB_SMOKE_HEADED=1 (a plain debugging port works headless; Helium's own switch doesn't)
headless=--headless=new
# A headless test can't answer a system password prompt.
case $(uname -s) in
  Darwin) headless="$headless --use-mock-keychain" ;;
  Linux) headless="$headless --password-store=basic" ;;
esac
[ -z "${HB_SMOKE_HEADED:-}" ] || headless=--no-default-browser-check
"$helium" --user-data-dir="$HB_HELIUM_DATA" --no-first-run --remote-debugging-port=0 $headless \
  --load-extension="$root/extension" about:blank >"$tmp/helium.log" 2>&1 &
browser=$!
cleanup() {
  "$hb" browse --session smoke close --all >/dev/null 2>&1
  kill "$browser" "$server" 2>/dev/null
  # this run's browse daemons only: each wrote its pid beside its socket
  for f in "$HB_STATE_DIR"/Browse/*.json; do
    [ -f "$f" ] && kill "$(sed -n 's/.*"pid": *\([0-9]*\).*/\1/p' "$f")" 2>/dev/null
  done
  [ -n "$keep" ] && echo "kept $tmp" || rm -rf "$tmp"
}
trap cleanup EXIT INT TERM

i=0
until "$hb" call ping >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -gt 40 ] && { echo "the extension never connected (see $tmp/helium.log)" >&2; keep=1; exit 2; }
  sleep 0.5
done

pass=0 fail=0 failed=
b() { "$hb" browse --session smoke "$@"; }
# t <name> <expected text or ""> <command...>: passes when the command exits 0 and its output has the text
t() {
  name=$1 want=$2; shift 2
  case $name in *"$filter"*) ;; *) return 0 ;; esac
  out=$("$@" 2>&1 </dev/null); code=$?
  ok=1
  [ "$code" -eq 0 ] || ok=
  if [ -n "$ok" ] && [ -n "$want" ]; then case $out in *"$want"*) ;; *) ok= ;; esac; fi
  if [ -n "$ok" ]; then pass=$((pass + 1)); echo "PASS $name"
  else
    fail=$((fail + 1)); failed="$failed
  $name"
    echo "FAIL $name (exit $code): $(printf '%s' "$out" | grep -v '^<<<' | grep -v '^<page-data' | head -n 3 | cut -c1-220 | tr '\n' ' ')"
  fi
}
# tfail <name> <text> <command...>: passes when the command fails and says the text (something Helium lacks)
tfail() {
  name=$1 want=$2; shift 2
  case $name in *"$filter"*) ;; *) return 0 ;; esac
  out=$("$@" 2>&1 </dev/null); code=$?
  case "$code:$out" in 0:*) ok= ;; *"$want"*) ok=1 ;; *) ok= ;; esac
  if [ -n "$ok" ]; then pass=$((pass + 1)); echo "PASS $name"
  else fail=$((fail + 1)); failed="$failed
  $name"; echo "FAIL $name (exit $code, wanted a failure saying \"$want\"): $(printf '%s' "$out" | head -n 2 | cut -c1-200 | tr '\n' ' ')"
  fi
}
home() { b open "$site/index.html" >/dev/null 2>&1; }

# A Helium that just started aborts navigations while its ad blocker loads its lists: wait until one works.
i=0
until home; do
  i=$((i + 1)); [ "$i" -gt 30 ] && { echo "the test site never loaded" >&2; exit 2; }
  sleep 1
done

# ---- pages and reading
t open "Hello from hb" b open "$site/index.html"
t snapshot "Submit" b snapshot
t "snapshot -i" "Submit" b snapshot -i
t "snapshot -c" "" b snapshot -c
t "snapshot find" "Submit" b snapshot find Submit
t "snapshot -s" "Ada" b snapshot -s "#people"
t read "Hello from hb" b read
t "read url" "Second page" b read "$site/page2.html"
t "read two urls" "Second page" b read "$site/page2.html" "$site/index.html"
t "read --http" "Second page" b read --http "$site/page2.html"
t read-urls "first" b read-urls "$site/data.json"
t links "page2.html" b links
t "get title" "hb test page" b get title
t "get url" "index.html" b get url
t "get text" "Hello from hb" b get text "#title"
t "get html" "Hello from hb" b get html "#title"
t "get attr" "page2.html" b get attr "#next" href
t "get count" "3" b get count "#list li"
t "get box" "" b get box "#title"
t "get styles" "" b get styles "#title"
t "is visible" "" b is visible "#title"
t "is enabled" "" b is enabled "#submit"
t "is unchecked" "" b is unchecked "#agree"
t form "Email" b form
t "form --all" "Email" b form --all
t query "Linus" b query "#people tbody tr"
t "query --fields" "Ada" b query "#people tbody tr" --fields "name=td"
t eval "hb test page" b eval "document.title"
t "eval object" "second" b eval "window.loadedData.items[1].name"
t styles "" b styles "#title" --property font-size

# ---- acting
t fill "" b fill "#name" "Ada Lovelace"
t "get value" "Ada Lovelace" b get value "#name"
t type "" b type "#email" "ada@example.com"
t focus "" b focus "#notes"
t "keyboard type" "" b keyboard type "typed "
t "keyboard inserttext" "" b keyboard inserttext "inserted"
t press "" b press "#notes" "Enter"
t keydown "" b keydown Shift
t keyup "" b keyup Shift
t check "" b check "#agree"
t "is checked" "" b is checked "#agree"
t uncheck "" b uncheck "#agree"
t select "" b select "#color" green
t "find label fill" "" b find label Notes fill "from find"
t "find role text" "Submit" b find role button --name Submit text
t "find text is visible" "" b find text "Page two" is visible
t hover "" b hover "#menu"
t "click" "" b click "#submit"
t "result after submit" "Ada Lovelace" b get text "#result"
t dblclick "" b dblclick "#title"
t "click text=" "" b click "text=Submit"
t "click role=" "" b click 'role=button[name="Submit"]'
t upload "" b upload "#file" "$root/tests/site/data.json"
t "upload shows in form" "data.json" b eval "document.querySelector('#file').files[0].name"
t drag "" b drag "#a" "#c"
t scroll "" b scroll down 400
t scrollintoview "" b scrollintoview "#bottom"
t "mouse move" "" b mouse move 50 50
t "mouse click" "" b mouse click 50 50
t "mouse wheel" "" b mouse wheel 200
t highlight "" b highlight "#title"
t "dialog (auto accepted)" "" b click "#alert"
t "after dialog" "alert closed" b get text "#result"
t "dialog status" "" b dialog status

# ---- waiting
t "wait selector" "" b wait "#result"
t "wait ms" "" b wait 200
t "wait --text" "" b wait --text "Hello from hb"
t "wait --fn" "" b wait --fn "document.readyState === 'complete'"
t "wait --url" "" b wait --url "**/index.html"
t "wait --load" "" b wait --load load

# ---- navigation, tabs, frames
t "click link" "Second page" b click "#next"
t back "" b back
t forward "" b forward
t reload "" b reload
t pushstate "" b pushstate "/pushed"
home
t "tab list" "" b tab list
t "tab new" "" b tab new "$site/page2.html"
t "tab" "" b tab
t "tab close" "" b tab close
home
t frame "" b frame "#frame"
t "frame text" "Second page" b get text h1
t "frame main" "" b frame main
t session "" b session
t "session list" "smoke" b session list

# ---- capture
t screenshot "" b screenshot "$tmp/out/shot.png"
t "screenshot --full" "" b screenshot --full "$tmp/out/full.png"
t "screenshot --annotate" "" b screenshot --annotate "$tmp/out/annotated.png"
t "screenshot element" "" b screenshot "#title" "$tmp/out/title.png"
t pdf "" b pdf "$tmp/out/page.pdf"
t "diff snapshot" "" b diff snapshot
t console "" b console
t errors "" b errors
t issues "" b issues
t "network requests" "" b network requests
t "network requests --reload" "data.json" b network requests --reload
t "network har start" "" b network har start
t "network har stop" "" b network har stop "$tmp/out/page.har"
t "network route" "" b network route "**/data.json" --abort
t "network unroute" "" b network unroute
t vitals "" b vitals
t a11y "" b a11y
t "trace start" "" b trace start
t "trace stop" "" b trace stop "$tmp/out/trace.json"
t "profiler start" "" b profiler start
t "profiler stop" "" b profiler stop "$tmp/out/profile.json"
t "perf trace" "" b perf trace --duration 1s
t "stream enable" "" b stream enable
t "stream status" "" b stream status
t "stream disable" "" b stream disable
t "logpoint list" "" b logpoint list
t tools "" b tools

# ---- storage and settings
home
t "storage local" "greeting" b storage local
t "storage local set" "" b storage local set color green
t "storage local get" "green" b storage local get color
t "storage session" "" b storage session
t cookies "hb_test" b cookies
t "cookies set" "" b cookies set smoke 1
t "state save" "" b state save "$tmp/out/state.json"
t "state load" "" b state load "$tmp/out/state.json"
t "clipboard write" "" b clipboard write "from hb"
t "clipboard read" "from hb" b clipboard read
t "set viewport" "" b set viewport 800 600
t "set media" "" b set media dark
t "set offline on" "" b set offline on
t "set offline off" "" b set offline off
t "set headers" "" b set headers '{"X-Smoke":"1"}'
t "set geo" "" b set geo 41.01 28.97
t "set device" "" b set device "iPhone 14"
t "set motion" "" b set motion instant
tfail "set lean (not in Helium)" "no engine filter" b set lean on
t "set permission" "" b set permission geolocation
t "set viewport reset" "" b set viewport reset
tfail "tab new --profile (not in Helium)" "isn't available in Helium" b tab new --profile Work "$site/page2.html"
t download "" b download "#dl" "$tmp/out/hello.txt"
t addinitscript "" b addinitscript "window.__smoke = 1"

# ---- scripting and the rest
t cdp "product" b cdp Browser.getVersion
t "cdp on the page" "" b cdp Page.getLayoutMetrics
t batch "hb test page" b batch "get title" "get url"
t "script -e" "hb test page" b script -e "return await page.title()"
t "script withTab" "Page two" b script --close -e "return await withTab('$site/page2.html', p => p.title())"
t repl "hb test page" "$hb" repl -e "return await page.title()"
t "flow steps" "" b flow steps
t "flow list" "" b flow list
t "notes set" "" b notes set "127.0.0.1:$port" "a note for the test site"
t "notes get" "a note" b notes get "127.0.0.1:$port"
t "notes list" "127.0.0.1" b notes list
t "notes rm" "" b notes rm "127.0.0.1:$port"
t "auth list" "" b auth list
t "plugin list" "" b plugin list
t "open --read" "Second page" b open "$site/page2.html" --read
t "open --lean loads normally" "--lean is off" b open "$site/page2.html" --lean
t "help has no upstream version limits" "" sh -c "! \"$hb\" browse --help-all | grep -E '0\\.2\\.[0-9]+|token policy|older Helium'"
t close "" b close

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ] || { echo "failed:$failed"; exit 1; }
