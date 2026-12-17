// One DevTools connection to Helium, shared by every hb browse session.
// Helium asks the user to allow each new remote debugging connection; the native host lives as long as Helium
// does, so it holds a single approved connection and multiplexes clients over it:
//  - command ids are remapped per client, answers go back to the client that asked
//  - a session (sessionId) belongs to the client whose command or session created it; its events go there
//  - browser-level events, and events of sessions nobody claimed, go to every client
// Clients connect to ws://127.0.0.1:<port>/devtools/browser/<token>, written to cdp.json (0600).

import { existsSync, readFileSync, writeFileSync, unlinkSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { HELIUM_DATA, STATE_DIR } from "./common";

export const CDP_FILE = join(STATE_DIR, "cdp.json");

type Client = { ws: ServerWebSocket<{ id: number }>; id: number };

export function startCdpProxy(log: (...a: unknown[]) => void) {
  const token = randomBytes(18).toString("hex");
  const clients = new Map<number, Client>();
  const pending = new Map<number, { client: number; id: number; method: string }>();
  const owner = new Map<string, number>(); // sessionId -> client id
  let nextClient = 1;
  let nextId = 1;
  let upstream: WebSocket | null = null;
  let connecting: Promise<WebSocket> | null = null;
  const queue: string[] = [];

  const endpoint = () => {
    const f = join(HELIUM_DATA, "DevToolsActivePort");
    if (!existsSync(f)) return null;
    const [port, path] = readFileSync(f, "utf8").split("\n");
    return `ws://127.0.0.1:${port}${path}`;
  };

  const send = (c: Client | undefined, msg: unknown) => {
    if (c) try { c.ws.send(JSON.stringify(msg)); } catch {}
  };
  const broadcast = (msg: unknown) => { for (const c of clients.values()) send(c, msg); };

  const onUpstream = (raw: string) => {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      const sid = msg.result?.sessionId;
      if (typeof sid === "string") owner.set(sid, p.client);
      send(clients.get(p.client), { ...msg, id: p.id });
      return;
    }
    // events
    if (msg.method === "Target.attachedToTarget") {
      const child = msg.params?.sessionId;
      const parentOwner = msg.sessionId ? owner.get(msg.sessionId) : undefined;
      if (child && parentOwner !== undefined) owner.set(child, parentOwner);
    }
    const target = msg.sessionId ? owner.get(msg.sessionId) : undefined;
    if (msg.method === "Target.detachedFromTarget" && msg.params?.sessionId) {
      const o = owner.get(msg.params.sessionId);
      owner.delete(msg.params.sessionId);
      if (o !== undefined && !msg.sessionId) return send(clients.get(o), msg);
    }
    if (target !== undefined) send(clients.get(target), msg);
    else broadcast(msg);
  };

  const connectUpstream = (): Promise<WebSocket> => {
    if (upstream && upstream.readyState === WebSocket.OPEN) return Promise.resolve(upstream);
    if (connecting) return connecting;
    const url = endpoint();
    if (!url) return Promise.reject(new Error("Helium's DevTools endpoint is off (hb setup)"));
    connecting = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => {
        upstream = ws;
        connecting = null;
        log("cdp: connected to Helium");
        for (const m of queue.splice(0)) ws.send(m);
        resolve(ws);
      };
      ws.onmessage = (e) => onUpstream(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString());
      ws.onclose = () => {
        log("cdp: Helium closed the connection");
        if (upstream === ws) upstream = null;
        connecting = null;
        owner.clear();
        for (const [id, p] of pending) send(clients.get(p.client), { id: p.id, error: { code: -32000, message: "Helium closed the DevTools connection" } });
        pending.clear();
        for (const c of clients.values()) try { c.ws.close(1011, "upstream closed"); } catch {}
        reject(new Error("closed"));
      };
      ws.onerror = () => {};
    });
    return connecting;
  };

  const server = Bun.serve<{ id: number }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname !== `/devtools/browser/${token}`) return new Response("not found", { status: 404 });
      if (srv.upgrade(req, { data: { id: nextClient++ } })) return undefined;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      maxPayloadLength: 256 * 1024 * 1024,
      open(ws) {
        clients.set(ws.data.id, { ws, id: ws.data.id });
        connectUpstream().catch((e) => { try { ws.close(1011, String(e.message)); } catch {} });
      },
      message(ws, raw) {
        let msg: any;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        const gid = nextId++;
        pending.set(gid, { client: ws.data.id, id: msg.id, method: msg.method });
        const out = JSON.stringify({ ...msg, id: gid });
        if (upstream && upstream.readyState === WebSocket.OPEN) upstream.send(out);
        else { queue.push(out); connectUpstream().catch(() => {}); }
      },
      close(ws) {
        clients.delete(ws.data.id);
        for (const [gid, p] of pending) if (p.client === ws.data.id) pending.delete(gid);
        // let go of the sessions this client attached, as closing its own connection would have
        for (const [sid, o] of owner) {
          if (o !== ws.data.id) continue;
          owner.delete(sid);
          if (upstream && upstream.readyState === WebSocket.OPEN)
            upstream.send(JSON.stringify({ id: nextId++, method: "Target.detachFromTarget", params: { sessionId: sid } }));
        }
      },
    },
  });

  const url = `ws://127.0.0.1:${server.port}/devtools/browser/${token}`;
  writeFileSync(CDP_FILE, JSON.stringify({ ws: url, pid: process.pid }) + "\n", { mode: 0o600 });
  chmodSync(CDP_FILE, 0o600);
  log("cdp proxy on", `127.0.0.1:${server.port}`);
  // Connect now, so Helium's "allow remote debugging" question comes when Helium opens, not mid-task.
  connectUpstream().catch((e) => log("cdp:", e.message));
  return {
    stop() {
      try { if (JSON.parse(readFileSync(CDP_FILE, "utf8")).pid === process.pid) unlinkSync(CDP_FILE); } catch {}
      server.stop(true);
      upstream?.close();
    },
  };
}
