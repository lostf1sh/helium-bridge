#!/usr/bin/env bun
// hb: control Helium from the terminal. One binary, two roles:
//  - started by Helium (argv has a chrome-extension:// origin): the native messaging host (host.ts)
//  - otherwise: the command line

import { writeFileSync } from "node:fs";
import { HbError, request, print, takeFlag, takeOpt, parseParams, subscribe, stripUrl } from "./common";
import { runHost } from "./host";
import { browse, cdpUrl } from "./browse";
import { scripts } from "./scripts";
import { on, hooksCmd } from "./hooks";
import { history, report, bookmarks, downloads } from "./data";
import { setup, doctor, uninstall } from "./setup";
import { launch } from "./launch";
import { update } from "./update";
import { skills, guide } from "./skills";

const HELP = `hb: control Helium from the terminal

Pages (browse client: snapshot refs, click, fill, read, screenshots, flows...)
  hb browse <command> ...       hb browse --help for all of it
  hb repl [-e code | file.js]   persistent JS session over pages (page, tabs, snapshot...)
  hb notes [get|set|append|list|rm] [site] [text|-]   per-site notes (= hb browse notes)
  hb guide [script|repl|commands|flows]   how to use all of it (the agent skill and its references)

Tabs and windows
  hb tabs [--json]              list tabs: id, window (* = active), title, url
  hb open <url>                 open a tab          hb nav <tab|active> <url>
  hb close <tab...>             close tabs          hb focus <tab>
  hb pin|unpin <tab>            pin a tab           hb pinned
  hb windows                    windows with their tabs
  hb groups                     tab groups
  hb group <tab...> [--title T] [--color C]         group tabs
  hb ungroup <tab...>
  hb closed                     recently closed     hb restore [sessionId]
  hb split <tab> <tab> [--vertical]                 two tabs side by side
  hb join <window...>           put windows' tabs back in the first one
  hb peek <url>                 a small window over this one; hb peek-to-tab <tab>
  hb eval <tab|active> <js>     run JS in a page    hb shot <tab|active> [file] [--full]

Automation
  hb events [--full-urls]       print events as JSON lines
  hb on EVENT[,EVENT] [--match PATTERN] [--timeout S] [--full-urls] -- PROGRAM [ARGS]
  hb hooks [list|run|install|uninstall|restart|init|rules]  ~/.config/hb/hooks.json
  hb scripts [list|new|install|uninstall|test|rebuild]   userscripts

Data
  hb history [query] [--days N] [--limit N] [--domains] [--json]
  hb report [--days N] [--json]  what you did in the browser, as markdown
  hb bookmarks [query] | add <url> [title] | rm <id> | tree
  hb downloads [--limit N] | open|reveal|pause|resume|cancel <id> | get <url> [file]

Plumbing
  hb setup [--dev] [--remote]   register with Helium (run once; --dev: unpacked; --remote: legacy port 9222)
  hb launch [--restart] [--install-login|--uninstall-login]  start normal Helium with --silent-debugger-extension-api
  hb update [--check] [--force] pull latest changes, rebuild, and refresh setup/skills/services
  hb uninstall                  take back what setup did
  hb doctor                     check the pieces
  hb reload                     reload the extension and its host (after rebuilding hb)
  hb skills [list|install|uninstall|get]   the agent skill, for every coding agent found
  hb call <method> [json | k=v ...]   hb methods
  hb cdp-url                    the shared DevTools address, for other CDP tools (treat it as a secret)

Events: tab.opened tab.closed tab.activated tab.navigated tab.loaded tab.title tab.pinned tab.unpinned
tab.audible tab.silent window.opened window.closed window.focused group.created group.updated
group.removed download.started download.finished download.failed bookmark.added
`;

