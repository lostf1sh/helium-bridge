import "./sandbox";
import { expect, test, describe } from "bun:test";
import { rewriteRule, blockRule } from "../../src/hooks";

// What Chromium does with a declarativeNetRequest regexSubstitution: \0..\9 are the match's groups.
function redirect(rule: ReturnType<typeof rewriteRule>, url: string): string | null {
  const m = new RegExp(rule.condition.regexFilter).exec(url);
  if (!m) return null;
  return rule.action.redirect.regexSubstitution.replace(/\\(\d)/g, (_, d) => m[Number(d)] ?? "");
}

describe("rewrite rules", () => {
  const rule = rewriteRule("https://www.reddit.com/*", "https://old.reddit.com{path}{query}");
  test("keeps path and query", () => {
    expect(redirect(rule, "https://www.reddit.com/r/programming/?sort=top")).toBe("https://old.reddit.com/r/programming/?sort=top");
    expect(redirect(rule, "https://www.reddit.com/")).toBe("https://old.reddit.com/");
  });
  test("leaves other hosts alone, so the target never loops back", () => {
    expect(redirect(rule, "https://old.reddit.com/r/programming/")).toBeNull();
    expect(redirect(rule, "https://www.reddit.com.evil.test/")).toBeNull();
  });
  test("only the top-level page is rewritten", () => {
    expect(rule.condition.resourceTypes).toEqual(["main_frame"]);
  });
  test("every placeholder", () => {
    const all = rewriteRule("*://*.a.test/*", "{scheme}|{host}|{path}|{query}|{hash}|{url}");
    expect(redirect(all, "https://x.a.test/p/q?z=1#h")).toBe("https|x.a.test|/p/q|?z=1|#h|https://x.a.test/p/q?z=1#h");
  });
});

describe("block rules", () => {
  const rule = blockRule("https://*.tiktok.com/*");
  const hit = (u: string) => new RegExp(rule.condition.regexFilter).test(u);
  test("match the site and its subdomains", () => {
    expect(hit("https://www.tiktok.com/@someone")).toBe(true);
    expect(hit("https://tiktok.com/")).toBe(true);
    expect(hit("https://nottiktok.com/")).toBe(false);
  });
  test("name main_frame: without resourceTypes Chromium leaves top-level pages out", () => {
    expect(rule.condition.resourceTypes).toContain("main_frame");
    expect(rule.condition.resourceTypes).toContain("sub_frame");
  });
});
