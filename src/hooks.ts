// hb on / hb hooks: run programs on browser events and schedules; rewrite and block rules
// (applied by the extension with declarativeNetRequest, so they act before the page loads).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, watch, unlinkSync, appendFileSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  CONFIG_DIR, SELF, HbError, request, subscribe, takeFlag, takeOpt, takeOpts, urlMatches, stripUrl,
  matchPatternParts, type BrowserEvent,
} from "./common";
import { HOOKS_LOG, MAC, LINUX, WIN } from "./platform";
import { dirname } from "node:path";

const HOOKS_FILE = join(CONFIG_DIR, "hooks.json");
const LOG = HOOKS_LOG;
const AGENT = "dev.hb.hooks";
const PLIST = join(homedir(), `Library/LaunchAgents/${AGENT}.plist`);
const UNIT = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd/user/hb-hooks.service");
const TASK = "hb hooks";

const expand = (p: string) => (/^~[\/\\]/.test(p) ? join(homedir(), p.slice(2)) : p);

function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(s.trim());
  if (!m) throw new HbError(`bad duration: ${s}`);
  return Number(m[1]) * ({ ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] ?? "s"] as number);
}

// ---- a runner: one run at a time, at most 100 waiting ----

type Job = { argv: string[]; stdin: string; env: Record<string, string>; timeout: number; label: string };

function makeRunner(log: (s: string) => void) {
  const queue: Job[] = [];
  let busy = false;
  const next = () => {
    if (busy) return;
    const job = queue.shift();
    if (!job) return;
    busy = true;
    const [cmd, ...args] = job.argv;
    const child = spawn(expand(cmd), args, { env: { ...process.env, ...job.env }, stdio: ["pipe", "inherit", "inherit"] });
    child.stdin.end(job.stdin);
    const kill = setTimeout(() => {
      log(`${job.label}: timed out after ${job.timeout}s`);
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000);
    }, job.timeout * 1000);
    const done = (code: number | null, err?: Error) => {
      clearTimeout(kill);
      if (err) log(`${job.label}: ${err.message}`);
      else if (code) log(`${job.label}: exited ${code}`);
      busy = false;
      next();
    };
    child.on("error", (e) => done(null, e));
    child.on("exit", (code) => done(code));
  };
  return (job: Job) => {
    if (queue.length >= 100) { queue.shift(); log("warning: more than 100 runs waiting, dropped the oldest"); }
    queue.push(job);
    next();
  };
}

function eventEnv(e: BrowserEvent, fullUrls: boolean): Record<string, string> {
  const d = e.data ?? {};
  const env: Record<string, string> = { HB_EVENT: e.event };
  if (d.tabId != null) env.HB_TAB_ID = String(d.tabId);
  if (d.windowId != null) env.HB_WINDOW_ID = String(d.windowId);
  const url = fullUrls ? d.url : stripUrl(d.url);
  if (url) env.HB_URL = url;
  if (d.title) env.HB_TITLE = d.title;
  return env;
}

function eventLine(e: BrowserEvent, fullUrls: boolean) {
  const data = { ...e.data };
  if (!fullUrls && data.url) data.url = stripUrl(data.url);
  return JSON.stringify({ event: e.event, time: e.time, data }) + "\n";
}

// ---- hb on ----

export function on(args: string[]) {
  const dash = args.indexOf("--");
  if (dash < 0) throw new HbError("usage: hb on EVENT[,EVENT...] [--match PATTERN]... [--timeout S] [--full-urls] -- PROGRAM [ARGS...]");
  const argv = args.slice(dash + 1);
  const opts = args.slice(0, dash);
  const match = takeOpts(opts, "--match");
  const timeout = Number(takeOpt(opts, "--timeout") ?? 60);
  const fullUrls = takeFlag(opts, "--full-urls");
  const events = (opts[0] ?? "").split(",").filter(Boolean);
  if (!events.length || !argv.length) throw new HbError("hb on needs events and a program");
  const log = (s: string) => console.error("hb on:", s);
  const run = makeRunner(log);
  subscribe((e) => {
    if (!events.includes(e.event) && !events.includes("*")) return;
    if (match.length && !urlMatches(e.data?.url, match)) return;
    run({ argv, stdin: eventLine(e, fullUrls), env: eventEnv(e, fullUrls), timeout, label: argv[0] });
  }, { reconnect: true, onState: (s) => s === "disconnected" && log("Helium went away, waiting for it") });
}

