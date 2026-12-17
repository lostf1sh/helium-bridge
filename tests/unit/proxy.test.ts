// The shared DevTools connection: several clients over one upstream, each seeing only its own answers and
// sessions, and nothing a web page could send getting in. "Helium" here is a small WebSocket server.
import { assertSandboxed } from "./sandbox";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { startCdpProxy } from "../../src/cdp-proxy";
import { cdpFile, HELIUM_DATA, WIN } from "../../src/platform";

type Msg = Record<string, any>;
const upstreamSaw: Msg[] = [];
let upstreamSockets: ServerWebSocket<unknown>[] = [];
let sessions = 0;

const helium = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
  websocket: {
    open(ws) { upstreamSockets.push(ws); },
    message(ws, raw) {
      const m = JSON.parse(String(raw));
      upstreamSaw.push(m);
      if (m.method === "Target.attachToTarget") ws.send(JSON.stringify({ id: m.id, result: { sessionId: `S${++sessions}` } }));
      else ws.send(JSON.stringify({ id: m.id, result: { echo: m.method } }));
    },
  },
});
const emit = (m: Msg) => upstreamSockets[0].send(JSON.stringify(m));

let proxy: { stop(): void } | undefined;
let url = "";

function client(target = url, headers?: Record<string, string>) {
  const inbox: Msg[] = [];
  const waiters: ((m: Msg) => void)[] = [];
  const ws = new WebSocket(target, headers ? ({ headers } as any) : undefined);
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); const w = waiters.shift(); w ? w(m) : inbox.push(m); };
  const opened = new Promise<boolean>((r) => { ws.onopen = () => r(true); ws.onerror = () => r(false); ws.onclose = () => r(false); });
  const next = (ms = 1000) => new Promise<Msg | null>((r) => {
    const queued = inbox.shift();
    if (queued) return r(queued);
    const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); r(null); }, ms);
    const w = (m: Msg) => { clearTimeout(t); r(m); };
    waiters.push(w);
  });
  return { ws, opened, next, send: (m: Msg) => ws.send(JSON.stringify(m)), quiet: (ms = 150) => next(ms).then((m) => m === null) };
}

beforeAll(async () => {
  assertSandboxed(HELIUM_DATA, cdpFile(HELIUM_DATA));
  writeFileSync(join(HELIUM_DATA, "DevToolsActivePort"), `${helium.port}\n/devtools/browser/fake`);
  proxy = startCdpProxy(() => {}, HELIUM_DATA);
  url = JSON.parse(readFileSync(cdpFile(HELIUM_DATA), "utf8")).ws;
  for (let i = 0; i < 50 && upstreamSockets.length === 0; i++) await Bun.sleep(20);
});
afterAll(() => { proxy?.stop(); helium.stop(true); });

describe("the shared DevTools connection", () => {
  test("its address is private and on loopback", () => {
    expect(new URL(url).hostname).toBe("127.0.0.1");
    expect(new URL(url).pathname).toMatch(/^\/devtools\/browser\/[0-9a-f]{36}$/);
    if (!WIN) expect(statSync(cdpFile(HELIUM_DATA)).mode & 0o777).toBe(0o600);
  });

  test("two clients share one upstream connection and each gets its own answers", async () => {
    const a = client(), b = client();
    expect(await a.opened).toBe(true);
    expect(await b.opened).toBe(true);
    a.send({ id: 1, method: "A.one" });
    b.send({ id: 1, method: "B.one" });
    expect(await a.next()).toEqual({ id: 1, result: { echo: "A.one" } });
    expect(await b.next()).toEqual({ id: 1, result: { echo: "B.one" } });
    expect(upstreamSockets.length).toBe(1);
    const ids = upstreamSaw.filter((m) => m.method === "A.one" || m.method === "B.one").map((m) => m.id);
    expect(new Set(ids).size).toBe(2);
    a.ws.close(); b.ws.close();
  });

  test("a session's events go only to the client that attached it; browser events go to all", async () => {
    const a = client(), b = client();
    await a.opened; await b.opened;
    a.send({ id: 7, method: "Target.attachToTarget", params: { targetId: "T", flatten: true } });
    const sid = (await a.next())!.result.sessionId;
    emit({ method: "Page.loadEventFired", sessionId: sid, params: {} });
    expect((await a.next())!.method).toBe("Page.loadEventFired");
    expect(await b.quiet()).toBe(true);

    emit({ method: "Target.attachedToTarget", sessionId: sid, params: { sessionId: "CHILD", targetInfo: {} } });
    expect((await a.next())!.method).toBe("Target.attachedToTarget");
    emit({ method: "Runtime.consoleAPICalled", sessionId: "CHILD", params: {} });
    expect((await a.next())!.method).toBe("Runtime.consoleAPICalled");
    expect(await b.quiet()).toBe(true);

    emit({ method: "Target.targetCreated", params: {} });
    expect((await a.next())!.method).toBe("Target.targetCreated");
    expect((await b.next())!.method).toBe("Target.targetCreated");

    // leaving lets go of what the client attached, as closing its own connection would have
    a.ws.close();
    for (let i = 0; i < 50 && !upstreamSaw.some((m) => m.method === "Target.detachFromTarget" && m.params.sessionId === sid); i++) await Bun.sleep(20);
    expect(upstreamSaw.some((m) => m.method === "Target.detachFromTarget" && m.params.sessionId === sid)).toBe(true);
    b.ws.close();
  });

  test("a web page can't get in: Origin, a foreign Host and a wrong token are all refused", async () => {
    const port = new URL(url).port;
    expect(await client(url, { Origin: "https://evil.example" }).opened).toBe(false);
    expect(await client(url, { Host: `evil.example:${port}` }).opened).toBe(false);
    expect(await client(`ws://127.0.0.1:${port}/devtools/browser/${"0".repeat(36)}`).opened).toBe(false);
    expect(await client(`ws://127.0.0.1:${port}/json/version`).opened).toBe(false);
  });

  test("junk from a client is dropped without hurting the others", async () => {
    const a = client(), b = client();
    await a.opened; await b.opened;
    a.ws.send("not json");
    a.ws.send("[1,2,3]");
    b.send({ id: 3, method: "Still.here" });
    expect(await b.next()).toEqual({ id: 3, result: { echo: "Still.here" } });
    a.ws.close(); b.ws.close();
  });
});