async function cli(args: string[]) {
  const cmd = args.shift();
  switch (cmd) {
    case undefined: case "-h": case "--help": case "help":
      return void process.stdout.write(HELP);
    case "browse": return browse(args);
    case "notes": return browse(["notes", ...args]);
    case "repl": return browse(args, "repl");
    case "cdp-url": return console.log(cdpUrl());
    case "reload": return print(await request("bridge.reload"));
    case "setup": case "install": return setup(args);
    case "launch": return launch(args);
    case "update": return update(args);
    case "doctor": return doctor();
    case "uninstall": return uninstall(args);
    case "skills": return skills(args);
    case "guide": return guide(args);
    case "call": {
      if (!args[0]) throw new HbError("hb call <method> [params]");
      return print(await request(args[0], parseParams(args.slice(1)), 120000));
    }
    case "methods": return print((await request("methods")).join("\n"));

    case "tabs": {
      const json = takeFlag(args, "--json");
      const tabs = await request("tabs.list");
      if (json) return print(tabs);
      for (const t of tabs)
        console.log(`${t.id}\t${t.windowId}${t.active ? "*" : " "}${t.pinned ? "📌" : ""}\t${t.title}\t${t.url}`);
      return;
    }
    case "pinned": {
      for (const t of await request("tabs.pinned")) console.log(`${t.id}\t${t.title}\t${t.url}`);
      return;
    }
    case "windows": return print(await request("windows.list"));
    case "groups": return print(await request("groups.list"));
    case "group": {
      const title = takeOpt(args, "--title"), color = takeOpt(args, "--color");
      return print(await request("groups.create", { tabs: args, title, color }));
    }
    case "ungroup": return print(await request("groups.ungroup", { tabs: args }) ?? "ok");
    case "open": return print(await request("tabs.open", { url: args[0], active: !takeFlag(args, "--background") }));
    case "nav": return print(await request("tabs.navigate", { tab: args[0], url: args[1] }));
    case "close": return print(await request("tabs.close", { tabs: args }));
    case "focus": return print(await request("tabs.activate", { tab: args[0] }));
    case "pin": return print(await request("tabs.pin", { tab: args[0], pinned: true }));
    case "unpin": return print(await request("tabs.pin", { tab: args[0], pinned: false }));
    case "closed": {
      for (const c of await request("closed.list")) console.log(`${c.sessionId}\t${c.kind}\t${c.title}\t${c.url ?? ""}`);
      return;
    }
    case "restore": return print(await request("closed.restore", { sessionId: args[0] }));
    case "split": return print(await request("split", { tabs: args.filter((a) => !a.startsWith("--")), vertical: args.includes("--vertical") }));
    case "join": return print(await request("join", { windows: args.map(Number) }));
    case "peek": return print(await request("peek", { url: args[0] }));
    case "peek-to-tab": return print(await request("peek.toTab", { tab: args[0] }));
    case "eval": return print(await request("eval", { tab: args[0], expression: args.slice(1).join(" ") }));
    case "shot": {
      const full = takeFlag(args, "--full");
      const r = await request("screenshot", { tab: args[0], fullPage: full });
      const file = args[1] ?? "shot.png";
      writeFileSync(file, Buffer.from(r.data, "base64"));
      return console.log(file);
    }

    case "events": {
      const full = takeFlag(args, "--full-urls");
      subscribe((e) => {
        if (!full && e.data?.url) e.data.url = stripUrl(e.data.url);
        console.log(JSON.stringify(e));
      });
      return;
    }
    case "on": return on(args);
    case "hooks": return hooksCmd(args);
    case "scripts": return scripts(args);

    case "history": return history(args);
    case "report": return report(args);
    case "bookmarks": return bookmarks(args);
    case "downloads": return downloads(args);

    default:
      throw new HbError(`unknown command: ${cmd} (hb --help)`, 2);
  }
}

const isHost = process.argv.slice(2).some((a) => a.startsWith("chrome-extension://"));
if (isHost) runHost();
else {
  try {
    await cli(process.argv.slice(2));
  } catch (e: any) {
    console.error("hb:", e.message);
    process.exit(e instanceof HbError ? e.code : 1);
  }
}