// ---- hooks.json ----

type Hook = {
  name: string;
  on?: string | string[]; match?: string[]; at?: string; days?: string[]; every?: string;
  run?: string[]; timeout?: number; fullUrls?: boolean;
  rewrite?: { match: string; to: string }[];
  block?: string[];
};

const EXAMPLE = {
  hooks: [
    { name: "log-tabs", on: ["tab.opened", "tab.closed"], run: ["/bin/sh", "-c", "echo \"$HB_EVENT $HB_URL\" >> ~/hb-tabs.log"] },
    { name: "old-reddit", rewrite: [{ match: "https://www.reddit.com/*", to: "https://old.reddit.com{path}{query}" }] },
  ],
};

// hooks.json names programs hb runs as you, so it must be yours alone to write.
function checkOwnership(path: string) {
  if (WIN) return; // no mode bits there; %APPDATA% is the user's own
  const st = statSync(path);
  if (process.getuid && st.uid !== process.getuid()) throw new HbError(`${path} belongs to another user, not loading it`);
  if (st.mode & 0o022) throw new HbError(`${path} can be written by others (chmod go-w "${path}"), not loading it`);
}

function loadHooks(): Hook[] {
  if (!existsSync(HOOKS_FILE)) return [];
  checkOwnership(CONFIG_DIR);
  checkOwnership(HOOKS_FILE);
  const j = JSON.parse(readFileSync(HOOKS_FILE, "utf8"));
  if (!Array.isArray(j.hooks)) throw new HbError(`${HOOKS_FILE}: "hooks" must be a list`);
  for (const h of j.hooks) {
    if (!h.name) throw new HbError(`${HOOKS_FILE}: every hook needs a name`);
    const triggers = [h.on, h.at, h.every, h.rewrite, h.block].filter((x) => x !== undefined).length;
    if (triggers !== 1) throw new HbError(`${h.name}: give exactly one of on, at, every, rewrite, block`);
    if ((h.on || h.at || h.every) && !Array.isArray(h.run)) throw new HbError(`${h.name}: needs run: [program, args...]`);
    if (h.at && !/^\d{2}:\d{2}$/.test(h.at)) throw new HbError(`${h.name}: at is HH:MM`);
    if (h.every) parseDuration(h.every);
  }
  return j.hooks;
}

// A match pattern and a template ({url} {scheme} {host} {path} {query} {hash}) to a declarativeNetRequest redirect.
export function rewriteRule(match: string, to: string) {
  const { scheme, host, path } = matchPatternParts(match);
  // groups: 1 scheme, 2 host, 3 path, 4 query, 5 hash
  const pathNoQuery = path.replace(/\.\*/g, "[^?#]*");
  const regexFilter = `^(${scheme})://(${host})(${pathNoQuery})(\\?[^#]*)?(#.*)?$`;
  const regexSubstitution = to
    .replace(/\{url\}/g, "\\0").replace(/\{scheme\}/g, "\\1").replace(/\{host\}/g, "\\2")
    .replace(/\{path\}/g, "\\3").replace(/\{query\}/g, "\\4").replace(/\{hash\}/g, "\\5");
  return {
    priority: 1,
    action: { type: "redirect", redirect: { regexSubstitution } },
    condition: { regexFilter, resourceTypes: ["main_frame"] },
  };
}

export function blockRule(match: string) {
  const { scheme, host, path } = matchPatternParts(match);
  return {
    priority: 2,
    action: { type: "block" },
    // without resourceTypes, declarativeNetRequest leaves main_frame out
    condition: {
      regexFilter: `^${scheme}://${host}(:\\d+)?${path}$`,
      resourceTypes: ["main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest",
        "ping", "csp_report", "media", "websocket", "webtransport", "webbundle", "other"],
    },
  };
}

function rulesOf(hooks: Hook[]) {
  const rules: any[] = [];
  for (const h of hooks) {
    for (const r of h.rewrite ?? []) rules.push(rewriteRule(r.match, r.to));
    for (const b of h.block ?? []) rules.push(blockRule(b));
  }
  return rules;
}

