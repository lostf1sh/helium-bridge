// hb launch: start Helium with --silent-debugger-extension-api.
//
// Helium Bridge uses chrome.debugger (zero startup prompts, zero "automated test software" banner).
// While hb browse is actively attached to a tab, Chromium still displays a temporary
// `"Helium Bridge" started debugging this browser` bar unless Helium was launched with its
// official --silent-debugger-extension-api flag. hb never modifies Helium.app (that would break its
// macOS code signature and Keychain access); `hb launch` starts the untouched normal Helium.app with the
// flag, and on Linux `hb setup` adds the flag to helium-browser-flags.conf.

import { existsSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { HELIUM_DATA, SELF, HbError, takeFlag } from "./common";
import { MAC, LINUX, WIN, heliumRunning, heliumPid, remoteDebuggingPref, setRemoteDebugging } from "./platform";

export const SILENT_FLAG = "--silent-debugger-extension-api";

export function findHeliumApp(): string | null {
  if (MAC) {
    const candidates = [
      process.env.HELIUM_APP,
      "/Applications/Helium.app",
      join(homedir(), "Applications", "Helium.app"),
    ].filter(Boolean) as string[];
    for (const p of candidates) if (existsSync(p)) return p;
    return null;
  }
  if (WIN) {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    const candidates = [
      process.env.HELIUM_BIN,
      join(localAppData, "imput", "Helium", "Application", "helium.exe"),
      join(process.env.ProgramFiles ?? "C:\\Program Files", "imput", "Helium", "Application", "helium.exe"),
      Bun.which("helium"),
    ].filter(Boolean) as string[];
    for (const p of candidates) if (existsSync(p)) return p;
    return null;
  }
  const candidates = [
    process.env.HELIUM_BIN,
    Bun.which("helium"),
    Bun.which("helium-browser"),
  ].filter(Boolean) as string[];
  for (const p of candidates) if (existsSync(p)) return p;
  return null;
}

// Older hb versions made a separate ~/Applications/Helium (hb).app; remove it on request.
export function legacyMacLauncherPath(home = homedir()): string {
  return join(home, "Applications", "Helium (hb).app");
}

export function linuxFlagsPath(home = homedir()): string {
  const cfg = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return join(cfg, "helium-browser-flags.conf");
}

// macOS login autostart: launchd runs `hb launch --restart` at login, which opens the untouched
// normal Helium.app with --silent-debugger-extension-api. No separate app, no changes to Helium.app.
const LOGIN_AGENT = "dev.hb.launch";
const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function macLoginAgentPath(home = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${LOGIN_AGENT}.plist`);
}

export function macLoginAgentPlist(self = SELF, log = join(homedir(), "Library/Logs/hb-launch.log")): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LOGIN_AGENT}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(self)}</string>
    <string>launch</string>
    <string>--restart</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(log)}</string>
</dict>
</plist>
`;
}

export function installMacLoginAgent(plistPath = macLoginAgentPath(), self = SELF): { file: string; changed: boolean } {
  mkdirSync(dirname(plistPath), { recursive: true });
  const content = macLoginAgentPlist(self);
  const changed = !existsSync(plistPath) || readFileSync(plistPath, "utf8") !== content;
  if (changed) writeFileSync(plistPath, content);
  return { file: plistPath, changed };
}

export function uninstallMacLoginAgent(plistPath = macLoginAgentPath()): boolean {
  if (MAC) {
    const uid = process.getuid?.();
    if (uid !== undefined) spawnSync("launchctl", ["bootout", `gui/${uid}/${LOGIN_AGENT}`], { stdio: "ignore" });
  }
  if (!existsSync(plistPath)) return false;
  unlinkSync(plistPath);
  return true;
}

export function installLinuxFlag(flagsFile = linuxFlagsPath()): { file: string; changed: boolean } {
  mkdirSync(dirname(flagsFile), { recursive: true });
  const existing = existsSync(flagsFile) ? readFileSync(flagsFile, "utf8") : "";
  const lines = existing.split(/\r?\n/);
  if (lines.some((l) => l.trim() === SILENT_FLAG)) return { file: flagsFile, changed: false };
  const next = existing.length > 0 && !existing.endsWith("\n")
    ? `${existing}\n${SILENT_FLAG}\n`
    : `${existing}${SILENT_FLAG}\n`;
  writeFileSync(flagsFile, next);
  return { file: flagsFile, changed: true };
}

export function uninstallLinuxFlag(flagsFile = linuxFlagsPath()): boolean {
  if (!existsSync(flagsFile)) return false;
  const lines = readFileSync(flagsFile, "utf8").split(/\r?\n/);
  const kept = lines.filter((l) => l.trim() !== SILENT_FLAG);
  if (kept.length === lines.length) return false;
  writeFileSync(flagsFile, kept.join("\n"));
  return true;
}

async function quitHelium(): Promise<void> {
  // SIGTERM to the profile's own Helium process: unlike `osascript ... quit`, this never triggers
  // macOS's "Terminal wants to control Helium" Automation permission dialog.
  if (MAC) {
    const pid = heliumPid(HELIUM_DATA);
    let sent = false;
    if (pid) {
      try { process.kill(pid, "SIGTERM"); sent = true; } catch {}
    }
    if (!sent) spawnSync("pkill", ["-TERM", "-x", "Helium"], { stdio: "ignore" });
  } else if (WIN) {
    spawnSync("taskkill", ["/IM", "helium.exe"], { stdio: "ignore" });
  } else {
    spawnSync("pkill", ["-TERM", "-x", "helium"], { stdio: "ignore" });
    spawnSync("pkill", ["-TERM", "-x", "helium-browser"], { stdio: "ignore" });
  }
  for (let i = 0; i < 40; i++) {
    if (!heliumRunning()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new HbError("Helium didn't finish quitting within 8s: quit it manually and run `hb launch` again");
}

export async function launch(args: string[]) {
  const installApp = takeFlag(args, "--install-app");
  const uninstallApp = takeFlag(args, "--uninstall-app");
  const installLogin = takeFlag(args, "--install-login");
  const uninstallLogin = takeFlag(args, "--uninstall-login");
  const restart = takeFlag(args, "--restart");
  if (args[0] === "--") args.shift();

  if (installLogin) {
    if (!MAC) throw new HbError("--install-login is macOS-only");
    const { file, changed } = installMacLoginAgent();
    console.log(`• login autostart ${changed ? "installed" : "already installed"}: ${file}`);
    console.log(`• at login the normal Helium.app starts with ${SILENT_FLAG} (for now run \`hb launch\` or \`hb launch --restart\`)`);
    return;
  }

  if (uninstallLogin) {
    if (!MAC) throw new HbError("--uninstall-login is macOS-only");
    console.log(uninstallMacLoginAgent() ? "• removed login autostart" : "• login autostart wasn't installed");
    return;
  }

  if (installApp) {
    if (MAC) {
      console.log(`• Helium.app is left untouched; start Helium with \`hb launch\` (or use \`hb launch --restart\` if it is already running) to add ${SILENT_FLAG}`);
      return;
    }
    if (LINUX) {
      const { file, changed } = installLinuxFlag();
      console.log(`• ${changed ? "added" : "already has"} ${SILENT_FLAG} in ${file}`);
      console.log("• restart Helium for the flag to take effect");
      return;
    }
    console.log(`Add ${SILENT_FLAG} to the Target field of your Helium shortcut, then restart Helium.`);
    return;
  }

  if (uninstallApp) {
    if (MAC) {
      const legacy = legacyMacLauncherPath();
      if (existsSync(legacy)) {
        rmSync(legacy, { recursive: true, force: true });
        console.log(`• removed old separate launcher ${legacy}`);
      } else {
        console.log("• no separate launcher to remove; Helium.app is untouched");
      }
      return;
    }
    if (LINUX) {
      const removed = uninstallLinuxFlag();
      console.log(removed ? `• removed ${SILENT_FLAG} from ${linuxFlagsPath()}` : `• ${SILENT_FLAG} wasn't in ${linuxFlagsPath()}`);
      return;
    }
    console.log(`Remove ${SILENT_FLAG} from your Helium shortcut Target field.`);
    return;
  }

  const target = findHeliumApp();
  if (!target) {
    throw new HbError(
      MAC
        ? "Helium.app not found in /Applications or ~/Applications (set HELIUM_APP)"
        : "Helium executable not found (set HELIUM_BIN)",
    );
  }

  if (heliumRunning()) {
    if (!restart) {
      throw new HbError(
        `Helium is already running: quit it first (or run \`hb launch --restart\`) so ${SILENT_FLAG} takes effect`,
        2,
      );
    }
    await quitHelium();
  }

  // Make sure Helium doesn't still ask "allow remote debugging?" at startup: hb uses its extension bridge.
  if (remoteDebuggingPref(HELIUM_DATA) === true) {
    const state = setRemoteDebugging(HELIUM_DATA, false);
    if (state !== "off") console.log(`• Helium's legacy remote debugging switch: ${state}`);
  }

  const flags = [SILENT_FLAG, ...args];
  if (MAC) {
    const r = spawnSync("/usr/bin/open", ["-a", target, "--args", ...flags], { encoding: "utf8" });
    if (r.status !== 0) throw new HbError(`failed to launch Helium: ${(r.stderr || r.stdout || "").trim()}`);
  } else {
    const child = spawn(target, flags, { detached: true, stdio: "ignore" });
    child.unref();
  }
  console.log(`• launched Helium with ${SILENT_FLAG}`);
}
