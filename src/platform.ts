// Where things live on each system. macOS and Linux talk over a unix socket in a private folder; Windows
// has no such folder permissions for sockets, so it uses a named pipe (every request also carries a token).

import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { existsSync, readlinkSync } from "node:fs";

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

const pipeName = () =>
  `\\\\.\\pipe\\helium-bridge-${createHash("sha256").update(`${userInfo().username}\0${STATE_DIR}`).digest("hex").slice(0, 16)}`;
export const SOCK = env("HB_SOCKET") ?? (WIN ? pipeName() : join(STATE_DIR, "hb.sock"));
export const TOKEN_FILE = join(STATE_DIR, "hb.token");

export const EXE = WIN ? ".exe" : "";

// Is the Helium that owns this data folder running? Chromium keeps a lock there while it is.
export function heliumRunning(dataDir = HELIUM_DATA): boolean {
  if (WIN) return existsSync(join(dataDir, "lockfile"));
  try {
    const pid = Number(readlinkSync(join(dataDir, "SingletonLock")).split("-").pop());
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

// How Helium's own pages are addressed in messages to the user
export const EXTENSIONS_PAGE = "helium://extensions";
