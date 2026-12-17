// hb browse: the browse client in vendor/browse-core (Apache-2.0; agent-browser's commands over a small
// CDP client of its own), built as dist/hb-browse and pointed at Helium's DevTools endpoint.
// Helium serves the endpoint when remote debugging is on (`hb setup` sets it, or helium://inspect/#remote-debugging).

import { existsSync, readFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { HELIUM_DATA, STATE_DIR, ROOT, HbError } from "./common";
import { CDP_FILE } from "./cdp-proxy";
import { WIN } from "./platform";

export function devtoolsEndpoint(): { port: number; ws: string } {
  const f = join(HELIUM_DATA, "DevToolsActivePort");
  if (!existsSync(f))
    throw new HbError("Helium's DevTools endpoint isn't on: run `hb setup` and restart Helium", 2);
  const [port, path] = readFileSync(f, "utf8").split("\n");
  return { port: Number(port), ws: `ws://127.0.0.1:${port}${path}` };
}

export function endpointAlive(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(port, "127.0.0.1");
    s.on("connect", () => { s.destroy(); resolve(true); });
    s.on("error", () => resolve(false));
  });
}

export const BROWSE_BIN = process.env.HB_BROWSE_BIN ?? join(ROOT, "dist", "hb-browse");

// The host's shared connection (asked for once per Helium launch), else Helium's endpoint directly
// (Helium then asks to allow every new session).
function sharedEndpoint(): { port: number; ws: string } | null {
  try {
    const j = JSON.parse(readFileSync(CDP_FILE, "utf8"));
    process.kill(j.pid, 0);
    return { port: Number(new URL(j.ws).port), ws: j.ws };
  } catch { return null; }
}

// The shared DevTools address, for other tools that speak CDP (hb cdp-url).
export function cdpUrl(): string {
  return (sharedEndpoint() ?? devtoolsEndpoint()).ws;
}

export async function browseEnv() {
  if (WIN) throw new HbError("hb browse and hb repl don't run on Windows yet (their client needs POSIX). hb eval, hb shot, hb call cdp and hb cdp-url (for any CDP tool) work.", 2);
  const ep = sharedEndpoint() ?? devtoolsEndpoint();
  if (!(await endpointAlive(ep.port)))
    throw new HbError("Helium isn't running (or its DevTools endpoint is off): open Helium first", 2);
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
