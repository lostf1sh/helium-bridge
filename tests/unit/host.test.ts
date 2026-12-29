// The native host, started the way Helium starts it (the extension's origin as an argument, pipes on stdin and
// stdout), with this test playing the extension on one side and hb clients on the other.
import { assertSandboxed } from "./sandbox";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join, dirname } from "node:path";
import { EXT_ID } from "../../src/common";
import { sockPath, tokenFile, WIN } from "../../src/platform";

const root = dirname(dirname(import.meta.dir));
const main = join(root, "src", "main.ts");
const spawnHost = (origin: string) =>
  Bun.spawn([process.execPath, main, origin], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: process.env as any });

type Msg = Record<string, any>;
let host: ReturnType<typeof spawnHost>;
const fromHost: Msg[] = [];            // what the "extension" received
let token = "";

// native messaging framing: 4 bytes of length (little endian), then JSON
function frame(m: Msg) {
  const body = Buffer.from(JSON.stringify(m));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}
const toHost = (m: Msg) => { host.stdin.write(frame(m)); host.stdin.flush(); };

async function playExtension() {
  let buf = Buffer.alloc(0);
  for await (const chunk of host.stdout as any as AsyncIterable<Uint8Array>) {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const len = buf.readUInt32LE(0);
      const m = JSON.parse(buf.subarray(4, 4 + len).toString());
      buf = buf.subarray(4 + len);
      fromHost.push(m);
      if (m.method === "boom") toHost({ id: m.id, error: "it broke" });
      else toHost({ id: m.id, result: { did: m.method, with: m.params } });
    }
  }
}

function hb() {
  const sock: Socket = connect(sockPath());
  const lines: Msg[] = [];
  const waiters: ((m: Msg) => void)[] = [];
  let buf = "";
  sock.setEncoding("utf8").on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      const w = waiters.shift(); w ? w(m) : lines.push(m);
    }
  });
  sock.on("error", () => {});
  const next = (ms = 2000) => new Promise<Msg | null>((r) => {
    const q = lines.shift();
    if (q) return r(q);
    const t = setTimeout(() => r(null), ms);
    waiters.push((m) => { clearTimeout(t); r(m); });
  });
  return { sock, next, send: (m: Msg | string) => sock.write((typeof m === "string" ? m : JSON.stringify(m)) + "\n") };
}

beforeAll(async () => {
  assertSandboxed(tokenFile(), sockPath());
  host = spawnHost(`chrome-extension://${EXT_ID}/`);
  playExtension();
  for (let i = 0; i < 100 && !existsSync(tokenFile()); i++) await Bun.sleep(50);
  token = readFileSync(tokenFile(), "utf8").trim();
  for (let i = 0; i < 100 && !WIN && !existsSync(sockPath()); i++) await Bun.sleep(50);
  await Bun.sleep(100);
});
afterAll(() => { try { host.kill(); } catch {} });

describe("the native host", () => {
  test("keeps its socket and token to the user", () => {
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    if (WIN) return;
    expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(statSync(sockPath()).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(sockPath())).mode & 0o777).toBe(0o700);
  });

  test("relays a request to the extension and the answer back, with the caller's id", async () => {
    const c = hb();
    c.send({ id: "mine", method: "tabs.list", params: { windowId: 3 }, token });
    expect(await c.next()).toEqual({ id: "mine", result: { did: "tabs.list", with: { windowId: 3 } } });
    const seen = fromHost.find((m) => m.method === "tabs.list")!;
    expect(seen.token).toBeUndefined();          // the token stops at the host
    expect(typeof seen.id).toBe("number");
    c.sock.end();
  });

  test("an extension error comes back as an error", async () => {
    const c = hb();
    c.send({ id: 1, method: "boom", token });
    expect(await c.next()).toEqual({ id: 1, error: "it broke" });
    c.sock.end();
  });

  test("keeps a character split across two socket reads", async () => {
    const c = hb();
    const title = "مسقط 🌙";
    const line = Buffer.from(JSON.stringify({ id: 2, method: "echo", params: { title }, token }) + "\n");
    const cut = line.indexOf("🌙") + 2;
    // Wait for a reply on the same socket so the host has read the partial line.
    const ping = Buffer.from(JSON.stringify({ id: 1, method: "ping", token }) + "\n");
    c.sock.write(Buffer.concat([ping, line.subarray(0, cut)]));
    expect((await c.next())?.id).toBe(1);
    c.sock.write(line.subarray(cut));
    expect((await c.next())?.result.with.title).toBe(title);
    c.sock.end();
  });

  test("refuses a request without the token, and one with a wrong token", async () => {
    const c = hb();
    c.send({ id: 1, method: "tabs.list" });
    expect((await c.next())!.error).toContain("not authorized");
    c.send({ id: 2, method: "subscribe", token: "0".repeat(48) });
    expect((await c.next())!.error).toContain("not authorized");
    expect(fromHost.some((m) => m.id === undefined)).toBe(false);
    c.sock.end();
  });

  test("refuses a request Chromium would drop the bridge over, and keeps working", async () => {
    const c = hb();
    c.send({ id: 1, method: "tabs.open", params: { url: "x".repeat(1_100_000) }, token });
    expect((await c.next(5000))!.error).toContain("1 MB");
    c.send({ id: 2, method: "eval", params: { expression: "م".repeat(530_000) }, token });
    expect((await c.next(5000))!.error).toContain("1 MB");
    c.send({ id: 3, method: "ping", token });
    expect(await c.next()).toEqual({ id: 3, result: { did: "ping", with: {} } });
    c.sock.end();
  });

  test("answers junk with an error instead of dying", async () => {
    const c = hb();
    c.send("not json");
    expect((await c.next())!.error).toBe("bad json");
    c.send("[1,2]");
    expect((await c.next())!.error).toBe("bad request");
    c.send({ id: 9, method: "ping", token });
    expect((await c.next())!.id).toBe(9);
    c.sock.end();
  });

  test("events reach subscribers only", async () => {
    const sub = hb(), other = hb();
    sub.send({ id: 0, method: "subscribe", token });
    expect(await sub.next()).toEqual({ id: 0, result: true });
    other.send({ id: 1, method: "ping", token });
    await other.next();
    toHost({ event: "tab.opened", data: { tabId: 5, url: "https://a.test/" }, time: 1 });
    expect(await sub.next()).toEqual({ event: "tab.opened", data: { tabId: 5, url: "https://a.test/" }, time: 1 });
    expect(await other.next(200)).toBeNull();
    sub.sock.end(); other.sock.end();
  });

  test("only runs for hb's own extension", async () => {
    const stranger = spawnHost("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/");
    expect(await stranger.exited).toBe(2);
    expect(existsSync(tokenFile())).toBe(true);   // and didn't touch the running host's files
    expect(readFileSync(tokenFile(), "utf8").trim()).toBe(token);
  });

  test("when Helium closes the pipe it leaves and takes its socket and token with it", async () => {
    host.stdin.end();
    expect(await host.exited).toBe(0);
    expect(existsSync(tokenFile())).toBe(false);
    if (!WIN) expect(existsSync(sockPath())).toBe(false);
  });
});
