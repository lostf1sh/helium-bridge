// One DevTools proxy shared by every hb browse / hb repl / CDP client.
//
// Two backends:
//  - "extension" (default): talks over a private loopback WebSocket to Helium Bridge's MV3 extension
//    (chrome.debugger). Never opens port 9222, never triggers Helium's per-launch "allow remote debugging?"
//    dialog, and never triggers the "controlled by automated test software" banner. chrome.debugger is only
//    attached while a client holds a tab session, and detached as soon as that session ends.
//  - "remote" (opt-in via HB_CDP_MODE=remote): connects lazily to Helium's DevToolsActivePort on first
//    client connection and multiplexes clients over that single upstream connection.
//
// Clients connect to ws://127.0.0.1:<port>/devtools/browser/<token>, written to cdp.json (0600).

import {
  existsSync, mkdirSync, chmodSync, readFileSync, writeFileSync, unlinkSync, renameSync,
  copyFileSync, statSync,
} from "node:fs";
import { join, dirname, basename, extname } from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { ServerWebSocket } from "bun";
import { EXT_ID } from "./common";
import { cdpFile, MAC, WIN } from "./platform";

export const CDP_FILE = cdpFile();

export type CdpMode = "extension" | "remote";
export type CdpProxyOptions = {
  mode?: CdpMode;
  wakeBridge?: (bridgeUrl: string) => void;
};
export type CdpProxyHandle = {
  stop(): void;
  bridgeUrl: string;
  mode: CdpMode;
};

type WsData = { role: "client"; id: number } | { role: "bridge" };
type Client = { ws: ServerWebSocket<WsData>; id: number };
type PendingReq = {
  client: number;
  id: unknown;
  method: string;
  params?: any;
  sessionId?: string;
};

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".json": "application/json",
  ".xml": "application/xml",
  ".csv": "text/csv",
  ".md": "text/markdown",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".gz": "application/gzip",
};

const mimeFor = (filePath: string) => MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";

