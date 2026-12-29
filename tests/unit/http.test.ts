import "./sandbox";
import { describe, expect, test } from "bun:test";
import { run } from "../../vendor/browse-core/src/browse/read/fetch";
import { type HopGuard, UnsafeAddress } from "../../vendor/browse-core/src/browse/read/netguard";

const html = () => new Response("<h1>Original</h1>", { headers: { "Content-Type": "text/html" } });
const md = () => new Response("# Markdown", { headers: { "Content-Type": "text/markdown" } });

function site(reply: (url: string) => Response) {
  const urls: string[] = [];
  const guard: HopGuard = {
    async check(url) { return { url, address: "127.0.0.1" }; },
    async request({ url }) { urls.push(url); return reply(url); },
  };
  return { urls, read: (url: string, options = {}) => run(url, { http: true, ...options }, {}, guard) };
}

describe("read --http", () => {
  test("looks for Markdown on the same site, including at the root", async () => {
    for (const [url, sibling] of [
      ["https://site.test/", "https://site.test/index.md"],
      ["http://localhost:8080/", "http://localhost:8080/index.md"],
      ["https://site.test/docs/#start", "https://site.test/docs.md"],
    ]) {
      const { read, urls } = site((at) => at === sibling ? md() : html());
      expect((await read(url)).text).toBe("# Markdown");
      expect(urls).toEqual([url, sibling]);
    }
  });

  test("a query can change the page", async () => {
    const url = "https://site.test/search?q=red";
    const { read, urls } = site((at) => at === url ? html() : md());
    expect((await read(url)).text).toBe("# Original");
    expect(urls).toEqual([url]);
  });

  test("a failed .md or llms.txt lookup doesn't lose the page", async () => {
    const url = "https://site.test/post";
    const { read } = site((at) => {
      if (at === url) return html();
      throw new Error("connection reset");
    });
    expect((await read(url)).text).toBe("# Original");
    await expect(read(url, { require_md: true })).rejects.toThrow("didn't answer with text/markdown");
    await expect(read(url, { llms: "index" })).rejects.toThrow("connection reset");
    await expect(read("https://site.test/missing")).rejects.toThrow("connection reset");
  });

  test("uses the final page after a redirect and leaves raw reads alone", async () => {
    const start = "https://old.test/page";
    const home = "https://new.test/";
    const { read, urls } = site((at) => {
      if (at === start) return Response.redirect(home);
      if (at === home) return html();
      if (at === `${home}index.md`) return new Response(null, { status: 404 });
      throw new Error("connection reset");
    });
    expect((await read(start)).text).toBe("# Original");
    expect(urls).toEqual([start, home, `${home}index.md`, `${home}llms.txt`]);
    urls.length = 0;
    expect((await read(start, { raw: true })).text).toBe("<h1>Original</h1>");
    expect(urls).toEqual([start, home]);
  });

  test("still respects an address refusal on the Markdown request", async () => {
    const url = "https://site.test/post";
    const { read } = site((at) => {
      if (at === url) return html();
      throw new UnsafeAddress(at);
    });
    await expect(read(url)).rejects.toBeInstanceOf(UnsafeAddress);
  });
});
