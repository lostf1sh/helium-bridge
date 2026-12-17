// One DevTools connection to Helium, shared by every hb browse session.
// Helium asks the user to allow each new remote debugging connection; the native host lives as long as Helium
// does, so it holds a single approved connection and multiplexes clients over it:
//  - command ids are remapped per client, answers go back to the client that asked
//  - a session (sessionId) belongs to the client whose command or session created it; its events go there
//  - browser-level events, and events of sessions nobody claimed, go to every client
// Clients connect to ws://127.0.0.1:<port>/devtools/browser/<token>, written to cdp.json (0600).

import { existsSync, mkdirSync, chmodSync, readFileSync, writeFileSync, unlinkSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { cdpFile, WIN } from "./platform";

export const CDP_FILE = cdpFile();

type Client = { ws: ServerWebSocket<{ id: number }>; id: number };

export function startCdpProxy(log: (...a: unknown[]) => void, dataDir: string) {
  const CDP_FILE = cdpFile(dataDir);
  const token = randomBytes(18).toString("hex");
  const clients = new Map<number, Client>();
  const pending = new Map<number, { client: number; id: number; method: string }>();
  const owner = new Map<string, number>(); // sessionId -> client id
  let nextClient = 1;
  let nextId = 1;
  let upstream: WebSocket | null = null;
  let connecting: Promise<WebSocket> | null = null;
  const queue: string[] = [];
  const MAX_QUEUE = 2000; // commands held while Helium waits for the user to allow the connection
  const wanted = Buffer.from(`/devtools/browser/${token}`);
  const rightPath = (path: string) => {
    const got = Buffer.from(path);
    return got.length === wanted.length && timingSafeEqual(got, wanted);
  };

  const endpoint = () => {
    const f = join(dataDir, "DevToolsActivePort");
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
      // Only local programs: a browser always sends Origin on a WebSocket, hb's clients never do, and the Host
      // must be this loopback address (so a rebound DNS name doesn't work either). Then the token.
      if (req.headers.get("origin") !== null) return new Response("forbidden", { status: 403 });
      const host = req.headers.get("host");
      if (host !== `127.0.0.1:${srv.port}` && host !== `localhost:${srv.port}`) return new Response("forbidden", { status: 403 });
      if (!rightPath(new URL(req.url).pathname)) return new Response("not found", { status: 404 });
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
        if (msg === null || typeof msg !== "object") return;
        const gid = nextId++;
        pending.set(gid, { client: ws.data.id, id: msg.id, method: msg.method });
        const out = JSON.stringify({ ...msg, id: gid });
        if (upstream && upstream.readyState === WebSocket.OPEN) upstream.send(out);
        else if (queue.length >= MAX_QUEUE) {
          pending.delete(gid);
          try { ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: "Helium hasn't allowed the DevTools connection yet" } })); } catch {}
        } else { queue.push(out); connectUpstream().catch(() => {}); }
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
  // private from its first byte: written 0600 under a new name, then moved into place
  const dir = dirname(CDP_FILE);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!WIN) chmodSync(dir, 0o700);
  const tmp = `${CDP_FILE}.${process.pid}.tmp`;
  try { unlinkSync(tmp); } catch {}
  writeFileSync(tmp, JSON.stringify({ ws: url, pid: process.pid }) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmp, CDP_FILE);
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
