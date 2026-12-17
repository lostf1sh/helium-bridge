// hb setup / hb doctor: wire hb into the Helium you use.

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, symlinkSync, lstatSync, unlinkSync, readlinkSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { EXT_ID, EXT_DIR, HOST_NAME, HELIUM_DATA, STATE_DIR, SELF, SOCK, IS_COMPILED, HbError, request, takeOpt } from "./common";
import { WIN, heliumRunning } from "./platform";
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

export async function setup(args: string[]) {
  const dataDir = takeOpt(args, "--profile") ?? HELIUM_DATA;
  const steps: string[] = [];
  steps.push(`native host: ${writeHostManifest(dataDir)}`);
  if (!existsSync(dataDir)) steps.push(`note: ${dataDir} doesn't exist yet: open Helium once, then run hb setup again`);
  if (dataDir === HELIUM_DATA) steps.push(`command: ${linkIntoPath()}`);
  if (heliumRunning(dataDir) && dataDir === HELIUM_DATA) {
    steps.push(remoteDebuggingPref(dataDir)
      ? "DevTools endpoint: on"
      : "DevTools endpoint: Helium is open, so turn it on in helium://inspect/#remote-debugging (or quit Helium and run hb setup again)");
  } else {
    steps.push(`DevTools endpoint: ${enableRemoteDebugging(dataDir)} (Local State, backup kept beside it)`);
  }
  steps.push(`extension: in helium://extensions turn on Developer mode, Load unpacked, pick ${EXT_DIR} (once)`);
  console.log(steps.map((s) => `• ${s}`).join("\n"));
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
  lines.push(`${ok(bridge)} extension connected (${SOCK})${bridge ? "" : running ? ": load the extension in helium://extensions" : ""}`);
  let ep = false;
  try { ep = await endpointAlive(devtoolsEndpoint().port); } catch {}
  lines.push(`${ok(ep)} DevTools endpoint for hb browse${ep ? "" : ": hb setup, or helium://inspect/#remote-debugging"}`);
  lines.push(WIN ? "· browse client: not on Windows yet (hb eval, hb shot and hb cdp-url work)" : `${ok(existsSync(BROWSE_BIN))} browse client (${BROWSE_BIN})`);
  console.log(lines.join("\n"));
  if (!(hostOk && bridge && ep)) process.exitCode = 1;
}
