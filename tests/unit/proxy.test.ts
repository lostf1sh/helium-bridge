// The shared CDP proxy: tests both default extension mode (chrome.debugger relay over private
// loopback WebSocket) and opt-in lazy remote mode (DevToolsActivePort).
import { assertSandboxed } from "./sandbox";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { EXT_ID } from "../../src/common";
import { startCdpProxy, type CdpProxyHandle } from "../../src/cdp-proxy";
import { cdpFile, HELIUM_DATA, STATE_DIR, WIN } from "../../src/platform";

type Msg = Record<string, any>;

function wsClient(target: string, headers?: Record<string, string>) {
  const inbox: Msg[] = [];
  const waiters: ((m: Msg) => void)[] = [];
  const ws = new WebSocket(target, headers ? ({ headers } as any) : undefined);
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); const w = waiters.shift(); w ? w(m) : inbox.push(m); };
  const opened = new Promise<boolean>((r) => { ws.onopen = () => r(true); ws.onerror = () => r(false); ws.onclose = () => r(false); });
  const next = (ms = 1000) => new Promise<Msg | null>((r) => {
    const queued = inbox.shift();
    if (queued) return r(queued);
    const t = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); r(null); }, ms);
    const w = (m: Msg) => { clearTimeout(t); r(m); };
    waiters.push(w);
  });
  return { ws, opened, next, send: (m: Msg) => ws.send(JSON.stringify(m)), quiet: (ms = 150) => next(ms).then((m) => m === null) };
}

