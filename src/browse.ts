// hb browse: the browse client in vendor/browse-core (Apache-2.0; agent-browser's commands over a small
// CDP client of its own), built as dist/hb-browse and pointed at hb's local CDP proxy.
// By default the proxy relays CDP through the Helium Bridge extension (chrome.debugger), so Helium's
// remote debugging port never needs to be enabled. Set HB_CDP_MODE=remote to use DevToolsActivePort instead.

import { existsSync, readFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { HELIUM_DATA, STATE_DIR, ROOT, HbError } from "./common";
import { CDP_FILE, type CdpMode } from "./cdp-proxy";
import { WIN } from "./platform";

export function devtoolsEndpoint(): { port: number; ws: string; mode: CdpMode } {
  const f = join(HELIUM_DATA, "DevToolsActivePort");
  if (!existsSync(f))
    throw new HbError("Helium's remote debugging endpoint isn't on (run `hb setup --remote` or enable helium://inspect/#remote-debugging)", 2);
  const [port, path] = readFileSync(f, "utf8").split("\n");
  return { port: Number(port), ws: `ws://127.0.0.1:${port}${path}`, mode: "remote" };
}

export function endpointAlive(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(port, "127.0.0.1");
    s.on("connect", () => { s.destroy(); resolve(true); });
    s.on("error", () => resolve(false));
  });
}

export const BROWSE_BIN = process.env.HB_BROWSE_BIN ?? join(ROOT, "dist", "hb-browse");

// The host's shared CDP proxy (extension chrome.debugger by default, or remote if HB_CDP_MODE=remote).
export function sharedEndpoint(): { port: number; ws: string; mode: CdpMode } | null {
  try {
    const j = JSON.parse(readFileSync(CDP_FILE, "utf8"));
    process.kill(j.pid, 0);
    return { port: Number(new URL(j.ws).port), ws: j.ws, mode: j.mode === "remote" ? "remote" : "extension" };
  } catch { return null; }
}

function resolveEndpoint(): { port: number; ws: string; mode: CdpMode } {
  const shared = sharedEndpoint();
  if (process.env.HB_CDP_MODE === "remote") {
    if (shared && shared.mode === "remote") return shared;
    return devtoolsEndpoint();
  }
  if (shared) return shared;
  if (existsSync(join(HELIUM_DATA, "DevToolsActivePort"))) return devtoolsEndpoint();
  throw new HbError("Helium Bridge isn't connected: open Helium with the Helium Bridge extension enabled (hb doctor)", 2);
}

// The shared CDP address, for other tools that speak CDP (hb cdp-url).
export function cdpUrl(): string {
  return resolveEndpoint().ws;
}

export async function browseEnv() {
  if (WIN) throw new HbError("hb browse and hb repl don't run on Windows yet (their client needs POSIX). hb eval, hb shot, hb call cdp and hb cdp-url (for any CDP tool) work.", 2);
  const ep = resolveEndpoint();
  if (!(await endpointAlive(ep.port)))
    throw new HbError("Helium Bridge isn't connected: open Helium first (hb doctor)", 2);
  if (!existsSync(BROWSE_BIN)) throw new HbError(`${BROWSE_BIN} is missing: run bun run build`, 2);
  mkdirSync(STATE_DIR, { recursive: true });
  if (!WIN) chmodSync(STATE_DIR, 0o700);
  const env: Record<string, string | undefined> = { ...process.env, HB_WS: ep.ws, HB_DATA_DIR: STATE_DIR, DO_NOT_TRACK: "1", HB_TELEMETRY: "0" };
  for (const k of ["HB_PORT", "HB_CDP_URL", "AGENT_BROWSER_CDP"]) delete env[k];
  return env;
}

export async function browse(args: string[], sub = "browse"): Promise<never> {
  const env = await browseEnv();
  const r = spawnSync(BROWSE_BIN, [sub, ...args], { stdio: "inherit", env: env as any });
  process.exit(r.status ?? 1);
}
