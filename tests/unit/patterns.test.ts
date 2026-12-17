import "./sandbox";
import { describe, expect, test } from "bun:test";
import { matchPatternRegex, urlMatches, stripUrl, parseParams, HbError } from "../../src/common";

describe("match patterns", () => {
  test("host wildcard covers the domain and its subdomains, nothing else", () => {
    const p = ["https://*.example.com/*"];
    expect(urlMatches("https://example.com/", p)).toBe(true);
    expect(urlMatches("https://www.example.com/a/b?c=1", p)).toBe(true);
    expect(urlMatches("https://evilexample.com/", p)).toBe(false);
    expect(urlMatches("https://example.com.evil.net/", p)).toBe(false);
    expect(urlMatches("http://example.com/", p)).toBe(false);
  });
  test("scheme wildcard is http and https only", () => {
    expect(urlMatches("http://a.test/x", ["*://a.test/*"])).toBe(true);
    expect(urlMatches("https://a.test/x", ["*://a.test/*"])).toBe(true);
    expect(urlMatches("ftp://a.test/x", ["*://a.test/*"])).toBe(false);
  });
  test("path globs, with dots taken literally", () => {
    expect(urlMatches("https://a.test/docs/v1/index.html", ["https://a.test/docs/*/index.html"])).toBe(true);
    expect(urlMatches("https://a.test/docs/v1/indexXhtml", ["https://a.test/docs/*/index.html"])).toBe(false);
  });
  test("a port is allowed on a host pattern", () => {
    expect(urlMatches("http://localhost:8080/x", ["http://localhost/*"])).toBe(true);
  });
  test("<all_urls>", () => {
    expect(urlMatches("https://anything.test/x", ["<all_urls>"])).toBe(true);
    expect(urlMatches("chrome://extensions", ["<all_urls>"])).toBe(false);
  });
  test("no patterns matches everything; patterns never match a missing url", () => {
    expect(urlMatches(undefined, [])).toBe(true);
    expect(urlMatches(undefined, ["<all_urls>"])).toBe(false);
  });
  test("a bad pattern is refused, not guessed at", () => {
    expect(() => matchPatternRegex("example.com")).toThrow(HbError);
    expect(() => matchPatternRegex("https://exa*mple.com/")).toThrow(HbError);
  });
});

test("stripUrl drops query and fragment", () => {
  expect(stripUrl("https://a.test/p?token=secret#frag")).toBe("https://a.test/p");
  expect(stripUrl("https://a.test/p")).toBe("https://a.test/p");
  expect(stripUrl(undefined)).toBeUndefined();
});

describe("parseParams", () => {
  test("key=value pairs, values as JSON when they parse", () => {
    expect(parseParams(["tab=12", "active=false", "url=https://a.test/?a=b", 'tabs=[1,2]'])).toEqual({
      tab: 12, active: false, url: "https://a.test/?a=b", tabs: [1, 2],
    });
  });
  test("one JSON object", () => {
    expect(parseParams(['{"a":{"b":1}}'])).toEqual({ a: { b: 1 } });
  });
  test("a bare word is an error", () => {
    expect(() => parseParams(["nope"])).toThrow(HbError);
  });
});
