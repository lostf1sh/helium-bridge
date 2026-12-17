# helium-bridge (`hb`)

Agentic command line control for [Helium](https://helium.computer): drive pages, tabs, windows and groups,
react to browser events, rewrite or block URLs, run userscripts, read history, and give coding agents a skill
that knows all of it.

## Install

    git clone https://github.com/lostf1sh/helium-bridge.git && cd helium-bridge
    ./install.sh                                              # macOS, Linux
    powershell -ExecutionPolicy Bypass -File install.ps1      # Windows

| | macOS | Linux | Windows |
|---|---|---|---|
| tabs, windows, groups, events, hooks, userscripts, history, `hb eval`, `hb shot`, `hb cdp-url` | ✓ tested | built, not yet run on a real machine | built, not yet run on a real machine |
| `hb browse`, `hb repl` | ✓ tested | built by install.sh, not yet run | no (the client needs POSIX) |
| hooks at login | LaunchAgent | systemd user service | logon task |

The installer builds `hb` (asks before installing Bun), registers it with Helium, turns on Helium's DevTools
endpoint (quit Helium first), links `~/.local/bin/hb`, and installs the `helium` skill for every coding agent
it finds (Claude Code, Codex/`~/.agents`, Cursor, OpenCode).

The extension needs no store and, on macOS, no Developer mode: `hb setup` hands Helium the signed package in
`release/` through Chromium's external-extensions door, Helium adds it at its next start and shows
**Action Required** at the top right, where you enable it once. On Linux load it once from its folder
(helium://extensions → Developer mode → Load unpacked → `extension/`); `hb setup --dev` does the same anywhere.
Then `hb doctor`. `hb uninstall` takes it all back.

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
| `src/platform.ts` | paths and IPC per system (unix socket or Windows named pipe) |
| `scripts/patch-vendor.sh` | hb's changes to the browse client: no telemetry or feedback reports, renamed |
| `scripts/pack-extension.sh` | maintainer: sign `extension/` into `release/helium-bridge.crx` (needs the private key) |

## Tests

    bun test                 # unit and integration: patterns, hook rules, userscript headers, paths,
                             # the native host and the DevTools proxy (no Helium needed; runs in CI on
                             # macOS, Linux and Windows)
    bun run test:browse      # 153 checks of `hb browse` against a real, throwaway Helium (local only)

## Maintaining

- The extension's ID comes from `key` in its manifest; packages are signed with the matching private key,
  `extension-key.pem`, which is never committed. **Lose it and no update can be signed for the same ID**: keep a
  copy off this machine. After changing `extension/`, bump its version and run `scripts/pack-extension.sh`.
- Updating the browse client: replace `vendor/browse-core` with the upstream `plugins/cli/ts` folder (tests,
  node_modules and dist left out), run `scripts/patch-vendor.sh`, then `bun run build` and both test suites.
  Update the commit in `NOTICE`.

## Security

- **Who can drive the browser:** only programs running as you. The socket (`hb.sock`), the request token
  (`hb.token`) and the DevTools address (`cdp.json`) live in hb's private folder (0700, files 0600); on Windows
  the pipe is guarded by the token. The DevTools proxy listens on 127.0.0.1, refuses anything a browser sends
  (an `Origin` header) or a foreign `Host`, and needs a 144-bit token in the path.
- **Helium's own endpoint** (127.0.0.1:9222) is open to every local program, which is why Helium asks you to
  allow each connection. hb connects once when Helium opens: expect exactly one question per launch, and
  refuse any other.
- **Hooks get page-controlled text.** `HB_URL` and `HB_TITLE` come from web pages: quote them, never `eval`
  them. hb runs hook programs directly, never through a shell, and won't load a `hooks.json` others can write.
- **No reports leave the machine:** the vendored browse client's telemetry and feedback are removed.
- `hb cdp-url` prints a secret: whoever has it controls the browser until Helium restarts.

## Notes (Helium 0.23.3.1 / Chromium 159)

- Helium allows remote debugging on the default profile; the `devtools.remote_debugging.user-enabled` pref
  (helium://inspect/#remote-debugging) makes it listen on 127.0.0.1:9222 on every launch, Dock included, and it
  asks the user to allow each new connection. Headless Helium can't ask, so it refuses.
- MV2 still loads and blocking webRequest works, but MV2 lacks tabGroups/scripting → MV3; rewrite/block use DNR
  (rules without `resourceTypes` skip main_frame, so block rules list every type).
- A package that isn't from the store installs only as an external extension (a downloaded .crx is refused:
  `CRX_REQUIRED_PROOF_MISSING`). Installed that way the extension can't read files hb writes, so userscripts go
  through `chrome.userScripts` and need "Allow user scripts" turned on once for Helium Bridge.
- Not reachable from an extension: Helium's settings, themes beyond colors, its own UI.

## License

Apache-2.0 (see `LICENSE`). The browse client in `vendor/browse-core` is derived from another Apache-2.0
project; `NOTICE` names it and lists what was changed. helium-bridge is not affiliated with Helium.