describe("extension-mode CDP proxy (default)", () => {
  let proxy: CdpProxyHandle;
  let clientUrl = "";
  let bridgeUrl = "";
  let wakeCalls = 0;
  let sessions = 0;
  const bridgeSaw: Msg[] = [];
  let bridge: ReturnType<typeof wsClient>;

  beforeAll(async () => {
    assertSandboxed(HELIUM_DATA, cdpFile(HELIUM_DATA));
    proxy = startCdpProxy(() => {}, HELIUM_DATA, { wakeBridge: () => { wakeCalls++; } });
    const meta = JSON.parse(readFileSync(cdpFile(HELIUM_DATA), "utf8"));
    expect(meta.mode).toBe("extension");
    clientUrl = meta.ws;
    bridgeUrl = proxy.bridgeUrl;
  });

  afterAll(() => {
    try { bridge?.ws.close(); } catch {}
    proxy?.stop();
  });

  test("its address is private and on loopback", () => {
    expect(new URL(clientUrl).hostname).toBe("127.0.0.1");
    expect(new URL(clientUrl).pathname).toMatch(/^\/devtools\/browser\/[0-9a-f]{36}$/);
    expect(new URL(bridgeUrl).pathname).toMatch(/^\/bridge\/[0-9a-f]{36}$/);
    if (!WIN) expect(statSync(cdpFile(HELIUM_DATA)).mode & 0o777).toBe(0o600);
  });

  test("rejects web pages and foreign extensions on both client and bridge endpoints", async () => {
    const port = new URL(clientUrl).port;
    expect(await wsClient(clientUrl, { Origin: "https://evil.example" }).opened).toBe(false);
    expect(await wsClient(clientUrl, { Host: `evil.example:${port}` }).opened).toBe(false);
    expect(await wsClient(`ws://127.0.0.1:${port}/devtools/browser/${"0".repeat(36)}`).opened).toBe(false);
    expect(await wsClient(`ws://127.0.0.1:${port}/json/version`).opened).toBe(false);

    // Bridge endpoint requires the exact Helium Bridge extension origin + token
    expect(await wsClient(bridgeUrl).opened).toBe(false);
    expect(await wsClient(bridgeUrl, { Origin: "https://evil.example" }).opened).toBe(false);
    expect(await wsClient(bridgeUrl, { Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }).opened).toBe(false);
    expect(await wsClient(`ws://127.0.0.1:${port}/bridge/${"0".repeat(36)}`, { Origin: `chrome-extension://${EXT_ID}` }).opened).toBe(false);
  });

  test("wakes the extension on demand and flushes queued commands when bridge connects", async () => {
    const c = wsClient(clientUrl);
    expect(await c.opened).toBe(true);
    expect(wakeCalls).toBeGreaterThanOrEqual(1);
    c.send({ id: 1, method: "Ping.queued" });

    // Connect fake extension bridge with exact extension Origin
    bridge = wsClient(bridgeUrl, { Origin: `chrome-extension://${EXT_ID}` });
    expect(await bridge.opened).toBe(true);
    bridge.ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      bridgeSaw.push(m);
      if (m.ping) { bridge.send({ pong: 1 }); return; }
      if (m.method === "Target.attachToTarget") bridge.send({ id: m.id, result: { sessionId: `S${++sessions}` } });
      else if (m.method === "DOM.setFileInputFiles") bridge.send({ id: m.id, error: { code: -32000, message: "Not allowed" } });
      else if (m.method === "DOM.resolveNode") bridge.send({ id: m.id, result: { object: { objectId: "OBJ1" } } });
      else if (m.method === "Runtime.callFunctionOn") bridge.send({ id: m.id, result: { result: { type: "boolean", value: true } } });
      else if (m.method === "Runtime.releaseObject") bridge.send({ id: m.id, result: {} });
      else bridge.send({ id: m.id, result: { echo: m.method } });
    };

    expect(await c.next()).toEqual({ id: 1, result: { echo: "Ping.queued" } });
    c.ws.close();
  });

  test("two clients share the extension bridge, sessions isolate events, and close detaches", async () => {
    const a = wsClient(clientUrl), b = wsClient(clientUrl);
    expect(await a.opened).toBe(true);
    expect(await b.opened).toBe(true);

    a.send({ id: 1, method: "A.one" });
    b.send({ id: 1, method: "B.one" });
    expect(await a.next()).toEqual({ id: 1, result: { echo: "A.one" } });
    expect(await b.next()).toEqual({ id: 1, result: { echo: "B.one" } });

    a.send({ id: 7, method: "Target.attachToTarget", params: { targetId: "T", flatten: true } });
    const sid = (await a.next())!.result.sessionId;
    bridge.send({ method: "Page.loadEventFired", sessionId: sid, params: {} });
    expect((await a.next())!.method).toBe("Page.loadEventFired");
    expect(await b.quiet()).toBe(true);

    bridge.send({ method: "Target.attachedToTarget", sessionId: sid, params: { sessionId: "CHILD", targetInfo: {} } });
    expect((await a.next())!.method).toBe("Target.attachedToTarget");
    bridge.send({ method: "Runtime.consoleAPICalled", sessionId: "CHILD", params: {} });
    expect((await a.next())!.method).toBe("Runtime.consoleAPICalled");
    expect(await b.quiet()).toBe(true);

    bridge.send({ method: "Target.targetCreated", params: {} });
    expect((await a.next())!.method).toBe("Target.targetCreated");
    expect((await b.next())!.method).toBe("Target.targetCreated");

    a.ws.close();
    for (let i = 0; i < 50 && !bridgeSaw.some((m) => m.method === "Target.detachFromTarget" && m.params.sessionId === sid); i++) await Bun.sleep(20);
    expect(bridgeSaw.some((m) => m.method === "Target.detachFromTarget" && m.params.sessionId === sid)).toBe(true);
    b.ws.close();
  });

  test("emulates DOM.setFileInputFiles via DataTransfer when chrome.debugger refuses local files", async () => {
    const file = join(STATE_DIR, "upload-test.json");
    writeFileSync(file, '{"ok":true}');
    const c = wsClient(clientUrl);
    await c.opened;
    c.send({ id: 42, method: "DOM.setFileInputFiles", sessionId: "S1", params: { backendNodeId: 9, files: [file] } });
    expect(await c.next()).toEqual({ id: 42, result: {} });
    const call = bridgeSaw.find((m) => m.method === "Runtime.callFunctionOn");
    expect(call).toBeDefined();
    expect(call!.params.objectId).toBe("OBJ1");
    expect(call!.params.arguments[0].value[0].name).toBe("upload-test.json");
    expect(call!.params.arguments[0].value[0].type).toBe("application/json");
    expect(Buffer.from(call!.params.arguments[0].value[0].base64, "base64").toString()).toBe('{"ok":true}');
    c.ws.close();
  });

  test("emulates Browser.setDownloadBehavior allowAndName and emits download events", async () => {
    const src = join(STATE_DIR, "raw-download.txt");
    const destDir = join(STATE_DIR, "dl-out");
    mkdirSync(destDir, { recursive: true });
    writeFileSync(src, "hello download");

    const c = wsClient(clientUrl);
    await c.opened;
    c.send({ id: 10, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: destDir, eventsEnabled: true } });
    expect(await c.next()).toEqual({ id: 10, result: {} });

    bridge.send({ __hbDownload: "created", id: 77, url: "https://example.com/hello.txt", suggestedFilename: "hello.txt" });
    const begin = await c.next();
    expect(begin!.method).toBe("Browser.downloadWillBegin");
    expect(begin!.params.suggestedFilename).toBe("hello.txt");
    const guid = begin!.params.guid;

    bridge.send({ __hbDownload: "done", id: 77, state: "complete", filename: src, totalBytes: 14, bytesReceived: 14 });
    const prog = await c.next();
    expect(prog!.method).toBe("Browser.downloadProgress");
    expect(prog!.params.guid).toBe(guid);
    expect(prog!.params.state).toBe("completed");
    expect(existsSync(join(destDir, guid))).toBe(true);
    expect(readFileSync(join(destDir, guid), "utf8")).toBe("hello download");
    c.ws.close();
  });

  test("junk from a client is dropped without hurting the others", async () => {
    const a = wsClient(clientUrl), b = wsClient(clientUrl);
    await a.opened; await b.opened;
    a.ws.send("not json");
    a.ws.send("[1,2,3]");
    b.send({ id: 3, method: "Still.here" });
    expect(await b.next()).toEqual({ id: 3, result: { echo: "Still.here" } });
    a.ws.close(); b.ws.close();
  });
});

