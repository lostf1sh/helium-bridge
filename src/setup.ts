// hb setup / hb doctor: wire hb into the Helium you use.

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, symlinkSync, lstatSync, unlinkSync, readlinkSync, renameSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { EXT_ID, EXT_DIR, HOST_NAME, HELIUM_DATA, STATE_DIR, ROOT, SELF, SOCK, IS_COMPILED, HbError, request, takeOpt, takeFlag } from "./common";
import { WIN, LINUX, heliumRunning, EXTENSIONS_PAGE } from "./platform";
import { BROWSE_BIN, devtoolsEndpoint, endpointAlive } from "./browse";

// Tells Helium where the native host is. macOS and Linux: a manifest in the profile's NativeMessagingHosts.
// Windows: Chromium reads the manifest's path from the registry.
export function writeHostManifest(dataDir = HELIUM_DATA) {
  if (!IS_COMPILED) throw new HbError("run setup from the built binary (bun run build, then ./dist/hb setup)");
  const dir = WIN ? join(STATE_DIR, "native-host") : join(dataDir, "NativeMessagingHosts");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${HOST_NAME}.json`);
  writeFileSync(file, JSON.stringify({
    name: HOST_NAME, description: "Helium Bridge (hb)", path: SELF, type: "stdio",
    allowed_origins: [`chrome-extension://${EXT_ID}/`],
  }, null, 2));
  if (WIN) {
    const r = spawnSync("reg", ["add", `${HOST_KEY}\\${HOST_NAME}`, "/ve", "/t", "REG_SZ", "/d", file, "/f"], { stdio: "ignore" });
    if (r.status !== 0) throw new HbError(`couldn't register the native host (reg add ${HOST_KEY}\\${HOST_NAME})`);
  }
  return file;
}
const HOST_KEY = "HKCU\\Software\\Chromium\\NativeMessagingHosts";

function hostRegistered(): boolean {
  let file = join(HELIUM_DATA, "NativeMessagingHosts", `${HOST_NAME}.json`);
  if (WIN) {
    const r = spawnSync("reg", ["query", `${HOST_KEY}\\${HOST_NAME}`, "/ve"], { encoding: "utf8" });
    const m = /REG_SZ\s+(.+)/.exec(r.stdout ?? "");
    if (r.status !== 0 || !m) return false;
    file = m[1].trim();
  }
  try { return JSON.parse(readFileSync(file, "utf8")).path === SELF; } catch { return false; }
}

function remoteDebuggingPref(dataDir: string): boolean | undefined {
  const f = join(dataDir, "Local State");
  if (!existsSync(f)) return undefined;
  const j = JSON.parse(readFileSync(f, "utf8"));
  return j?.devtools?.remote_debugging?.["user-enabled"];
}

function enableRemoteDebugging(dataDir: string) {
  const f = join(dataDir, "Local State");
  const j = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {};
  if (j?.devtools?.remote_debugging?.["user-enabled"] === true) return "already on";
  if (existsSync(f)) copyFileSync(f, `${f}.hb-backup-${Date.now()}`);
  j.devtools ??= {};
  j.devtools.remote_debugging ??= {};
  j.devtools.remote_debugging["user-enabled"] = true;
  // whole file or nothing: Helium reads this at launch
  const tmp = `${f}.hb-tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(j), { mode: 0o600, flag: "wx" });
  renameSync(tmp, f);
  return "turned on";
}

function linkIntoPath() {
  if (WIN) return `${dirname(SELF)} (add this folder to your PATH; install.ps1 does)`;
  const bin = join(homedir(), ".local/bin");
  mkdirSync(bin, { recursive: true });
  const link = join(bin, "hb");
  try {
    const st = lstatSync(link);
    if (st.isSymbolicLink() && readlinkSync(link) === SELF) return `${link} -> ${SELF}`;
    if (!st.isSymbolicLink()) throw new HbError(`${link} exists and isn't a link; leaving it`);
    unlinkSync(link);
  } catch (e: any) { if (e instanceof HbError) throw e; }
  symlinkSync(SELF, link);
  return `${link} -> ${SELF}`;
}

// ---- the extension ----
// Chromium only takes a package that isn't from the store through its "external extensions" door: a small
// file in the profile names the package, Helium installs it at its next start and asks the user to enable it
// (the "Action Required" button). No Developer mode. macOS: a JSON file; Windows: a registry key (not yet run
// on a real machine); Linux has no per-user door, so the extension is loaded from its folder there.

const RELEASE = join(ROOT, "release");
const EXTERNAL_KEY = `HKCU\\Software\\imput\\Helium\\Extensions\\${EXT_ID}`;

// How this Helium has the extension now: from a folder (development), as a package, or not at all.
function installedAs(dataDir: string): "folder" | "package" | "none" {
  let dirs: string[] = [];
  try { dirs = readdirSync(dataDir).filter((d) => d === "Default" || d.startsWith("Profile ")); } catch {}
  let found: "folder" | "package" | "none" = "none";
  for (const d of dirs) for (const f of ["Secure Preferences", "Preferences"]) {
    try {
      const e = JSON.parse(readFileSync(join(dataDir, d, f), "utf8"))?.extensions?.settings?.[EXT_ID];
      if (!e) continue;
      if (e.location === 4) return "folder";       // loaded unpacked
      found = "package";
    } catch {}
  }
  return found;
}

