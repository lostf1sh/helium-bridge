// hb scripts: userscripts (a .user.js from Violentmonkey/Tampermonkey works as is; .ts is bundled by Bun).
// Built files go to extension/userscripts/, registered with chrome.scripting.registerContentScripts,
// so no "Allow user scripts" switch is needed. No GM_* APIs.

import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { EXT_DIR, STATE_DIR, HbError, request, print, takeFlag } from "./common";

const REG = join(STATE_DIR, "scripts.json");
const OUT_DIR = join(EXT_DIR, "userscripts");

type Meta = {
  name: string; namespace?: string; version?: string; description?: string;
  match: string[]; excludeMatch: string[]; include: string[]; exclude: string[];
  runAt: string; injectInto: string; noframes: boolean; warnings: string[];
};
type Entry = {
  id: string; name: string; source: string; file: string; version?: string; matches: string[];
  excludeMatches: string[]; runAt: string; world: string; allFrames: boolean; installed: string;
};

export function parseMeta(src: string): Meta {
  const block = /\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/.exec(src);
  if (!block) throw new HbError("no // ==UserScript== block");
  const m: Meta = { name: "", match: [], excludeMatch: [], include: [], exclude: [], runAt: "document-end", injectInto: "page", noframes: false, warnings: [] };
  for (const line of block[1].split("\n")) {
    const r = /^\s*\/\/\s*@(\S+)(?:\s+(.*))?$/.exec(line);
    if (!r) continue;
    const [, key, val = ""] = r;
    const v = val.trim();
    switch (key) {
      case "name": m.name = v; break;
      case "namespace": m.namespace = v; break;
      case "version": m.version = v; break;
      case "description": m.description = v; break;
      case "match": m.match.push(v); break;
      case "exclude-match": m.excludeMatch.push(v); break;
      case "include": m.include.push(v); break;
      case "exclude": m.exclude.push(v); break;
      case "run-at": m.runAt = v; break;
      case "inject-into": m.injectInto = v; break;
      case "noframes": m.noframes = true; break;
      case "grant": if (v !== "none") m.warnings.push(`@grant ${v} ignored: no GM_* APIs`); break;
      case "require": case "resource": m.warnings.push(`@${key} ignored`); break;
    }
  }
  if (!m.name) throw new HbError("@name is missing");
  if (!m.match.length && !m.include.length) throw new HbError("needs @match or @include");
  return m;
}

// glob over the whole URL: * any run, ? zero or one char
const globRegex = (g: string) =>
  "^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".?") + "$";

