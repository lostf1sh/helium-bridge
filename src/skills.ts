// hb skills: the agent skill that teaches coding agents to use hb, built into the binary,
// installed into every agent found on this Mac.

import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, lstatSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { HbError, takeFlag, takeOpts } from "./common";

import SKILL from "../skills/helium/SKILL.md" with { type: "text" };
import SCRIPT from "../skills/helium/references/script.md" with { type: "text" };
import COMMANDS from "../skills/helium/references/commands.md" with { type: "text" };
import FLOWS from "../skills/helium/references/flows.md" with { type: "text" };

const NAME = "helium";
const MARKER = ".hb-skill.json";
const FILES: Record<string, string> = {
  "SKILL.md": SKILL,
  "references/script.md": SCRIPT,
  "references/commands.md": COMMANDS,
  "references/flows.md": FLOWS,
};
const packHash = () =>
  createHash("sha256").update(Object.entries(FILES).map(([k, v]) => `${k}\0${v}`).join("\0")).digest("hex").slice(0, 16);

// Where each agent reads user skills, and the folder whose presence means it's installed.
const AGENTS: { id: string; label: string; skills: string; detect: string }[] = [
  { id: "claude-code", label: "Claude Code", skills: ".claude/skills", detect: ".claude" },
  { id: "codex", label: "Codex (and agents reading ~/.agents)", skills: ".agents/skills", detect: ".codex" },
  { id: "cursor", label: "Cursor", skills: ".cursor/skills", detect: ".cursor" },
  { id: "opencode", label: "OpenCode", skills: ".config/opencode/skills", detect: ".config/opencode" },
];

const home = () => homedir();
const folderOf = (a: (typeof AGENTS)[number]) => join(home(), a.skills, NAME);
const found = (a: (typeof AGENTS)[number]) => existsSync(join(home(), a.detect));

type State = "missing" | "current" | "stale" | "edited" | "foreign";

function hashOnDisk(folder: string): string {
  return createHash("sha256").update(Object.keys(FILES).map((k) => {
    const f = join(folder, k);
    return `${k}\0${existsSync(f) ? readFileSync(f, "utf8") : ""}`;
  }).join("\0")).digest("hex").slice(0, 16);
}

function stateOf(folder: string): State {
  let st;
  try { st = lstatSync(folder); } catch { return "missing"; }
  if (st.isSymbolicLink() || !existsSync(join(folder, MARKER))) return "foreign";
  const m = JSON.parse(readFileSync(join(folder, MARKER), "utf8"));
  if (hashOnDisk(folder) !== m.hash) return "edited";
  return m.hash === packHash() ? "current" : "stale";
}

function write(folder: string) {
  rmSync(folder, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(FILES)) {
    const f = join(folder, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
  }
  writeFileSync(join(folder, MARKER), JSON.stringify({ name: NAME, hash: packHash(), installed: new Date().toISOString() }, null, 2) + "\n");
}

function pick(args: string[]) {
  const ids = takeOpts(args, "--agent");
  for (const id of ids) if (!AGENTS.some((a) => a.id === id)) throw new HbError(`unknown agent ${id} (${AGENTS.map((a) => a.id).join(", ")})`);
  return ids.length ? AGENTS.filter((a) => ids.includes(a.id)) : AGENTS.filter(found);
}

export function installSkills(args: string[], quiet = false) {
  const force = takeFlag(args, "--force");
  takeFlag(args, "--auto");
  const agents = pick(args);
  if (!agents.length) return void (!quiet && console.log("no coding agents found (looked for ~/.claude, ~/.codex, ~/.cursor, ~/.config/opencode)"));
  for (const a of agents) {
    const folder = folderOf(a);
    const st = stateOf(folder);
    if ((st === "foreign" || st === "edited") && !force) {
      console.log(`• ${a.label}: ${folder} is ${st === "edited" ? "edited by hand" : "not hb's"}, left alone (--force replaces it)`);
      continue;
    }
    if (st === "current") { if (!quiet) console.log(`• ${a.label}: up to date`); continue; }
    write(folder);
    console.log(`• ${a.label}: ${st === "missing" ? "installed" : "updated"} ${folder}`);
  }
}

export async function skills(args: string[]) {
  const sub = args.shift();
  switch (sub) {
    case "install": return installSkills(args);
    case "uninstall": {
      const agents = args.includes("--agent") ? pick(args) : AGENTS;
      for (const a of agents) {
        const folder = folderOf(a);
        if (stateOf(folder) === "missing" || stateOf(folder) === "foreign") continue;
        rmSync(folder, { recursive: true, force: true });
        console.log(`• ${a.label}: removed ${folder}`);
      }
      return;
    }
    case "get": return void process.stdout.write(FILES[args[0] ?? "SKILL.md"] ?? (() => { throw new HbError(`files: ${Object.keys(FILES).join(", ")}`); })());
    case "path": return console.log(AGENTS.filter(found).map(folderOf).join("\n"));
    case "list": case undefined: {
      for (const a of AGENTS) {
        const folder = folderOf(a);
        console.log(`${found(a) ? "✓" : "·"} ${a.label.padEnd(38)} ${found(a) ? stateOf(folder) : "agent not found"}\t${folder}`);
      }
      return;
    }
    default: throw new HbError("hb skills [list|install [--agent ID]... [--force]|uninstall|get [file]|path]");
  }
}

// hb guide [script|repl|commands|flows]: the skill and its references, as the browse client's help names them.
export function guide(args: string[]) {
  const topic = args[0];
  const file = topic === undefined ? "SKILL.md"
    : topic === "script" || topic === "repl" ? "references/script.md"
    : topic === "commands" ? "references/commands.md"
    : topic === "flows" || topic === "flow" ? "references/flows.md"
    : undefined;
  if (!file) throw new HbError("hb guide [script|repl|commands|flows]");
  process.stdout.write(FILES[file]);
}