function runHooks() {
  const log = (s: string) => {
    const line = `${new Date().toISOString()} ${s}\n`;
    process.stderr.write(line);
    try {
      mkdirSync(dirname(LOG), { recursive: true });
      if (existsSync(LOG) && statSync(LOG).size > 5e6) renameSync(LOG, LOG + ".1");
      appendFileSync(LOG, line, { mode: 0o600 });
    } catch {}
  };
  const run = makeRunner(log);
  let hooks: Hook[] = [];
  let timers: ReturnType<typeof setInterval>[] = [];
  let connected = false;

  const syncRules = async () => {
    try {
      const r = await request("rules.set", { rules: rulesOf(hooks) });
      if (r.count) log(`rules: ${r.count} rewrite/block rule(s) applied`);
    } catch (e: any) { log(`rules: ${e.message}`); }
  };

  const schedule = () => {
    for (const t of timers) clearInterval(t);
    timers = [];
    for (const h of hooks) {
      if (h.every) {
        const ms = parseDuration(h.every);
        timers.push(setInterval(() => fire(h, { schedule: h.every }), ms));
      }
      if (h.at) {
        let lastDay = "";
        timers.push(setInterval(() => {
          const now = new Date();
          const hhmm = now.toTimeString().slice(0, 5);
          const day = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][now.getDay()];
          const today = now.toDateString();
          if (hhmm === h.at && lastDay !== today && (!h.days || h.days.includes(day))) {
            lastDay = today;
            fire(h, { schedule: h.at });
          }
        }, 15000));
      }
    }
  };

  const fire = (h: Hook, data: any) => {
    const e: BrowserEvent = { event: "schedule.fired", data: { ...data, hook: h.name }, time: Date.now() };
    run({ argv: h.run!, stdin: eventLine(e, true), env: { HB_EVENT: e.event, HB_HOOK: h.name }, timeout: h.timeout ?? 60, label: h.name });
  };

  const reload = () => {
    try {
      hooks = loadHooks();
      log(`loaded ${hooks.length} hook(s) from ${HOOKS_FILE}`);
      schedule();
      if (connected) syncRules();
    } catch (e: any) {
      log(`hooks.json not loaded, keeping the previous hooks: ${e.message}`);
    }
  };
  reload();
  mkdirSync(CONFIG_DIR, { recursive: true });
  let debounce: ReturnType<typeof setTimeout> | undefined;
  watch(CONFIG_DIR, (_, f) => {
    if (f !== "hooks.json") return;
    clearTimeout(debounce);
    debounce = setTimeout(reload, 300);
  });

  subscribe((e) => {
    for (const h of hooks) {
      if (!h.on) continue;
      const evs = Array.isArray(h.on) ? h.on : [h.on];
      if (!evs.includes(e.event) && !evs.includes("*")) continue;
      if (h.match?.length && !urlMatches(e.data?.url, h.match)) continue;
      const full = h.fullUrls ?? false;
      run({ argv: h.run!, stdin: eventLine(e, full), env: { ...eventEnv(e, full), HB_HOOK: h.name }, timeout: h.timeout ?? 60, label: h.name });
    }
  }, {
    reconnect: true,
    onState: (s) => {
      connected = s === "connected";
      log(connected ? "connected to Helium" : "Helium went away, waiting for it");
      if (connected) syncRules();
    },
  });
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const sh = (cmd: string, args: string[], quiet = false) =>
  spawnSync(cmd, args, { stdio: quiet ? "ignore" : "inherit" }).status;

