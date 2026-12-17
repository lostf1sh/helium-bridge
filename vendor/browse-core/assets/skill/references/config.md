# Config and themes

When the user wants a setting changed for good, or set up from their dotfiles, edit `~/.config/hb/config.json`
(on Linux `~/.config/hb/config/config.json`; `hb config path` prints the folder) with `hb config` instead
of clicking through Settings. Helium reads the file at launch and whenever it changes, and never writes it; these
commands don't need Helium running.

```sh
hb config init
hb config list
hb config set tabLayout top
hb config set shortcuts.newTab cmd+shift+n
hb config unset tabLayout
hb config check
```

`init` creates the folder, `config.json` and the schemas; `list` shows every setting with its allowed values,
default and file value; shortcuts are one per command (`''` unbinds); `unset` leaves Helium's current value in place;
`check` reports what Helium would complain about.

To change how Helium looks (colours, fonts, text sizes, row heights, corners, which sidebar parts show, icons),
use `hb theme set`, one key at a time. It edits the active theme and a running Helium restyles at once, no
restart; with no active theme it creates `themes/custom.json` and makes it active.

```sh
hb theme set dark.accent '#FF9F5A'
hb theme set type.family "Avenir Next"
hb theme set metrics.rowHeight 40
hb theme set metrics.radius.row 14
hb theme set layout.hide '["navButtons"]'
hb theme set icons.plus plus.circle
hb theme get metrics.rowHeight
hb theme unset metrics.rowHeight
```

Themes live in `themes/NAME.json` in that folder: `dark` and `light` colour roles, plus `type` (font `family`,
`mono`, `scale`, `sizes`, `weights`), `metrics` (`rowHeight`, `rowGap`, `pinnedHeight`, `sidebarWidth`, `radius`),
`layout` (`hide` sidebar parts, `addressField` and `newTab` top or bottom) and `icons` (SF Symbol swaps). KEY is the
dotted path (`type.sizes.body`, `metrics.radius.row`); under `icons` the rest is one symbol name
(`icons.chevron.down`). Every key is optional; a block left out is Helium's own look. `set` checks the value first and
refuses a bad one with the allowed range; `get` prints Helium's default for a key the theme doesn't set; `unset` gives
the key back to Helium. `--theme NAME` works on another theme. `hb theme new NAME` writes every role and look key
with Helium's values; the ranges and defaults are in `theme.schema.json`. `hb theme use NAME` (or `none`) picks
one, and `hb theme check` checks it in Helium's words; a bad key is skipped on its own and the rest applies. Ask
before replacing the user's own theme or config values. Settings that grant control or send data somewhere (`cliControl`, custom search URLs,
page engines) can't go in the file; tell the user where they are in Settings instead.

To land on a new tab at launch while keeping the session, set `launchActions`:
`hb config set launchActions '["newTab"]'`.
