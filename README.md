<div align="center">

# helium-bridge (`hb`)

**Command-line and coding-agent control for [Helium](https://helium.computer).**

Drive the Helium browser you already use — with your open tabs, logins, cookies, groups, events, hooks, userscripts, and history.

[![CI](https://github.com/lostf1sh/helium-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/lostf1sh/helium-bridge/actions/workflows/test.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg)](#platform-support)

[Quick start](#quick-start) · [Examples](#what-you-can-do) · [Coding agents](#coding-agents) · [Platform support](#platform-support) · [How it works](#how-it-works) · [Security](#security)

</div>

---

Browser automation tools usually launch a blank headless profile without your sessions, extensions, or open tabs. `hb` attaches to your running Helium instead: a single CLI pairs a DevTools browse client (`hb browse`, `hb repl`) with an MV3 extension (`hb tabs`, `hb on`, `hb hooks`, `hb scripts`, `hb history`).

## Quick start

### macOS and Linux

```sh
git clone https://github.com/lostf1sh/helium-bridge.git && cd helium-bridge
./install.sh
```

### Windows

```powershell
git clone https://github.com/lostf1sh/helium-bridge.git
cd helium-bridge
powershell -ExecutionPolicy Bypass -File install.ps1
```

The installer builds `hb` (asking first before installing [Bun](https://bun.sh)), registers the native messaging host with Helium, turns off Helium's legacy remote-debugging switch, puts `hb` on your `PATH` (`~/.local/bin/hb` on macOS/Linux), and installs the `helium` skill for any coding agent it finds. Helium.app itself is never modified (on macOS that would break its code signature and Keychain access).

### Finish setup in Helium (once)

1. **Enable the extension:**
   - **macOS:** No store or Developer mode required. `hb setup` registers the signed package in `release/` as an external extension. Restart Helium, click **Action Required** at the top right, and enable **Helium Bridge**.
   - **Windows:** `hb setup` registers the signed package in the registry the same way; if it doesn't appear after restarting Helium, fall back to loading `extension/` unpacked.
   - **Linux (or `hb setup --dev` anywhere):** Open `helium://extensions`, enable **Developer mode**, click **Load unpacked**, and select `extension/`.
2. **Verify everything:**

```sh
hb doctor
```

No remote debugging port (`9222`), no per-launch *"allow remote debugging?"* prompt, and no *"controlled by automated test software"* banner. `hb browse` relays CDP through the extension's `chrome.debugger` API only while a session is attached, and detaches automatically when idle.

> [!TIP]
> While `hb browse` is actively attached to a tab, Chromium shows a temporary *"Helium Bridge" started debugging this browser* bar (which disappears automatically a few seconds after the session closes or goes idle). Chromium only hides that bar when Helium is launched with `--silent-debugger-extension-api`: on macOS `hb setup` installs a login LaunchAgent (`dev.hb.launch`) that opens the untouched normal Helium.app with that flag at login; run `hb launch` / `hb launch --restart` to launch that way right now, or `hb launch --install-login` / `--uninstall-login` to manage autostart. On Linux `hb setup` adds the flag to `~/.config/helium-browser-flags.conf`. macOS app bundles are intentionally left signed and untouched — replacing the executable breaks Keychain and TCC permissions. `--no-launcher` skips the autostart setup.

To remove the native host, external extension registration, and `PATH` link later, run `hb uninstall`.

### Updating

```sh
hb update          # pull latest commits, rebuild, refresh setup/skills, reload host & hooks
hb update --check  # see available updates without changing anything
```

If an update bumps the packaged extension (`release/helium-bridge.crx`), `hb update` notes the new version so you know to restart Helium to pick it up.

## What you can do

### Pages, snapshots, and scripts (`hb browse`, `hb repl`)

`hb browse` talks to Helium over the shared DevTools connection, keeps a warm background daemon, works in its own background tabs without disturbing your active tab, and returns compact interactive refs (`@e1`, `@e2`, …) plus change summaries after every action.

```sh
# Open a page in a session tab and inspect interactive elements
hb browse open https://example.com
hb browse snapshot -i
hb browse click @e1
hb browse fill @e3 "search query"

# Read the tab you are currently looking at, or extract multiple URLs
hb browse here
hb browse read https://a.example https://b.example

# Run a one-shot JS script and close its tabs automatically
hb browse script --close -e "return await withTab('https://example.com', p => p.title())"

# Start a persistent JS REPL over live pages
hb repl

# Attach per-site notes that appear at the top of snapshots
hb notes set example.com "Prefer the compact table view"
```

### Tabs, windows, and groups

```sh
hb tabs                                            # list tabs (id, window, title, url)
hb open https://news.ycombinator.com --background  # open a background tab
hb group 42 43 --title "Reading" --color blue      # group tabs
hb split 42 43                                     # tile two tabs side by side
hb peek https://docs.example.com                   # open a small floating window
hb closed && hb restore                            # inspect and restore closed tabs
hb eval active "document.title"                    # run JS in a tab
hb shot active page.png --full                     # full-page screenshot
```

### Events, hooks, and URL rewrite / block rules

Stream live browser events (`tab.*`, `window.*`, `group.*`, `download.*`, `bookmark.added`) or react to them with any executable:

```sh
hb events
hb on tab.navigated --match 'https://*.youtube.com/*' -- ~/bin/log-video
```

For persistent automations, schedules, and pre-load URL rules, configure `hooks.json` (`~/.config/hb/hooks.json` on macOS/Linux, `%APPDATA%\hb\hooks.json` on Windows). Run `hb hooks init` for a starter file, and `hb hooks install` to start it at login via LaunchAgent, a `systemd --user` service, or a Windows logon task:

```json
{
  "hooks": [
    {
      "name": "standup",
      "at": "09:55",
      "days": ["mon", "tue", "wed", "thu", "fri"],
      "run": ["~/bin/open-standup"]
    },
    {
      "name": "old-reddit",
      "rewrite": [
        { "match": "https://www.reddit.com/*", "to": "https://old.reddit.com{path}{query}" }
      ]
    },
    {
      "name": "focus",
      "block": ["https://*.tiktok.com/*"]
    }
  ]
}
```

Rewrite and block rules are synced to Chrome's `declarativeNetRequest` API, so they execute before pages load and persist inside the extension.

### Userscripts

Write userscripts in TypeScript or install existing `.user.js` files (standard `@match`, `@exclude-match`, `@include`, `@exclude`, `@run-at`, `@inject-into`, `@noframes` headers; no `GM_*` APIs). TypeScript files are bundled automatically with Bun.

```sh
hb scripts new clean-docs
hb scripts test clean-docs.user.ts https://example.com
hb scripts install clean-docs.user.ts
hb scripts list
```

> [!NOTE]
> Userscripts are registered with `chrome.scripting`; hb writes the built files into the extension's `userscripts/` folder (both for an unpacked extension and a packaged install). There is no **Allow user scripts** toggle to turn on.

### History, reports, bookmarks, and downloads

```sh
hb history --days 7 --domains       # most-visited domains over the last week
hb report --days 1                  # markdown summary of sites and active hours
hb bookmarks "rust"                 # search bookmarks (also: add, rm, tree)
hb downloads --limit 10             # list downloads (also: open, reveal, pause, cancel, get)
```

Need to connect another CDP tool (such as Playwright or Puppeteer) through the same extension bridge without opening port 9222? `hb cdp-url` prints the local proxy WebSocket URL.

## Coding agents

The `helium` agent skill is embedded directly inside the `hb` binary and teaches coding agents how to choose between `hb browse`, `hb repl`, and browser-level `hb` commands.

```sh
hb skills list                      # see detected agents and skill status
hb skills install                   # install/update for all detected agents
hb guide                            # print the skill (also: script, repl, commands, flows)
```

`hb skills install` auto-detects **Claude Code** (`~/.claude`), **Codex / `~/.agents`** (`~/.codex`), **Cursor** (`~/.cursor`), and **OpenCode** (`~/.config/opencode`).

## Platform support

Unit tests and binary builds run in CI on macOS, Linux, and Windows. End-to-end testing against a real Helium instance has been run on macOS so far.

| Feature | macOS | Linux | Windows |
|---|---|---|---|
| Tabs, windows, groups, events, hooks, userscripts, history, `hb eval`, `hb shot`, `hb cdp-url` | Tested on Helium | Built & CI unit-tested | Built & CI unit-tested |
| `hb browse`, `hb repl`, `hb notes` | Tested on Helium | Built by `install.sh` | Not available yet (client requires POSIX) |
| Extension installation | Signed external `.crx` (no Developer mode) | Load unpacked (`extension/`) | Registry external `.crx` (fallback: unpacked) |
| Hooks at login (`hb hooks install`) | LaunchAgent | `systemd --user` service | Task Scheduler logon task |

## How it works

```mermaid
flowchart LR
  CLI["hb CLI"] -->|"Unix socket (0600) / Windows named pipe + token"| Host["hb native host"]
  Host <-->|"Native messaging (stdio)"| Ext["MV3 Extension (extension/)"]
  Ext --> Browser["Helium chrome.* APIs"]

  Browse["hb browse / hb repl (dist/hb-browse)"] -->|"ws://127.0.0.1 + 144-bit token"| Proxy["Multiplexed CDP Proxy (src/cdp-proxy.ts)"]
  Host -.->|"starts & owns"| Proxy
  Proxy <-->|"Private loopback WS + 144-bit token"| Relay["chrome.debugger Relay (extension/cdp-relay.js)"]
  Relay --> Browser
```

- **Browser control (`hb <command>`):** Talks over a user-private Unix socket (or Windows named pipe guarded by a per-run token) to `hb` running as Helium's native messaging host, which relays JSON messages to the MV3 extension.
- **Page automation (`hb browse`, `hb repl`):** Runs the vendored Apache-2.0 browse client (`vendor/browse-core`, built as `dist/hb-browse`) against the multiplexed CDP proxy hosted inside the native host, which relays CDP over a private loopback WebSocket to the extension's `chrome.debugger` relay (`extension/cdp-relay.js`). Tabs are only attached while a browse session is active and detach automatically when idle. Each Helium profile gets its own isolated instance directory under `hb`'s state folder. (For legacy remote debugging on `127.0.0.1:9222`, run `hb setup --remote` and set `HB_CDP_MODE=remote`.)

<details>
<summary>Project layout</summary>

| Path | Role |
|---|---|
| `src/main.ts` | Entry point and CLI dispatch |
| `src/host.ts` | Native messaging host ⇄ socket relay; starts the DevTools proxy |
| `src/cdp-proxy.ts` | Multiplexed local CDP proxy over the extension's `chrome.debugger` relay (or opt-in lazy remote debugging) |
| `src/browse.ts` | `hb browse` / `hb repl` launcher (`dist/hb-browse`) and `hb cdp-url` |
| `src/launch.ts` | `hb launch` (`--silent-debugger-extension-api`) and Linux flags helper |
| `src/hooks.ts` | `hb on`, `hb hooks`, `declarativeNetRequest` rewrite/block rules, login autostart |
| `src/scripts.ts` | Userscript parser, Bun bundler, and sync (`chrome.scripting` files, no extra permission) |
| `src/data.ts` | History, markdown browsing report, bookmarks, downloads |
| `src/skills.ts` | Embedded agent skill (`skills/helium`) and `hb skills` / `hb guide` |
| `src/setup.ts` | `hb setup`, `hb doctor`, `hb uninstall` |
| `src/update.ts` | `hb update [--check] [--force]` |
| `src/platform.ts` | OS-specific state/config/log/profile paths and IPC transport |
| `extension/` | MV3 extension source (`manifest.json`, `background.js`, `cdp-relay.js`) |
| `release/` | Signed `helium-bridge.crx` and SHA-256 metadata (`extension.json`) |
| `vendor/browse-core/` | Vendored Apache-2.0 browse client (telemetry, feedback, and upstream branding removed) |
| `scripts/` | `patch-vendor.sh`, `patch-help.py`, and maintainer `pack-extension.sh` |

</details>

## Security

- **Local user only:** `hb.sock`, the per-run request token (`hb.token`), and `cdp.json` live in a `0700` per-instance directory with `0600` file permissions. On Windows, every request over the named pipe must present the token.
- **Browser origin isolation on the CDP proxy:** The proxy binds strictly to `127.0.0.1`, validates a loopback `Host` header (blocking DNS rebinding), and validates constant-time 144-bit tokens in the URL path. Client sockets reject any request with an `Origin` header; the internal extension bridge socket accepts only `Origin: chrome-extension://<EXT_ID>`.
- **No exposed DevTools port (`127.0.0.1:9222`):** Because CDP flows through the authenticated extension bridge instead of Helium's remote debugging port, port `9222` stays closed to other local processes and Helium never needs to ask for remote debugging approval on startup.
- **Untrusted page data in hooks:** `HB_URL` and `HB_TITLE` come from web pages — quote them and never `eval` them. `hb` spawns hook executables directly without a shell and refuses to load a `hooks.json` or config directory writable by other users.
- **No telemetry:** Telemetry, feedback reporting, and repository star prompts are stripped from the vendored browse client (verified in CI by `scripts/patch-vendor.sh`).
- **Treat `hb cdp-url` as a secret:** Anyone with that URL can control Helium until Helium restarts.

## Development and tests

```sh
bun install
bun run typecheck       # TypeScript checks
bun test                # unit & integration tests in an isolated temp sandbox (runs in CI)
bun run build           # compiles dist/hb and dist/hb-browse
bun run test:browse     # 153 live checks of `hb browse` against a throwaway Helium (local only)
```

<details>
<summary>Maintaining: signing key, updating the browse client, and Helium internals</summary>

### Extension signing key
The extension ID is derived from the public `key` in `extension/manifest.json`. Releases in `release/helium-bridge.crx` are signed with the matching private key (`extension-key.pem`), which is gitignored and never committed. **Keep an offline backup of `extension-key.pem`:** if it is lost, no future `.crx` update can be signed for the same extension ID. After editing `extension/`, bump the version in `extension/manifest.json` and run:

```sh
scripts/pack-extension.sh
```

### Updating `vendor/browse-core`
Replace `vendor/browse-core` with the upstream `plugins/cli/ts` directory (excluding its `tests`, `node_modules`, and `dist`), run `scripts/patch-vendor.sh`, run `bun run build` and both test suites, and update the upstream commit hash in `NOTICE` and `vendor/browse-core/UPSTREAM`.

### Helium notes (tested on Helium 0.23.3.1 / Chromium 159)
- `hb browse` uses `chrome.debugger` via `extension/cdp-relay.js`, avoiding Chromium's per-launch remote debugging prompt and *"controlled by automated test software"* banner while leaving port `9222` closed. Optional legacy remote debugging (`devtools.remote_debugging.user-enabled`, `helium://inspect/#remote-debugging`) remains available via `hb setup --remote` and `HB_CDP_MODE=remote` (connecting lazily on first use).
- `chrome.debugger` cannot attach to internal `helium://` / `chrome://` pages; all regular web pages work. `DOM.setFileInputFiles`, `Browser.setDownloadBehavior`, `Animation.setPlaybackRate`, and clipboard read/write are bridged cleanly in `src/cdp-proxy.ts` and `extension/cdp-relay.js`.
- MV3 is required for `tabGroups` and `scripting`; userscripts use `chrome.scripting` with files under `userscripts/`, so the extension doesn't request `userScripts` and never shows the *Allow user scripts* toggle. URL rewrite/block rules use `declarativeNetRequest` (block rules explicitly list every resource type so `main_frame` is included).
- Non-store `.crx` files are only accepted through Chromium's external-extensions mechanism (a directly dropped `.crx` fails with `CRX_REQUIRED_PROOF_MISSING`).
- Extension APIs cannot access Helium's internal settings UI or themes beyond tab/window colors.

</details>

## License

Licensed under the Apache License, Version 2.0 (see [LICENSE](LICENSE)).

The browse client in `vendor/browse-core` and the skill references in `skills/helium/references` are derived from an Apache-2.0 upstream project; [NOTICE](NOTICE) names it, records the upstream commit, and lists what `helium-bridge` changed. `helium-bridge` is an independent project and is not affiliated with Helium.
