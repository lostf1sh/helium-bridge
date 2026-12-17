// hb launch: optional silent launcher for Helium (--silent-debugger-extension-api).
//
// Helium Bridge uses chrome.debugger (zero startup prompts, zero "automated test software" banner).
// While hb browse is actively attached to a tab, Chromium still displays a temporary
// `"Helium Bridge" started debugging this browser` bar unless Helium was launched with its
// official --silent-debugger-extension-api flag. `hb launch` starts Helium with that flag,
// and `--install-app` creates a Dock/Spotlight launcher (macOS) or updates helium-browser-flags.conf (Linux).

import { existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { HbError, takeFlag } from "./common";
import { MAC, LINUX, WIN, heliumRunning } from "./platform";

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

export function macLauncherPath(home = homedir()): string {
  return join(home, "Applications", "Helium (hb).app");
}

export function linuxFlagsPath(home = homedir()): string {
  const cfg = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return join(cfg, "helium-browser-flags.conf");
}

function escapeShellSingle(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function installMacLauncher(heliumApp: string, dest = macLauncherPath()): string {
  const contents = join(dest, "Contents");
  const macos = join(contents, "MacOS");
  const resources = join(contents, "Resources");
  mkdirSync(macos, { recursive: true });
  mkdirSync(resources, { recursive: true });

  const iconSrc = join(heliumApp, "Contents", "Resources", "app.icns");
  const hasIcon = existsSync(iconSrc);
  if (hasIcon) copyFileSync(iconSrc, join(resources, "app.icns"));

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Helium (hb)</string>
  <key>CFBundleExecutable</key>
  <string>launch</string>
  <key>CFBundleIdentifier</key>
  <string>net.imput.helium.hb-launcher</string>
  <key>CFBundleName</key>
  <string>Helium (hb)</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>LSUIElement</key>
  <true/>${hasIcon ? "\n  <key>CFBundleIconFile</key>\n  <string>app</string>" : ""}
</dict>
</plist>
`;
  writeFileSync(join(contents, "Info.plist"), plist);

  const script = `#!/bin/sh\nexec /usr/bin/open -a ${escapeShellSingle(heliumApp)} --args ${SILENT_FLAG} "$@"\n`;
  const bin = join(macos, "launch");
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);

  const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
  if (existsSync(lsregister)) spawnSync(lsregister, ["-f", dest], { stdio: "ignore" });
  return dest;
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
  if (MAC) {
    spawnSync("osascript", ["-e", 'tell application "Helium" to quit'], { stdio: "ignore" });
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
  const restart = takeFlag(args, "--restart");
  if (args[0] === "--") args.shift();

  if (installApp) {
    if (MAC) {
      const app = findHeliumApp();
      if (!app) throw new HbError("Helium.app not found in /Applications or ~/Applications (set HELIUM_APP)");
      const dest = installMacLauncher(app);
      console.log(`• installed ${dest}`);
      console.log(`• open "Helium (hb)" from Spotlight, Raycast, or Dock to launch Helium with ${SILENT_FLAG}`);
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
      const dest = macLauncherPath();
      if (existsSync(dest)) {
        rmSync(dest, { recursive: true, force: true });
        console.log(`• removed ${dest}`);
      } else {
        console.log(`• ${dest} isn't installed`);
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
