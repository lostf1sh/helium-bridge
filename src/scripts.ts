// hb scripts: userscripts (a .user.js from Violentmonkey/Tampermonkey works as is; .ts is bundled by Bun).
// Built scripts are kept in hb's state folder and copied into the extension's userscripts/ folder (repo folder
// for an unpacked extension, profile Extensions folder for a packaged install), where chrome.scripting picks
// them up as content scripts. No chrome.userScripts permission or "Allow user scripts" toggle is needed.
// No GM_* APIs.

import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { EXT_DIR, EXT_ID, HELIUM_DATA, STATE_DIR, HbError, request, print, takeFlag } from "./common";

const REG = join(STATE_DIR, "scripts.json");
const STORE = join(STATE_DIR, "userscripts");      // every built script
const MAX_CODE = 900 * 1024;                        // legacy chrome.userScripts message limit

export function extensionRoots(dataDir = HELIUM_DATA, repoExtDir = EXT_DIR): string[] {
  const roots = new Set<string>();
  let profiles: string[] = [];
  try {
    profiles = readdirSync(dataDir).filter((d) => d === "Default" || d.startsWith("Profile "));
  } catch {}
  for (const prof of profiles) {
    for (const prefs of ["Secure Preferences", "Preferences"]) {
      try {
        const j = JSON.parse(readFileSync(join(dataDir, prof, prefs), "utf8"));
        const p = j?.extensions?.settings?.[EXT_ID]?.path;
        if (!p) continue;
        const dir = isAbsolute(p) ? p : join(dataDir, prof, "Extensions", p);
        if (existsSync(join(dir, "manifest.json"))) roots.add(dir);
      } catch {}
    }
    const base = join(dataDir, prof, "Extensions", EXT_ID);
    try {
      for (const v of readdirSync(base)) {
        const dir = join(base, v);
        if (existsSync(join(dir, "manifest.json"))) roots.add(dir);
      }
    } catch {}
  }
  if (existsSync(join(repoExtDir, "manifest.json"))) roots.add(repoExtDir);
  return [...roots];
}

export function writeUserscriptFile(file: string, code: string, roots = extensionRoots()): string[] {
  if (!/^[A-Za-z0-9_]+\.js$/.test(file)) throw new HbError(`bad userscript file: ${file}`);
  if (!roots.length) throw new HbError("Helium Bridge extension folder isn't installed: run hb setup and open Helium once");
  const written: string[] = [];
  for (const root of roots) {
    const dir = join(root, "userscripts");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), code);
    written.push(join(dir, file));
  }
  return written;
}

function removeUserscriptFile(file: string, roots = extensionRoots()) {
  for (const root of roots) try { unlinkSync(join(root, "userscripts", file)); } catch {}
}

// After an extension update (new profile Extensions/<id>/<version>_0 folder) put already-installed
// userscript files back where chrome.scripting can load them.
export function restoreUserscriptFiles(dataDir = HELIUM_DATA): number {
  const entries = load();
  if (!entries.length) return 0;
  const roots = extensionRoots(dataDir);
  if (!roots.length) return 0;
  let copied = 0;
  for (const e of entries) {
    const built = join(STORE, e.file);
    if (!existsSync(built)) continue;
    writeUserscriptFile(e.file, readFileSync(built, "utf8"), roots);
    copied++;
  }
  return copied;
}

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
  const { mode } = await request("scripts.mode");
  await request("scripts.clear");
  const roots = mode === "files" ? extensionRoots() : [];
  for (const e of entries) {
    const built = join(STORE, e.file);
    if (!existsSync(built)) { console.error(`warning: ${e.name} has no built file, run hb scripts rebuild`); continue; }
    const code = readFileSync(built, "utf8");
    if (mode === "files") {
      writeUserscriptFile(e.file, code, roots);
    } else if (code.length > MAX_CODE) {
      console.error(`warning: ${e.name} is over ${MAX_CODE / 1024} KB built, skipped`);
      continue;
    }
    await request("scripts.add", {
      id: e.id, file: `userscripts/${e.file}`, code: mode === "files" ? undefined : code,
      matches: e.matches, excludeMatches: e.excludeMatches, runAt: e.runAt, world: e.world, allFrames: e.allFrames,
    });
  }
  return { mode, scripts: entries.length };
}

const runAtMap: Record<string, string> = { "document-start": "document_start", "document-end": "document_end", "document-idle": "document_idle" };

async function install(file: string) {
  const path = resolve(file);
  const { code, meta } = await build(path);
  const id = "us_" + createHash("sha256").update((meta.namespace ?? "") + "\0" + meta.name).digest("hex").slice(0, 16);
  mkdirSync(STORE, { recursive: true });
  writeFileSync(join(STORE, `${id}.js`), code);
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
  for (const e of hit) {
    try { unlinkSync(join(STORE, e.file)); } catch {}
    removeUserscriptFile(e.file);
  }
  await sync(rest);
  console.log(`uninstalled ${hit.map((e) => e.name).join(", ")}`);
}

async function test(file: string, url: string) {
  const { code, meta } = await build(resolve(file));
  // What executeScript answers is the code's last expression.
  const probe = `(() => { try { ${code}; return "ok"; } catch (e) { return "error: " + (e && e.stack || e); } })();`;
  const { mode } = await request("scripts.mode");
  const testFile = "_test.js";
  if (mode === "files") writeUserscriptFile(testFile, probe);
  const tab = await request("tabs.open", { url, active: false });
  try {
    for (let i = 0; i < 60; i++) {
      const t = await request("tabs.get", { tab: tab.id });
      if (t.status === "complete") break;
      await Bun.sleep(250);
    }
    const r = await request("scripts.inject", {
      tab: tab.id, file: `userscripts/${testFile}`, code: mode === "files" ? undefined : probe,
      world: meta.injectInto === "content" ? "ISOLATED" : "MAIN",
    });
    console.log(`${meta.name} on ${url}: injected`, r.injected ? "✓" : "✗");
    for (const w of meta.warnings) console.error("warning:", w);
  } finally {
    await request("tabs.close", { tab: tab.id }).catch(() => {});
    removeUserscriptFile(testFile);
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