function readSystemClipboard(): string | null {
  if (MAC) {
    const r = spawnSync("/usr/bin/pbpaste", [], { encoding: "utf8" });
    return r.status === 0 ? (r.stdout ?? "") : null;
  }
  if (WIN) {
    const r = spawnSync("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], { encoding: "utf8" });
    return r.status === 0 ? (r.stdout ?? "") : null;
  }
  for (const [cmd, args] of [["wl-paste", ["-n"]], ["xclip", ["-o", "-selection", "clipboard"]], ["xsel", ["-ob"]]] as const) {
    const r = spawnSync(cmd, [...args], { encoding: "utf8" });
    if (r.status === 0) return r.stdout ?? "";
  }
  return null;
}

function writeSystemClipboard(text: string): boolean {
  if (MAC) {
    return spawnSync("/usr/bin/pbcopy", [], { input: text, encoding: "utf8" }).status === 0;
  }
  if (WIN) {
    return spawnSync("powershell", ["-NoProfile", "-Command", "$input | Set-Clipboard"], { input: text, encoding: "utf8" }).status === 0;
  }
  for (const [cmd, args] of [["wl-copy", []], ["xclip", ["-i", "-selection", "clipboard"]], ["xsel", ["-ib"]]] as const) {
    if (spawnSync(cmd, [...args], { input: text, encoding: "utf8" }).status === 0) return true;
  }
  return false;
}

function safeEqual(a: string, expected: Buffer): boolean {
  const got = Buffer.from(a);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export function startCdpProxy(
  log: (...a: unknown[]) => void,
  dataDir: string,
  opts: CdpProxyOptions = {},
): CdpProxyHandle {
  const mode: CdpMode = opts.mode ?? (process.env.HB_CDP_MODE === "remote" ? "remote" : "extension");
  const cdpPath = cdpFile(dataDir);
  const clientToken = randomBytes(18).toString("hex");
  const bridgeToken = randomBytes(18).toString("hex");
  const wantedClient = Buffer.from(`/devtools/browser/${clientToken}`);
  const wantedBridge = Buffer.from(`/bridge/${bridgeToken}`);
  const expectedExtOrigin = `chrome-extension://${EXT_ID}`;

  const clients = new Map<number, Client>();
  const pending = new Map<number, PendingReq>();
  const internalPending = new Map<number, { resolve: (r: any) => void; reject: (e: any) => void }>();
  const owner = new Map<string, number>(); // sessionId -> client id

  let nextClient = 1;
  let nextId = 1;
  let bridgeWs: ServerWebSocket<WsData> | null = null;
  let remoteWs: WebSocket | null = null;
  let remoteConnecting: Promise<WebSocket> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  const queue: string[] = [];
  const MAX_QUEUE = 2000;

  // Extension-mode download & clipboard permission tracking
  let downloadConfig = { behavior: "default", downloadPath: "", eventsEnabled: false };
  const activeDownloads = new Map<number, { guid: string; url: string; suggestedFilename: string }>();
  let clipboardReadAllowed = false;
  let clipboardWriteAllowed = false;

  const sendToClient = (c: Client | undefined, msg: unknown) => {
    if (c) try { c.ws.send(JSON.stringify(msg)); } catch {}
  };
  const broadcast = (msg: unknown) => { for (const c of clients.values()) sendToClient(c, msg); };

  const remoteEndpoint = () => {
    const f = join(dataDir, "DevToolsActivePort");
    if (!existsSync(f)) return null;
    const [port, path] = readFileSync(f, "utf8").split("\n");
    return `ws://127.0.0.1:${port}${path}`;
  };

  const upstreamOpen = (): boolean =>
    mode === "extension"
      ? bridgeWs !== null && bridgeWs.readyState === 1
      : remoteWs !== null && remoteWs.readyState === 1;

  const sendUpstreamRaw = (out: string): boolean => {
    if (mode === "extension") {
      if (bridgeWs && bridgeWs.readyState === 1) { bridgeWs.send(out); return true; }
      return false;
    }
    if (remoteWs && remoteWs.readyState === WebSocket.OPEN) { remoteWs.send(out); return true; }
    return false;
  };

  const sendInternal = (method: string, params: Record<string, unknown>, sessionId?: string): Promise<any> => {
    return new Promise((resolve, reject) => {
      const gid = nextId++;
      internalPending.set(gid, { resolve, reject });
      const payload: Record<string, unknown> = { id: gid, method, params };
      if (sessionId) payload.sessionId = sessionId;
      const out = JSON.stringify(payload);
      if (!sendUpstreamRaw(out)) {
        internalPending.delete(gid);
        reject(new Error("CDP upstream is not connected"));
      }
    });
  };

  // Fallback for DOM.setFileInputFiles when chrome.debugger rejects local file access
  // (Chromium's ExtensionDevToolsClientHost::MayAffectLocalFiles() returns false).
  async function setFileInputViaDataTransfer(p: PendingReq) {
    const params = p.params ?? {};
    const files: string[] = Array.isArray(params.files) ? params.files : [];
    const sessionId = p.sessionId;
    let objectId: string | undefined = typeof params.objectId === "string" ? params.objectId : undefined;
    let resolvedObject = false;
    try {
      if (!objectId) {
        const resolveParams: Record<string, unknown> = {};
        if (params.backendNodeId !== undefined) resolveParams.backendNodeId = params.backendNodeId;
        else if (params.nodeId !== undefined) resolveParams.nodeId = params.nodeId;
        else throw { code: -32602, message: "Either nodeId, backendNodeId or objectId must be specified" };
        const resolved = await sendInternal("DOM.resolveNode", resolveParams, sessionId);
        objectId = resolved?.object?.objectId;
        if (!objectId) throw { code: -32000, message: "Could not resolve file input node" };
        resolvedObject = true;
      }

      const payload = files.map((filePath) => {
        const buf = readFileSync(filePath);
        const st = statSync(filePath);
        return {
          name: basename(filePath),
          type: mimeFor(filePath),
          lastModified: Math.round(st.mtimeMs),
          base64: buf.toString("base64"),
        };
      });

      const fn = `function(items) {
        if (!(this instanceof HTMLInputElement) || this.type !== "file") {
          throw new Error("Node is not a file input element");
        }
        const dt = new DataTransfer();
        for (const item of items) {
          const bin = atob(item.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], item.name, { type: item.type, lastModified: item.lastModified }));
        }
        this.files = dt.files;
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }`;

      const callRes = await sendInternal("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: fn,
        arguments: [{ value: payload }],
        returnByValue: true,
      }, sessionId);

      if (callRes?.exceptionDetails) {
        const msg = callRes.exceptionDetails.exception?.description
          ?? callRes.exceptionDetails.text
          ?? "Failed to set file input files";
        sendToClient(clients.get(p.client), { id: p.id, error: { code: -32000, message: msg } });
        return;
      }
      sendToClient(clients.get(p.client), { id: p.id, result: {} });
    } catch (e: any) {
      const code = typeof e?.code === "number" ? e.code : -32000;
      const message = String(e?.message ?? e);
      sendToClient(clients.get(p.client), { id: p.id, error: { code, message } });
    } finally {
      if (resolvedObject && objectId) {
        sendInternal("Runtime.releaseObject", { objectId }, sessionId).catch(() => {});
      }
    }
  }

  function handleDownloadNotification(msg: any) {
    if (msg.__hbDownload === "created") {
      const id = Number(msg.id);
      if (activeDownloads.has(id)) return;
      const guid = randomUUID();
      const suggestedFilename = basename(String(msg.suggestedFilename || "download"));
      const url = String(msg.url || "");
      activeDownloads.set(id, { guid, url, suggestedFilename });
      if (downloadConfig.eventsEnabled) {
        broadcast({
          method: "Browser.downloadWillBegin",
          params: { frameId: "", guid, url, suggestedFilename },
        });
      }
      return;
    }
    if (msg.__hbDownload === "done") {
      const id = Number(msg.id);
      const info = activeDownloads.get(id) ?? {
        guid: randomUUID(),
        url: "",
        suggestedFilename: basename(String(msg.filename || "download")),
      };
      activeDownloads.delete(id);
      const completed = msg.state === "complete";
      if (completed && downloadConfig.behavior === "allowAndName" && downloadConfig.downloadPath && msg.filename) {
        try {
          mkdirSync(downloadConfig.downloadPath, { recursive: true });
          copyFileSync(msg.filename, join(downloadConfig.downloadPath, info.guid));
          try { unlinkSync(msg.filename); } catch {}
        } catch (e: any) {
          log("cdp download move failed:", e?.message ?? e);
        }
      }
      if (downloadConfig.eventsEnabled) {
        broadcast({
          method: "Browser.downloadProgress",
          params: {
            guid: info.guid,
            state: completed ? "completed" : "canceled",
            totalBytes: Number(msg.totalBytes ?? 0),
            receivedBytes: Number(msg.bytesReceived ?? 0),
          },
        });
      }
    }
  }

  const failAllPending = (message: string) => {
    owner.clear();
    queue.length = 0;
    for (const [, p] of pending) sendToClient(clients.get(p.client), { id: p.id, error: { code: -32000, message } });
    pending.clear();
    for (const [, ip] of internalPending) ip.reject(new Error(message));
    internalPending.clear();
    for (const c of clients.values()) try { c.ws.close(1011, "upstream closed"); } catch {}
  };

  const onUpstreamMessage = (raw: string) => {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.pong) return;
    if (msg.__hbDownload) { handleDownloadNotification(msg); return; }

    if (msg.id !== undefined) {
      const ip = internalPending.get(msg.id);
      if (ip) {
        internalPending.delete(msg.id);
        if (msg.error) ip.reject(msg.error);
        else ip.resolve(msg.result);
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (
        mode === "extension"
        && p.method === "DOM.setFileInputFiles"
        && msg.error
        && /not allowed/i.test(String(msg.error.message ?? ""))
      ) {
        setFileInputViaDataTransfer(p);
        return;
      }
      if (
        mode === "extension"
        && clipboardReadAllowed
        && (
          (p.method === "Runtime.evaluate" && p.params?.expression === "navigator.clipboard.readText()")
          || (p.method === "Runtime.callFunctionOn" && p.params?.arguments?.[0]?.value === "navigator.clipboard.readText()")
        )
        && msg.result?.exceptionDetails
        && /NotAllowedError|Read permission denied/i.test(
          String(msg.result.exceptionDetails.exception?.description ?? msg.result.exceptionDetails.text ?? ""),
        )
      ) {
        const text = readSystemClipboard();
        if (text !== null) {
          sendToClient(clients.get(p.client), { id: p.id, result: { result: { type: "string", value: text } } });
          return;
        }
      }
      if (
        mode === "extension"
        && clipboardWriteAllowed
        && p.method === "Runtime.callFunctionOn"
        && typeof p.params?.functionDeclaration === "string"
        && p.params.functionDeclaration.includes("navigator.clipboard.writeText")
      ) {
        const arg = p.params?.arguments?.[0]?.value;
        const text = typeof arg === "string" ? arg : null;
        const denied = msg.result?.exceptionDetails && /NotAllowedError|Write permission denied/i.test(
          String(msg.result.exceptionDetails.exception?.description ?? msg.result.exceptionDetails.text ?? ""),
        );
        if (denied && text !== null && writeSystemClipboard(text)) {
          sendToClient(clients.get(p.client), { id: p.id, result: { result: { type: "undefined" } } });
          return;
        }
      }
      const sid = msg.result?.sessionId;
      if (typeof sid === "string") owner.set(sid, p.client);
      sendToClient(clients.get(p.client), { ...msg, id: p.id });
      return;
    }

    // Events
    if (msg.method === "Target.attachedToTarget") {
      const child = msg.params?.sessionId;
      const parentOwner = msg.sessionId ? owner.get(msg.sessionId) : undefined;
      if (child && parentOwner !== undefined) owner.set(child, parentOwner);
    }
    const target = msg.sessionId ? owner.get(msg.sessionId) : undefined;
    if (msg.method === "Target.detachedFromTarget" && msg.params?.sessionId) {
      const o = owner.get(msg.params.sessionId);
      owner.delete(msg.params.sessionId);
      if (o !== undefined && !msg.sessionId) return sendToClient(clients.get(o), msg);
    }
    if (target !== undefined) sendToClient(clients.get(target), msg);
    else broadcast(msg);
  };

  const connectRemote = (): Promise<WebSocket> => {
    if (remoteWs && remoteWs.readyState === WebSocket.OPEN) return Promise.resolve(remoteWs);
    if (remoteConnecting) return remoteConnecting;
    const url = remoteEndpoint();
    if (!url) return Promise.reject(new Error("Helium's remote debugging endpoint is off (hb setup --remote, or helium://inspect/#remote-debugging)"));
    remoteConnecting = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => {
        remoteWs = ws;
        remoteConnecting = null;
        log("cdp: connected to Helium remote debugging");
        for (const m of queue.splice(0)) ws.send(m);
        resolve(ws);
      };
      ws.onmessage = (e) => onUpstreamMessage(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString());
      ws.onclose = () => {
        log("cdp: Helium closed the remote debugging connection");
        if (remoteWs === ws) remoteWs = null;
        remoteConnecting = null;
        failAllPending("Helium closed the DevTools connection");
        reject(new Error("closed"));
      };
      ws.onerror = () => {};
    });
    return remoteConnecting;
  };

  const syncPingTimer = () => {
    if (mode !== "extension") return;
    if (clients.size > 0 && bridgeWs && bridgeWs.readyState === 1) {
      if (!pingTimer) {
        pingTimer = setInterval(() => {
          if (bridgeWs && bridgeWs.readyState === 1 && clients.size > 0) {
            try { bridgeWs.send(JSON.stringify({ ping: 1 })); } catch {}
          }
        }, 20000);
        pingTimer.unref?.();
      }
    } else if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const server = Bun.serve<WsData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const host = req.headers.get("host");
      if (host !== `127.0.0.1:${srv.port}` && host !== `localhost:${srv.port}`) return new Response("forbidden", { status: 403 });
      const pathname = new URL(req.url).pathname;
      const origin = req.headers.get("origin");

      if (safeEqual(pathname, wantedClient)) {
        // Only local programs: a browser always sends Origin on a WebSocket, hb's clients never do.
        if (origin !== null) return new Response("forbidden", { status: 403 });
        if (srv.upgrade(req, { data: { role: "client", id: nextClient++ } })) return undefined;
        return new Response("upgrade required", { status: 426 });
      }

      if (mode === "extension" && safeEqual(pathname, wantedBridge)) {
        // Only Helium Bridge's own MV3 extension may attach as the CDP bridge.
        if (origin !== expectedExtOrigin) return new Response("forbidden", { status: 403 });
        if (srv.upgrade(req, { data: { role: "bridge" } })) return undefined;
        return new Response("upgrade required", { status: 426 });
      }

      return new Response("not found", { status: 404 });
    },
    websocket: {
      maxPayloadLength: 256 * 1024 * 1024,
      open(ws) {
        if (ws.data.role === "bridge") {
          const prev = bridgeWs;
          bridgeWs = ws;
          if (prev && prev !== ws) try { prev.close(1000, "replaced"); } catch {}
          log("cdp: extension bridge connected");
          for (const m of queue.splice(0)) ws.send(m);
          syncPingTimer();
          return;
        }
        clients.set(ws.data.id, { ws, id: ws.data.id });
        syncPingTimer();
        if (mode === "extension") {
          if (!upstreamOpen()) opts.wakeBridge?.(bridgeUrl);
        } else {
          connectRemote().catch((e) => { try { ws.close(1011, String(e.message)); } catch {} });
        }
      },
      message(ws, raw) {
        const text = typeof raw === "string" ? raw : Buffer.from(raw).toString();
        if (ws.data.role === "bridge") {
          onUpstreamMessage(text);
          return;
        }
        let msg: any;
        try { msg = JSON.parse(text); } catch { return; }
        if (msg === null || typeof msg !== "object") return;

        if (mode === "extension" && msg.method === "Browser.setDownloadBehavior" && !msg.sessionId) {
          downloadConfig = {
            behavior: String(msg.params?.behavior ?? "default"),
            downloadPath: String(msg.params?.downloadPath ?? ""),
            eventsEnabled: !!msg.params?.eventsEnabled,
          };
          sendToClient(clients.get(ws.data.id), { id: msg.id, result: {} });
          return;
        }

        if (mode === "extension" && msg.method === "Browser.setPermission") {
          const name = msg.params?.permission?.name;
          if (name === "clipboard-read") clipboardReadAllowed = msg.params?.setting === "granted";
          if (name === "clipboard-write") clipboardWriteAllowed = msg.params?.setting === "granted";
        }
        if (mode === "extension" && msg.method === "Browser.grantPermissions" && Array.isArray(msg.params?.permissions)) {
          if (msg.params.permissions.includes("clipboardRead")) clipboardReadAllowed = true;
          if (msg.params.permissions.includes("clipboardWrite")) clipboardWriteAllowed = true;
        }
        if (mode === "extension" && msg.method === "Browser.resetPermissions") {
          clipboardReadAllowed = false;
          clipboardWriteAllowed = false;
        }

        const gid = nextId++;
        pending.set(gid, {
          client: ws.data.id,
          id: msg.id,
          method: msg.method,
          params: (msg.method === "DOM.setFileInputFiles" || msg.method === "Runtime.evaluate" || msg.method === "Runtime.callFunctionOn") ? msg.params : undefined,
          sessionId: msg.sessionId,
        });
        const out = JSON.stringify({ ...msg, id: gid });
        if (sendUpstreamRaw(out)) return;
        if (queue.length >= MAX_QUEUE) {
          pending.delete(gid);
          const errMsg = mode === "extension"
            ? "Helium Bridge extension hasn't connected its CDP relay yet"
            : "Helium hasn't allowed the DevTools connection yet";
          sendToClient(clients.get(ws.data.id), { id: msg.id, error: { code: -32000, message: errMsg } });
          return;
        }
        queue.push(out);
        if (mode === "extension") opts.wakeBridge?.(bridgeUrl);
        else connectRemote().catch(() => {});
      },
      close(ws) {
        if (ws.data.role === "bridge") {
          if (bridgeWs === ws) {
            bridgeWs = null;
            syncPingTimer();
            log("cdp: extension bridge disconnected");
            failAllPending("Helium Bridge closed the CDP connection");
          }
          return;
        }
        clients.delete(ws.data.id);
        syncPingTimer();
        for (const [gid, p] of pending) if (p.client === ws.data.id) pending.delete(gid);
        // Release every session this client attached, so chrome.debugger detaches promptly when idle.
        for (const [sid, o] of owner) {
          if (o !== ws.data.id) continue;
          owner.delete(sid);
          sendUpstreamRaw(JSON.stringify({ id: nextId++, method: "Target.detachFromTarget", params: { sessionId: sid } }));
        }
      },
    },
  });

  const clientUrl = `ws://127.0.0.1:${server.port}/devtools/browser/${clientToken}`;
  const bridgeUrl = `ws://127.0.0.1:${server.port}/bridge/${bridgeToken}`;
  // Private from its first byte: written 0600 under a new name, then moved into place.
  const dir = dirname(cdpPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!WIN) chmodSync(dir, 0o700);
  const tmp = `${cdpPath}.${process.pid}.tmp`;
  try { unlinkSync(tmp); } catch {}
  writeFileSync(tmp, JSON.stringify({ ws: clientUrl, pid: process.pid, mode }) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmp, cdpPath);
  log(`cdp proxy (${mode}) on`, `127.0.0.1:${server.port}`);

  return {
    bridgeUrl,
    mode,
    stop() {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      try { if (JSON.parse(readFileSync(cdpPath, "utf8")).pid === process.pid) unlinkSync(cdpPath); } catch {}
      server.stop(true);
      bridgeWs?.close();
      remoteWs?.close();
    },
  };
}