async function build(file: string): Promise<{ code: string; meta: Meta }> {
  const src = readFileSync(file, "utf8");
  const meta = parseMeta(src);
  let code = src;
  if (/\.(ts|mts|tsx)$/.test(file) || /^\s*import\s/m.test(src)) {
    const r = await Bun.build({ entrypoints: [file], target: "browser", format: "iife" as any, minify: false });
    if (!r.success) throw new HbError("build failed:\n" + r.logs.map(String).join("\n"));
    code = await r.outputs[0].text();
  }
  const guards: string[] = [];
  if (meta.noframes) guards.push("if (window.top !== window) return;");
  if (meta.include.length)
    guards.push(`if (![${meta.include.map((g) => `/${globRegex(g).replace(/\//g, "\\/")}/`).join(",")}].some(r => r.test(location.href))) return;`);
  if (meta.exclude.length)
    guards.push(`if ([${meta.exclude.map((g) => `/${globRegex(g).replace(/\//g, "\\/")}/`).join(",")}].some(r => r.test(location.href))) return;`);
  const wrapped = `// ${meta.name}: installed by hb\n(() => {\n${guards.join("\n")}\n${code}\n})();\n`;
  return { code: wrapped, meta };
}

const load = (): Entry[] => (existsSync(REG) ? JSON.parse(readFileSync(REG, "utf8")) : []);
const save = (e: Entry[]) => { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(REG, JSON.stringify(e, null, 2)); };

async function sync(entries: Entry[]) {
  return request("scripts.sync", {
    scripts: entries.map((e) => ({
      id: e.id, file: `userscripts/${e.id}.js`, matches: e.matches, excludeMatches: e.excludeMatches,
      runAt: e.runAt, world: e.world, allFrames: e.allFrames,
    })),
  });
}

const runAtMap: Record<string, string> = { "document-start": "document_start", "document-end": "document_end", "document-idle": "document_idle" };

async function install(file: string) {
  const path = resolve(file);
  const { code, meta } = await build(path);
  const id = "us_" + createHash("sha256").update((meta.namespace ?? "") + "\0" + meta.name).digest("hex").slice(0, 16);
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, `${id}.js`), code);
  const entry: Entry = {
    id, name: meta.name, source: path, file: `${id}.js`, version: meta.version,
    matches: meta.include.length ? ["<all_urls>", ...meta.match] : meta.match,
    excludeMatches: meta.excludeMatch,
    runAt: runAtMap[meta.runAt] ?? "document_end",
    world: meta.injectInto === "content" ? "ISOLATED" : "MAIN",
    allFrames: !meta.noframes, installed: new Date().toISOString(),
  };
  if (meta.include.length && meta.match.length) entry.matches = ["<all_urls>"];
  const all = load().filter((e) => e.id !== id);
  all.push(entry);
  save(all);
  await sync(all);
  for (const w of meta.warnings) console.error("warning:", w);
  console.log(`installed ${meta.name} (${id})`);
}

async function uninstall(nameOrId: string) {
  const all = load();
  const hit = all.filter((e) => e.id === nameOrId || e.name === nameOrId);
  if (!hit.length) throw new HbError(`no installed script named ${nameOrId}`);
  const rest = all.filter((e) => !hit.includes(e));
  save(rest);
  for (const e of hit) try { unlinkSync(join(OUT_DIR, e.file)); } catch {}
  await sync(rest);
  console.log(`uninstalled ${hit.map((e) => e.name).join(", ")}`);
}

async function test(file: string, url: string) {
  const { code, meta } = await build(resolve(file));
  mkdirSync(OUT_DIR, { recursive: true });
  const testFile = "_test.js";
  // The file's last expression is what executeScript answers.
  writeFileSync(join(OUT_DIR, testFile),
    `(() => { try { ${code}; return "ok"; } catch (e) { return "error: " + (e && e.stack || e); } })();`);
  const tab = await request("tabs.open", { url, active: false });
  try {
    for (let i = 0; i < 60; i++) {
      const t = await request("tabs.get", { tab: tab.id });
      if (t.status === "complete") break;
      await Bun.sleep(250);
    }
    const r = await request("scripts.inject", { tab: tab.id, file: `userscripts/${testFile}`, world: meta.injectInto === "content" ? "ISOLATED" : "MAIN" });
    console.log(`${meta.name} on ${url}: injected`, r.injected ? "✓" : "✗");
    for (const w of meta.warnings) console.error("warning:", w);
  } finally {
    await request("tabs.close", { tab: tab.id }).catch(() => {});
    try { unlinkSync(join(OUT_DIR, testFile)); } catch {}
  }
}

const TEMPLATE = (name: string) => `// ==UserScript==
// @name         ${name}
// @version      0.1.0
// @description
// @match        https://example.com/*
// @run-at       document-end
// @grant        none
// ==/UserScript==

console.log("${name} running on", location.href);
`;

export async function scripts(args: string[]) {
  const sub = args.shift();
  switch (sub) {
    case "new": {
      const name = args[0] ?? (() => { throw new HbError("hb scripts new NAME"); })();
      const f = `${name}.user.ts`;
      if (existsSync(f)) throw new HbError(`${f} exists`);
      writeFileSync(f, TEMPLATE(name));
      return console.log(f);
    }
    case "install": return install(args[0] ?? (() => { throw new HbError("hb scripts install FILE"); })());
    case "uninstall": return uninstall(args[0] ?? (() => { throw new HbError("hb scripts uninstall NAME"); })());
    case "test": {
      const [file, url] = args;
      if (!file || !url) throw new HbError("hb scripts test FILE URL");
      return test(file, url);
    }
    case "sync": return print(await sync(load()));
    case "list": case undefined: {
      const json = takeFlag(args, "--json");
      const all = load();
      if (json) return print(all);
      if (!all.length) return console.log("no scripts installed");
      for (const e of all) console.log(`${e.name}\t${e.version ?? ""}\t${e.matches.join(" ")}\t${e.source}`);
      return;
    }
    case "rebuild": {
      for (const e of load()) if (existsSync(e.source)) await install(e.source);
      return;
    }
    default:
      throw new HbError("hb scripts new|install|uninstall|test|list|rebuild");
  }
}
