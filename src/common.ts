import { join, dirname, basename } from "node:path";
import { connect as netConnect, type Socket } from "node:net";
import { realpathSync, readFileSync } from "node:fs";
import { STATE_DIR, HELIUM_DATA, CONFIG_DIR, SOCK, TOKEN_FILE } from "./platform";

export { STATE_DIR, HELIUM_DATA, CONFIG_DIR, SOCK };
export const EXT_ID = "ndioekhdfekgoijedgmkgimjpbgacflb";
export const HOST_NAME = "helium_bridge";

const exe = (() => { try { return realpathSync(process.execPath); } catch { return process.execPath; } })();
export const SELF = exe;
export const IS_COMPILED = !/^bun(\.exe)?$/i.test(basename(exe));
// Project root: dist/hb -> ..
export const ROOT = process.env.HB_ROOT ?? (IS_COMPILED ? dirname(dirname(exe)) : dirname(import.meta.dir));
export const EXT_DIR = join(ROOT, "extension");

// The host's token for this run: proves a client can read hb's private folder (what guards the pipe on Windows).
const token = () => { try { return readFileSync(TOKEN_FILE, "utf8").trim(); } catch { return ""; } };

export class HbError extends Error {
  constructor(message: string, public code = 1) { super(message); }
}

export const NOT_CONNECTED =
  "Helium Bridge isn't connected: is Helium running with the Helium Bridge extension? (hb doctor)";

export function request(method: string, params: unknown = {}, timeoutMs = 30000): Promise<any> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(SOCK);
    let data = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new HbError(`${method}: no answer in ${timeoutMs / 1000}s`)); }, timeoutMs);
    sock.on("error", (e: any) => {
      clearTimeout(timer);
      reject(new HbError(e.code === "ENOENT" || e.code === "ECONNREFUSED" ? NOT_CONNECTED : e.message, 2));
    });
    sock.on("connect", () => sock.write(JSON.stringify({ id: 1, method, params, token: token() }) + "\n"));
    sock.setEncoding("utf8").on("data", (chunk) => {
      data += chunk;
      const i = data.indexOf("\n");
      if (i < 0) return;
      clearTimeout(timer);
      const msg = JSON.parse(data.slice(0, i));
      sock.end();
      msg.error ? reject(new HbError(msg.error)) : resolve(msg.result);
    });
  });
}

export type BrowserEvent = { event: string; data: any; time?: number };

// Streams events; reconnects with backoff when Helium (or the bridge) goes away, unless once is set.
export function subscribe(onEvent: (e: BrowserEvent) => void, opts: { reconnect?: boolean; onState?: (s: string) => void } = {}) {
  let delay = 1000;
  let sock: Socket;
  const start = () => {
    sock = netConnect(SOCK);
    let buf = "";
    sock.on("connect", () => {
      delay = 1000;
      opts.onState?.("connected");
      sock.write(JSON.stringify({ id: 0, method: "subscribe", token: token() }) + "\n");
    });
    sock.setEncoding("utf8").on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.event) onEvent(msg);
        } catch {}
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => {
      if (!opts.reconnect) { console.error("hb:", NOT_CONNECTED); process.exit(2); }
      opts.onState?.("disconnected");
      setTimeout(start, delay);
      delay = Math.min(delay * 2, 30000);
    });
  };
  start();
  return { close: () => sock?.destroy() };
}

export const print = (v: unknown) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));

export function takeFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}
export function takeOpt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined) throw new HbError(`${name} needs a value`);
  args.splice(i, 2);
  return v;
}
export function takeOpts(args: string[], name: string): string[] {
  const out: string[] = [];
  let v;
  while ((v = takeOpt(args, name)) !== undefined) out.push(v);
  return out;
}

export function parseParams(args: string[]): Record<string, unknown> {
  if (args.length === 1 && args[0].trim().startsWith("{")) return JSON.parse(args[0]);
  const out: Record<string, unknown> = {};
  for (const a of args) {
    const i = a.indexOf("=");
    if (i < 0) throw new HbError(`expected key=value, got: ${a}`);
    const k = a.slice(0, i), v = a.slice(i + 1);
    try { out[k] = JSON.parse(v); } catch { out[k] = v; }
  }
  return out;
}

// ---- match patterns (https://*.example.com/*, <all_urls>) ----

const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

export function matchPatternParts(p: string) {
  if (p === "<all_urls>") return { scheme: "(?:https?|file|ftp)", host: "[^/]*", path: "/.*" };
  const m = /^(\*|https?|file|ftp|wss?):\/\/(\*|\*\.[^/*]+|[^/*]*)(\/.*)$/.exec(p);
  if (!m) throw new HbError(`bad match pattern: ${p}`);
  const scheme = m[1] === "*" ? "https?" : esc(m[1]);
  const host = m[2] === "*" ? "[^/]*" : m[2].startsWith("*.") ? `(?:[^/]*\\.)?${esc(m[2].slice(2))}` : esc(m[2]);
  const path = m[3].split("*").map(esc).join(".*");
  return { scheme, host, path };
}

export function matchPatternRegex(p: string): RegExp {
  const { scheme, host, path } = matchPatternParts(p);
  return new RegExp(`^${scheme}:\\/\\/${host}(?::\\d+)?${path}$`);
}

export function urlMatches(url: string | undefined, patterns: string[]): boolean {
  if (!patterns.length) return true;
  if (!url) return false;
  return patterns.some((p) => matchPatternRegex(p).test(url));
}

export const stripUrl = (u?: string) => (u ? u.replace(/[?#].*$/, "") : u);
