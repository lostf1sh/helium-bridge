# helium-bridge (`hb`)

Agentic command line control for [Helium](https://helium.computer): drive pages, tabs, windows and groups,
react to browser events, rewrite or block URLs, run userscripts, read history, and give coding agents a skill
that knows all of it.

## Install

    git clone <this repo> && cd helium-bridge && ./install.sh

The installer builds `hb` (installs Bun if needed), registers it with Helium, turns on Helium's DevTools
endpoint (quit Helium first), links `~/.local/bin/hb`, and installs the `helium` skill for every coding agent
it finds (Claude Code, Codex/`~/.agents`, Cursor, OpenCode). One manual step, once:
helium://extensions → Developer mode → Load unpacked → `extension/`. Then `hb doctor`.

Helium asks "allow remote debugging?" once each time it opens: hb keeps that one connection and shares it
between every `hb browse` session, so it doesn't ask again until Helium restarts.

## How it works

- **`hb browse …`, `hb repl`**: the browse client in `vendor/browse-core` (Apache-2.0, see its LICENSE;
  agent-browser's commands over its own small DevTools client) built as `dist/hb-browse`. It talks to the
  shared connection the native host holds (`src/cdp-proxy.ts`).
- **everything else**: `hb` ⇄ unix socket (0600) ⇄ `hb` as native messaging host ⇄ MV3 extension (`extension/`).

| | |
|---|---|
| `src/main.ts` | entry, CLI dispatch |
| `src/host.ts` | native messaging host ⇄ socket relay, starts the DevTools proxy |
| `src/cdp-proxy.ts` | one DevTools connection to Helium, multiplexed for every browse session |
| `src/browse.ts` | `hb browse` / `hb repl` → `dist/hb-browse`, data in `~/Library/Application Support/helium-bridge` |
| `src/hooks.ts` | `hb on`, `hb hooks` (event/at/every hooks, rewrite/block → declarativeNetRequest), LaunchAgent |
| `src/scripts.ts` | userscripts → `extension/userscripts/*.js` + `chrome.scripting.registerContentScripts` |
| `src/data.ts` | history, report, bookmarks, downloads |
| `src/skills.ts` | the agent skill (`skills/helium`), built into the binary; `hb skills install` |
| `src/setup.ts` | setup, doctor |
| `scripts/patch-vendor.sh` | hb's changes to the browse client: no telemetry or feedback reports, renamed |

Updating the browse client: replace `vendor/browse-core` with the upstream `plugins/cli/ts` folder
(tests, node_modules and dist left out), run `scripts/patch-vendor.sh`, then `bun run build`.

## Notes (Helium 0.23.3.1 / Chromium 159)

- Helium allows remote debugging on the default profile; the `devtools.remote_debugging.user-enabled` pref
  (helium://inspect/#remote-debugging) makes it listen on 127.0.0.1:9222 on every launch, Dock included, and it
  asks the user to allow each new connection. Headless Helium can't ask, so it refuses.
- MV2 still loads and blocking webRequest works, but MV2 lacks tabGroups/scripting → MV3; rewrite/block use DNR
  (rules without `resourceTypes` skip main_frame, so block rules list every type).
- Not reachable from an extension: Helium's settings, themes beyond colors, its own UI.