// Runs `hb hooks run` at login: a LaunchAgent on macOS, a systemd user service on Linux, a logon task on Windows.
function install() {
  if (MAC) {
    mkdirSync(dirname(PLIST), { recursive: true });
    writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${AGENT}</string>
  <key>ProgramArguments</key><array><string>${xml(SELF)}</string><string>hooks</string><string>run</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>${xml(LOG)}</string>
  <key>StandardOutPath</key><string>${xml(LOG)}</string>
</dict></plist>
`);
    const uid = process.getuid!();
    sh("/bin/launchctl", ["bootout", `gui/${uid}/${AGENT}`], true);
    const c = sh("/bin/launchctl", ["bootstrap", `gui/${uid}`, PLIST]);
    return console.log(c === 0 ? `installed ${AGENT}: hb hooks run starts at login (log: ${LOG})` : `launchctl bootstrap failed (${c})`);
  }
  if (LINUX) {
    mkdirSync(dirname(UNIT), { recursive: true });
    // systemd reads %-specifiers and quotes in ExecStart: a path with either is refused rather than guessed at
    if (/[%"\\\n]/.test(SELF)) throw new HbError(`can't write a systemd unit for a path like ${SELF}`);
    writeFileSync(UNIT, `[Unit]
Description=hb hooks for Helium

[Service]
ExecStart="${SELF}" hooks run
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`);
    sh("systemctl", ["--user", "daemon-reload"]);
    const c = sh("systemctl", ["--user", "enable", "--now", "hb-hooks.service"]);
    return console.log(c === 0 ? `installed hb-hooks.service: hb hooks run starts at login (log: ${LOG})` : `systemctl failed (${c}); the unit is ${UNIT}`);
  }
  if (/["%]/.test(SELF)) throw new HbError(`can't make a logon task for a path like ${SELF}`);
  const c = sh("schtasks", ["/Create", "/F", "/SC", "ONLOGON", "/RL", "LIMITED", "/TN", TASK, "/TR", `"${SELF}" hooks run`]);
  if (c === 0) sh("schtasks", ["/Run", "/TN", TASK], true);
  console.log(c === 0 ? `installed the "${TASK}" logon task (log: ${LOG})` : `schtasks failed (${c})`);
}

function uninstall() {
  if (MAC) {
    sh("/bin/launchctl", ["bootout", `gui/${process.getuid!()}/${AGENT}`], true);
    try { unlinkSync(PLIST); } catch {}
    return console.log(`removed ${AGENT}`);
  }
  if (LINUX) {
    sh("systemctl", ["--user", "disable", "--now", "hb-hooks.service"], true);
    try { unlinkSync(UNIT); } catch {}
    sh("systemctl", ["--user", "daemon-reload"], true);
    return console.log("removed hb-hooks.service");
  }
  sh("schtasks", ["/End", "/TN", TASK], true);
  sh("schtasks", ["/Delete", "/F", "/TN", TASK], true);
  console.log(`removed the "${TASK}" logon task`);
}

const autostart = () =>
  MAC ? existsSync(PLIST) : LINUX ? existsSync(UNIT) : spawnSync("schtasks", ["/Query", "/TN", TASK], { stdio: "ignore" }).status === 0;

export function restartHooksIfInstalled(): boolean {
  if (!autostart()) return false;
  if (MAC) {
    const uid = process.getuid!();
    sh("/bin/launchctl", ["bootout", `gui/${uid}/${AGENT}`], true);
    const c = sh("/bin/launchctl", ["bootstrap", `gui/${uid}`, PLIST], true);
    return c === 0;
  }
  if (LINUX) {
    sh("systemctl", ["--user", "daemon-reload"], true);
    return sh("systemctl", ["--user", "restart", "hb-hooks.service"], true) === 0;
  }
  sh("schtasks", ["/End", "/TN", TASK], true);
  return sh("schtasks", ["/Run", "/TN", TASK], true) === 0;
}

export async function hooksCmd(args: string[]) {
  const sub = args.shift();
  switch (sub) {
    case "run": return runHooks();
    case "install": return install();
    case "uninstall": return uninstall();
    case "restart": {
      const ifInstalled = takeFlag(args, "--if-installed");
      if (!autostart()) {
        if (ifInstalled) return;
        throw new HbError("hooks service isn't installed (run hb hooks install)");
      }
      const ok = restartHooksIfInstalled();
      if (!ok) throw new HbError("couldn't restart the hooks service");
      return console.log("• hooks service: restarted");
    }
    case "init": {
      if (existsSync(HOOKS_FILE)) throw new HbError(`${HOOKS_FILE} exists`);
      mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(HOOKS_FILE, JSON.stringify(EXAMPLE, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      return console.log(HOOKS_FILE);
    }
    case "rules": return console.log(JSON.stringify(await request("rules.list"), null, 2));
    case "list": case undefined: {
      const hooks = loadHooks();
      for (const h of hooks) {
        const trig = h.on ? `on ${[h.on].flat().join(",")}` : h.at ? `at ${h.at}${h.days ? " " + h.days.join(",") : ""}` :
          h.every ? `every ${h.every}` : h.rewrite ? `rewrite ${h.rewrite.length}` : `block ${h.block!.length}`;
        console.log(`${h.name}\t${trig}${h.match ? "\t" + h.match.join(" ") : ""}${h.run ? "\t" + h.run.join(" ") : ""}`);
      }
      console.log(`\n${HOOKS_FILE}\nruns at login: ${autostart() ? "yes" : "no"} (hb hooks install)`);
      return;
    }
    default: throw new HbError("hb hooks run|install|uninstall|restart|list|init|rules");
  }
}
