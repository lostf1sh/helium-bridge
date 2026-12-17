import "./sandbox";
import { expect, test, describe } from "bun:test";
import { parseMeta } from "../../src/scripts";
import { HbError } from "../../src/common";

const script = (lines: string[]) => `// ==UserScript==\n${lines.map((l) => `// ${l}`).join("\n")}\n// ==/UserScript==\nconsole.log(1);\n`;

describe("userscript headers", () => {
  test("reads the keys hb uses", () => {
    const m = parseMeta(script([
      "@name         My script", "@namespace    me", "@version      1.2.3",
      "@match        https://a.test/*", "@match        https://b.test/*", "@exclude-match https://a.test/private/*",
      "@include      https://c.test/*", "@exclude      *://*/admin*",
      "@run-at       document-start", "@inject-into  content", "@noframes", "@grant        none",
    ]));
    expect(m.name).toBe("My script");
    expect(m.namespace).toBe("me");
    expect(m.version).toBe("1.2.3");
    expect(m.match).toEqual(["https://a.test/*", "https://b.test/*"]);
    expect(m.excludeMatch).toEqual(["https://a.test/private/*"]);
    expect(m.include).toEqual(["https://c.test/*"]);
    expect(m.exclude).toEqual(["*://*/admin*"]);
    expect(m.runAt).toBe("document-start");
    expect(m.injectInto).toBe("content");
    expect(m.noframes).toBe(true);
    expect(m.warnings).toEqual([]);
  });
  test("defaults", () => {
    const m = parseMeta(script(["@name x", "@match https://a.test/*"]));
    expect(m.runAt).toBe("document-end");
    expect(m.injectInto).toBe("page");
    expect(m.noframes).toBe(false);
  });
  test("warns about what it ignores instead of pretending", () => {
    const m = parseMeta(script(["@name x", "@match https://a.test/*", "@grant GM_xmlhttpRequest", "@require https://cdn.test/lib.js"]));
    expect(m.warnings.length).toBe(2);
    expect(m.warnings[0]).toContain("GM_xmlhttpRequest");
  });
  test("refuses a script with no header, name or pages", () => {
    expect(() => parseMeta("console.log(1)")).toThrow(HbError);
    expect(() => parseMeta(script(["@match https://a.test/*"]))).toThrow("@name");
    expect(() => parseMeta(script(["@name x"]))).toThrow("@match");
  });
});