describe("remote-mode CDP proxy (opt-in lazy fallback)", () => {
  const remoteDir = join(STATE_DIR, "remote-profile");
  let upstreamSockets: ServerWebSocket<unknown>[] = [];
  let proxy: CdpProxyHandle;
  let url = "";

  const helium = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      open(ws) { upstreamSockets.push(ws); },
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        ws.send(JSON.stringify({ id: m.id, result: { echo: m.method } }));
      },
    },
  });

  beforeAll(() => {
    mkdirSync(remoteDir, { recursive: true });
    writeFileSync(join(remoteDir, "DevToolsActivePort"), `${helium.port}\n/devtools/browser/fake`);
    proxy = startCdpProxy(() => {}, remoteDir, { mode: "remote" });
    const meta = JSON.parse(readFileSync(cdpFile(remoteDir), "utf8"));
    expect(meta.mode).toBe("remote");
    url = meta.ws;
  });

  afterAll(() => { proxy?.stop(); helium.stop(true); });

  test("does not connect to Helium at startup; connects lazily on first client", async () => {
    await Bun.sleep(100);
    expect(upstreamSockets.length).toBe(0);

    const c = wsClient(url);
    expect(await c.opened).toBe(true);
    c.send({ id: 1, method: "Lazy.check" });
    expect(await c.next()).toEqual({ id: 1, result: { echo: "Lazy.check" } });
    expect(upstreamSockets.length).toBe(1);
    c.ws.close();
  });
});
