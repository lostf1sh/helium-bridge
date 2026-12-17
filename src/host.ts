// Native messaging host: started by Helium for the extension. Relays between the extension
// (length-prefixed JSON on stdin/stdout) and CLI clients on a unix socket (newline-delimited JSON).

import { mkdirSync, existsSync, unlinkSync, chmodSync, writeSync, writeFileSync, renameSync, readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { STATE_DIR, EXT_ID } from "./common";
import { WIN, instanceDir, sockPath, tokenFile, parentHeliumData } from "./platform";
import { startCdpProxy, type CdpProxyHandle } from "./cdp-proxy";
import { restoreUserscriptFiles } from "./scripts";

// Chromium refuses a message from a host over 1 MB and drops the port, so a request that big is refused here.
const MAX_REQUEST = 1024 * 1024 - 4096;
const MAX_LINE = 4 * 1024 * 1024;

export function runHost() {
  const log = (...a: unknown[]) => console.error("[hb host]", ...a);
  // Only Helium starts the host: for hb's own extension, with pipes on stdin and stdout. Anything else
  // (someone typing the origin by hand) would take the socket away from the running host.
  const origin = process.argv.slice(2).find((a) => a.startsWith("chrome-extension://"));
  if (origin !== `chrome-extension://${EXT_ID}/` || process.stdin.isTTY || process.stdout.isTTY) {
    log("not started by Helium for the Helium Bridge extension, leaving");
    process.exit(2);
  }
  process.umask(0o077);
  // Everything this host owns sits in the folder of the Helium that started it.
  const dataDir = parentHeliumData();
  const SOCK = sockPath(dataDir), TOKEN_FILE = tokenFile(dataDir);
  mkdirSync(instanceDir(dataDir), { recursive: true, mode: 0o700 });
  if (!WIN) { chmodSync(STATE_DIR, 0o700); chmodSync(instanceDir(dataDir), 0o700); }
  log("serving", dataDir);

  // A token for this run, in hb's private folder; every request must carry it.
  const token = randomBytes(24).toString("hex");
  const tmpToken = `${TOKEN_FILE}.${process.pid}.tmp`;
  try { unlinkSync(tmpToken); } catch {}
  writeFileSync(tmpToken, token + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmpToken, TOKEN_FILE);
  const authorized = (got: unknown) => {
    if (typeof got !== "string" || got.length !== token.length) return false;
    return timingSafeEqual(Buffer.from(got), Buffer.from(token));
  };

  const pending = new Map<number, { sock: Socket; clientId: unknown }>();
  const subscribers = new Set<Socket>();
  let nextId = 1;
  let extensionCdpCapable = false;
  let proxy: CdpProxyHandle | null = null;

  const toExtension = (msg: unknown) => {
    const body = Buffer.from(JSON.stringify(msg));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    writeSync(1, Buffer.concat([head, body]));
  };
  const connectExtensionCdp = (url: string) => {
    if (!extensionCdpCapable) return;
    toExtension({ id: nextId++, method: "cdp.connect", params: { url } });
  };
  const toClient = (sock: Socket, msg: unknown) => {
    if (!sock.destroyed) sock.write(JSON.stringify(msg) + "\n");
  };

  // CDP proxy for hb browse / hb repl / Playwright: defaults to the extension's chrome.debugger relay
  // (zero prompts, zero remote-debugging banner), or lazy remote debugging when HB_CDP_MODE=remote.
  try {
    proxy = startCdpProxy(log, dataDir, { wakeBridge: connectExtensionCdp });
  } catch (e: any) { log("cdp proxy:", e.message); }

  // extension -> host
  let buf = Buffer.alloc(0);
  process.stdin.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      let msg: any;
      try { msg = JSON.parse(buf.subarray(4, 4 + len).toString()); } catch { msg = null; }
      buf = buf.subarray(4 + len);
      if (msg === null || typeof msg !== "object") continue;
      if (msg.event) {
        if (msg.event === "bridge.ready") {
          try { restoreUserscriptFiles(dataDir); } catch {}
          if (msg.data?.cdpBridge && proxy?.mode === "extension") {
            extensionCdpCapable = true;
            connectExtensionCdp(proxy.bridgeUrl);
          }
        }
        for (const s of subscribers) toClient(s, msg);
      } else {
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        toClient(p.sock, { ...msg, id: p.clientId });
      }
    }
  });
  const shutdown = () => {
    proxy?.stop();
    // only what is still this host's: a newer host of the same Helium (an extension reload) may own them now
    try {
      if (readFileSync(TOKEN_FILE, "utf8").trim() === token) {
        unlinkSync(TOKEN_FILE);
        if (!WIN) unlinkSync(SOCK);
      }
    } catch {}
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);

  // CLI clients -> host (newline-delimited JSON)
  if (!WIN && existsSync(SOCK)) unlinkSync(SOCK);
  const server = createServer((sock) => {
    let line = "";
    sock.on("data", (d) => {
      line += d.toString();
      if (line.length > MAX_LINE && line.indexOf("\n") < 0) { toClient(sock, { error: "request too long" }); sock.destroy(); return; }
      let i;
      while ((i = line.indexOf("\n")) >= 0) {
        const raw = line.slice(0, i);
        line = line.slice(i + 1);
        if (!raw.trim()) continue;
        let req: any;
        try { req = JSON.parse(raw); } catch { toClient(sock, { error: "bad json" }); continue; }
        if (req === null || typeof req !== "object" || typeof req.method !== "string") { toClient(sock, { id: req?.id, error: "bad request" }); continue; }
        if (!authorized(req.token)) { toClient(sock, { id: req.id, error: "not authorized (hb and its host disagree on the token: is another hb host running?)" }); continue; }
        if (raw.length > MAX_REQUEST) { toClient(sock, { id: req.id, error: "request over 1 MB: Helium would drop the bridge" }); continue; }
        if (req.method === "subscribe") { subscribers.add(sock); toClient(sock, { id: req.id, result: true }); continue; }
        const id = nextId++;
        pending.set(id, { sock, clientId: req.id });
        toExtension({ id, method: req.method, params: req.params ?? {} });
      }
    });
    sock.on("close", () => {
      subscribers.delete(sock);
      for (const [id, p] of pending) if (p.sock === sock) pending.delete(id);
    });
    sock.on("error", () => {});
  });
  server.listen(SOCK, () => {
    if (!WIN) chmodSync(SOCK, 0o600);
    log("listening on", SOCK);
  });
}
