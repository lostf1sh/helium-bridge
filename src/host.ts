// Native messaging host: started by Helium for the extension. Relays between the extension
// (length-prefixed JSON on stdin/stdout) and CLI clients on a unix socket (newline-delimited JSON).

import { mkdirSync, existsSync, unlinkSync, chmodSync, writeSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { SOCK, STATE_DIR } from "./common";
import { startCdpProxy } from "./cdp-proxy";

export function runHost() {
  const log = (...a: unknown[]) => console.error("[hb host]", ...a);
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  chmodSync(STATE_DIR, 0o700);

  const pending = new Map<number, { sock: Socket; clientId: unknown }>();
  const subscribers = new Set<Socket>();
  let nextId = 1;

  const toExtension = (msg: unknown) => {
    const body = Buffer.from(JSON.stringify(msg));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    writeSync(1, Buffer.concat([head, body]));
  };
  const toClient = (sock: Socket, msg: unknown) => {
    if (!sock.destroyed) sock.write(JSON.stringify(msg) + "\n");
  };

  // extension -> host
  let buf = Buffer.alloc(0);
  process.stdin.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString());
      buf = buf.subarray(4 + len);
      if (msg.event) {
        for (const s of subscribers) toClient(s, msg);
      } else {
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        toClient(p.sock, { ...msg, id: p.clientId });
      }
    }
  });
  // One DevTools connection for every hb browse session: Helium asks to allow it once, now, at launch.
  let proxy: { stop(): void } | null = null;
  try { proxy = startCdpProxy(log); } catch (e: any) { log("cdp proxy:", e.message); }
  const shutdown = () => {
    proxy?.stop();
    try { unlinkSync(SOCK); } catch {}
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);

  // CLI clients -> host (newline-delimited JSON)
  if (existsSync(SOCK)) unlinkSync(SOCK);
  const server = createServer((sock) => {
    let line = "";
    sock.on("data", (d) => {
      line += d.toString();
      let i;
      while ((i = line.indexOf("\n")) >= 0) {
        const raw = line.slice(0, i);
        line = line.slice(i + 1);
        if (!raw.trim()) continue;
        let req: any;
        try { req = JSON.parse(raw); } catch { toClient(sock, { error: "bad json" }); continue; }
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
    chmodSync(SOCK, 0o600);
    log("listening on", SOCK);
  });
}