function installPackage(dataDir: string): string {
  const meta = JSON.parse(readFileSync(join(RELEASE, "extension.json"), "utf8"));
  const pkg = readFileSync(join(RELEASE, "helium-bridge.crx"));
  if (createHash("sha256").update(pkg).digest("hex") !== meta.sha256) throw new HbError("release/helium-bridge.crx doesn't match release/extension.json");
  const dir = join(STATE_DIR, "extension");
  mkdirSync(dir, { recursive: true });
  const crx = join(dir, `helium-bridge-${meta.version}.crx`);
  writeFileSync(crx, pkg);
  if (WIN) {
    for (const [name, value] of [["path", crx], ["version", meta.version]])
      if (spawnSync("reg", ["add", EXTERNAL_KEY, "/v", name, "/t", "REG_SZ", "/d", value, "/f"], { stdio: "ignore" }).status !== 0)
        throw new HbError(`couldn't write ${EXTERNAL_KEY}`);
  } else {
    const ext = join(dataDir, "External Extensions");
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, `${EXT_ID}.json`), JSON.stringify({ external_crx: crx, external_version: meta.version }, null, 2) + "\n");
  }
  return meta.version;
}

function removePackage(dataDir: string) {
  if (WIN) spawnSync("reg", ["delete", EXTERNAL_KEY, "/f"], { stdio: "ignore" });
  else try { unlinkSync(join(dataDir, "External Extensions", `${EXT_ID}.json`)); } catch {}
}

function extensionStep(dataDir: string, dev: boolean): string {
  const fromFolder = `in ${EXTENSIONS_PAGE} turn on Developer mode, Load unpacked, pick ${EXT_DIR} (once)`;
  const now = installedAs(dataDir);
  if (now === "folder") return `extension: loaded from its folder (development); after a rebuild run hb reload`;
  if (dev || LINUX || !existsSync(join(RELEASE, "helium-bridge.crx"))) return `extension: ${fromFolder}`;
  const version = installPackage(dataDir);
  if (now === "package") return `extension: ${version} (Helium updates it at its next start)`;
  return `extension: Helium adds it at its next start: click "Action Required" at the top right and enable Helium Bridge` +
    (WIN ? `\n  (if nothing shows up: ${fromFolder})` : "");
}

export async function setup(args: string[]) {
  const dev = takeFlag(args, "--dev");
  const dataDir = takeOpt(args, "--profile") ?? HELIUM_DATA;
  const steps: string[] = [];
  steps.push(`native host: ${writeHostManifest(dataDir)}`);
  if (!existsSync(dataDir)) steps.push(`note: ${dataDir} doesn't exist yet: open Helium once, then run hb setup again`);
  if (dataDir === HELIUM_DATA) steps.push(`command: ${linkIntoPath()}`);
  if (heliumRunning(dataDir)) {
    steps.push(remoteDebuggingPref(dataDir)
      ? "DevTools endpoint: on"
      : "DevTools endpoint: Helium is open, so turn it on in helium://inspect/#remote-debugging (or quit Helium and run hb setup again)");
  } else {
    steps.push(`DevTools endpoint: ${enableRemoteDebugging(dataDir)} (Local State, backup kept beside it)`);
  }
  steps.push(extensionStep(dataDir, dev));
  console.log(steps.map((s) => `• ${s}`).join("\n"));
}

// hb uninstall: takes back what setup did. Helium's remote debugging switch is left as it is (it's the user's
// setting now): helium://inspect/#remote-debugging turns it off.
export async function uninstall(args: string[]) {
  const dataDir = takeOpt(args, "--profile") ?? HELIUM_DATA;
  const done: string[] = [];
  removePackage(dataDir);
  done.push("extension package: Helium removes it at its next start (one loaded from a folder: remove it in " + EXTENSIONS_PAGE + ")");
  if (WIN) spawnSync("reg", ["delete", `${HOST_KEY}\\${HOST_NAME}`, "/f"], { stdio: "ignore" });
  else try { unlinkSync(join(dataDir, "NativeMessagingHosts", `${HOST_NAME}.json`)); } catch {}
  done.push("native host: unregistered");
  if (!WIN) {
    const link = join(homedir(), ".local/bin/hb");
    try { if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === SELF) { unlinkSync(link); done.push(`command: removed ${link}`); } } catch {}
  }
  done.push("left in place: hb's state folder, the agent skills (hb skills uninstall), hooks at login (hb hooks uninstall), Helium's remote debugging switch");
  console.log(done.map((s) => `• ${s}`).join("\n"));
}

export async function doctor() {
  const ok = (b: boolean) => (b ? "✓" : "✗");
  const lines: string[] = [];
  const hostOk = hostRegistered();
  lines.push(`${ok(hostOk)} native host registered${hostOk ? "" : ": hb setup"}`);
  const running = heliumRunning();
  lines.push(`${ok(running)} Helium running`);
  let bridge = false;
  try { bridge = !!(await request("ping", {}, 3000)).pong; } catch {}
  const hint = !running ? "" : installedAs(HELIUM_DATA) === "none" ? ": hb setup, then restart Helium" : ": enable Helium Bridge (Action Required, or helium://extensions)";
  lines.push(`${ok(bridge)} extension connected (${SOCK})${bridge ? "" : hint}`);
  let ep = false;
  try { ep = await endpointAlive(devtoolsEndpoint().port); } catch {}
  lines.push(`${ok(ep)} DevTools endpoint for hb browse${ep ? "" : ": hb setup, or helium://inspect/#remote-debugging"}`);
  lines.push(WIN ? "· browse client: not on Windows yet (hb eval, hb shot and hb cdp-url work)" : `${ok(existsSync(BROWSE_BIN))} browse client (${BROWSE_BIN})`);
  console.log(lines.join("\n"));
  if (!(hostOk && bridge && ep)) process.exitCode = 1;
}
