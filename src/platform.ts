// Where things live on each system. macOS and Linux talk over a unix socket in a private folder; Windows
// has no such folder permissions for sockets, so it uses a named pipe (every request also carries a token).

import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { existsSync, readlinkSync, readFileSync, realpathSync, writeFileSync, copyFileSync, renameSync } from "node:fs";
import { spawnSync } from "node:child_process";

export const MAC = process.platform === "darwin";
export const LINUX = process.platform === "linux";
export const WIN = process.platform === "win32";

const home = homedir();
const env = (name: string) => (process.env[name] ? process.env[name] : undefined);
const localAppData = () => env("LOCALAPPDATA") ?? join(home, "AppData", "Local");
const xdg = (name: string, fallback: string) => env(name) ?? join(home, fallback);

// hb's own state: sockets, tokens, script registry, the browse client's sessions and notes
export const STATE_DIR = env("HB_STATE_DIR") ?? (
  MAC ? join(home, "Library/Application Support/helium-bridge")
  : WIN ? join(localAppData(), "helium-bridge")
  : join(xdg("XDG_DATA_HOME", ".local/share"), "helium-bridge"));

// Helium's user data folder (Local State, DevToolsActivePort, NativeMessagingHosts)
export const HELIUM_DATA = env("HB_HELIUM_DATA") ?? (
  MAC ? join(home, "Library/Application Support/net.imput.helium")
  : WIN ? join(localAppData(), "imput", "Helium", "User Data")
  : join(env("CHROME_CONFIG_HOME") ?? xdg("XDG_CONFIG_HOME", ".config"), "net.imput.helium"));

export const CONFIG_DIR = env("HB_CONFIG_DIR") ?? (
  WIN ? join(env("APPDATA") ?? join(home, "AppData", "Roaming"), "hb")
  : join(MAC ? join(home, ".config") : xdg("XDG_CONFIG_HOME", ".config"), "hb"));

export const HOOKS_LOG =
  MAC ? join(home, "Library/Logs/hb-hooks.log")
  : WIN ? join(STATE_DIR, "hooks.log")
  : join(xdg("XDG_STATE_HOME", ".local/state"), "hb", "hooks.log");

// One folder per running Helium (per user data folder): its socket, token and DevTools address. Two Heliums
// (another profile folder, a test instance) never touch each other's.
const canonical = (dir: string) => {
  const d = dir.replace(/[\\/]+$/, "");
  try { return realpathSync(d); } catch { return d; }
};
const instanceKey = (dataDir: string) =>
  createHash("sha256").update(`${userInfo().username}\0${canonical(dataDir)}`).digest("hex").slice(0, 16);
export const instanceDir = (dataDir = HELIUM_DATA) => join(STATE_DIR, "instances", instanceKey(dataDir));
export const sockPath = (dataDir = HELIUM_DATA) =>
  env("HB_SOCKET") ?? (WIN ? `\\\\.\\pipe\\helium-bridge-${instanceKey(dataDir)}` : join(instanceDir(dataDir), "hb.sock"));
export const tokenFile = (dataDir = HELIUM_DATA) => join(instanceDir(dataDir), "hb.token");
export const cdpFile = (dataDir = HELIUM_DATA) => join(instanceDir(dataDir), "cdp.json");
export const SOCK = sockPath();
export const TOKEN_FILE = tokenFile();

// The user data folder of the Helium that started this process (the native host): it's on Helium's command
// line when it isn't the default. Windows starts the host through cmd.exe, so look a few parents up.
export function parentHeliumData(): string {
  if (env("HB_HELIUM_DATA")) return HELIUM_DATA;
  try {
    let pid = process.ppid;
    for (let hop = 0; hop < 3 && pid > 1; hop++) {
      let args = "", parent = 0;
      if (LINUX) {
        args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join("\n");
        parent = Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);
        const m = /^--user-data-dir=(.+)$/m.exec(args);
        if (m) return m[1];
      } else if (MAC) {
        const out = spawnSync("/bin/ps", ["-o", "ppid=,args=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "";
        parent = Number(/^\s*(\d+)/.exec(out)?.[1] ?? 0);
        // ps joins arguments with spaces: the folder runs up to the next " --flag" or the end
        const m = /--user-data-dir=(.+?)(?= --|\n|$)/.exec(out);
        if (m) return m[1].trim();
      } else {
        const out = spawnSync("powershell", ["-NoProfile", "-Command",
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; "$($p.ParentProcessId)\`n$($p.CommandLine)"`], { encoding: "utf8" }).stdout ?? "";
        parent = Number(out.split("\n")[0]) || 0;
        const m = /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(out);
        if (m) return m[1] ?? m[2];
      }
      pid = parent;
    }
  } catch {}
  return HELIUM_DATA;
}

export const EXE = WIN ? ".exe" : "";

// The pid of the Helium that owns this data folder, from Chromium's SingletonLock symlink.
export function heliumPid(dataDir = HELIUM_DATA): number | null {
  if (WIN) return null;
  try {
    const pid = Number(readlinkSync(join(dataDir, "SingletonLock")).split("-").pop());
    return pid > 0 ? pid : null;
  } catch { return null; }
}

// Is the Helium that owns this data folder running? Chromium keeps a lock there while it is.
export function heliumRunning(dataDir = HELIUM_DATA): boolean {
  if (WIN) return existsSync(join(dataDir, "lockfile"));
  try {
    const pid = heliumPid(dataDir);
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

// Helium's legacy remote debugging switch (helium://inspect/#remote-debugging) causes a per-launch
// "allow remote debugging?" prompt. hb's extension bridge doesn't need it, so hb turns it off.
export function remoteDebuggingPref(dataDir = HELIUM_DATA): boolean | undefined {
  const f = join(dataDir, "Local State");
  if (!existsSync(f)) return undefined;
  try {
    const j = JSON.parse(readFileSync(f, "utf8"));
    return j?.devtools?.remote_debugging?.["user-enabled"];
  } catch { return undefined; }
}

export function heliumHasFlag(flag: string, dataDir = HELIUM_DATA): boolean {
  if (WIN) return false;
  const pid = heliumPid(dataDir);
  if (!pid) return false;
  try {
    const r = spawnSync(MAC ? "/bin/ps" : "ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
    if (r.status !== 0) return false;
    return (r.stdout ?? "").split(/\s+/).includes(flag);
  } catch { return false; }
}

export function setRemoteDebugging(dataDir: string, enabled: boolean): string {
  const f = join(dataDir, "Local State");
  const j = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {};
  const cur = j?.devtools?.remote_debugging?.["user-enabled"];
  if (enabled && cur === true) return "already on";
  if (!enabled && cur !== true) return "off";
  if (existsSync(f)) copyFileSync(f, `${f}.hb-backup-${Date.now()}`);
  j.devtools ??= {};
  j.devtools.remote_debugging ??= {};
  j.devtools.remote_debugging["user-enabled"] = enabled;
  // whole file or nothing: Helium reads this at launch
  const tmp = `${f}.hb-tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(j), { mode: 0o600, flag: "wx" });
  renameSync(tmp, f);
  return enabled ? "turned on" : "turned off";
}

// How Helium's own pages are addressed in messages to the user
export const EXTENSIONS_PAGE = "helium://extensions";
