import { SANDBOX, assertSandboxed } from "./sandbox";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  parseAheadBehind, inspectRepo, hasTrackedChanges, needsBrowseRebuild, replaceBinary,
} from "../../src/update";
import { HbError } from "../../src/common";
import { WIN } from "../../src/platform";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return (r.stdout ?? "").trim();
}

function makeRepoPair(name: string) {
  const base = join(SANDBOX, `update-${name}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const bare = join(base, "remote.git");
  const clone = join(base, "local");
  const other = join(base, "other");
  assertSandboxed(base, bare, clone, other);
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "--bare", "--initial-branch=main");

  mkdirSync(other, { recursive: true });
  git(other, "clone", bare, ".");
  git(other, "checkout", "-b", "main");
  writeFileSync(join(other, "a.txt"), "v1\n");
  git(other, "add", "a.txt");
  git(other, "commit", "-m", "initial commit");
  git(other, "push", "-u", "origin", "main");

  git(base, "clone", bare, clone);
  return { base, bare, clone, other };
}

describe("parseAheadBehind", () => {
  test("parses ahead and behind counts", () => {
    expect(parseAheadBehind("0\t0")).toEqual({ ahead: 0, behind: 0 });
    expect(parseAheadBehind("2 5\n")).toEqual({ ahead: 2, behind: 5 });
  });
  test("rejects unexpected output", () => {
    expect(() => parseAheadBehind("not-a-count")).toThrow(HbError);
    expect(() => parseAheadBehind("1 two")).toThrow(HbError);
  });
});

describe("needsBrowseRebuild", () => {
  test("rebuilds only when missing, forced, or vendor/browse-core changed", () => {
    if (WIN) {
      expect(needsBrowseRebuild(["vendor/browse-core/src/main.ts"], join(SANDBOX, "missing"), true)).toBe(false);
      return;
    }
    const dir = join(SANDBOX, "browse-check");
    const bin = join(dir, "hb-browse");
    const addon = join(dir, "hb-libc.so");
    assertSandboxed(dir, bin, addon);
    mkdirSync(dir, { recursive: true });

    expect(needsBrowseRebuild([], bin, false)).toBe(true);
    writeFileSync(bin, "bin");
    expect(needsBrowseRebuild([], bin, false)).toBe(true);
    writeFileSync(addon, "so");

    expect(needsBrowseRebuild(["src/main.ts", "README.md"], bin, false)).toBe(false);
    expect(needsBrowseRebuild(["src/main.ts"], bin, true)).toBe(true);
    expect(needsBrowseRebuild(["vendor/browse-core/src/main.ts"], bin, false)).toBe(true);
  });
});

describe("replaceBinary", () => {
  test("replaces an existing target cleanly", () => {
    const dir = join(SANDBOX, "swap-test");
    const src = join(dir, "hb.new");
    const dest = join(dir, "hb");
    assertSandboxed(dir, src, dest);
    mkdirSync(dir, { recursive: true });
    writeFileSync(dest, "old");
    writeFileSync(src, "new");

    replaceBinary(src, dest);
    expect(readFileSync(dest, "utf8")).toBe("new");
    if (!WIN) expect(statSync(dest).mode & 0o111).toBe(0o111);
  });
});

describe("inspectRepo and hasTrackedChanges", () => {
  test("reports up-to-date, behind, ahead, and diverged states against upstream", () => {
    const { clone, other } = makeRepoPair("states");

    const clean = inspectRepo(clone, true);
    expect(clean.branch).toBe("main");
    expect(clean.upstream).toBe("origin/main");
    expect(clean.ahead).toBe(0);
    expect(clean.behind).toBe(0);
    expect(clean.commits).toEqual([]);

    // Push a new commit upstream
    writeFileSync(join(other, "a.txt"), "v2\n");
    git(other, "add", "a.txt");
    git(other, "commit", "-m", "second commit");
    git(other, "push");

    const behind = inspectRepo(clone, true);
    expect(behind.ahead).toBe(0);
    expect(behind.behind).toBe(1);
    expect(behind.commits.length).toBe(1);
    expect(behind.commits[0]).toContain("second commit");

    // Make a local commit so the clone diverges
    writeFileSync(join(clone, "local.txt"), "mine\n");
    git(clone, "add", "local.txt");
    git(clone, "commit", "-m", "local change");

    const diverged = inspectRepo(clone, false);
    expect(diverged.ahead).toBe(1);
    expect(diverged.behind).toBe(1);
  });

  test("ignores untracked files and flags modified tracked files", () => {
    const { clone } = makeRepoPair("dirty");
    expect(hasTrackedChanges(clone)).toBe(false);

    writeFileSync(join(clone, "extension-key.pem"), "untracked");
    expect(hasTrackedChanges(clone)).toBe(false);

    writeFileSync(join(clone, "a.txt"), "modified\n");
    expect(hasTrackedChanges(clone)).toBe(true);
  });

  test("refuses non-git directories and detached HEAD", () => {
    const plain = join(SANDBOX, "not-a-repo");
    assertSandboxed(plain);
    mkdirSync(plain, { recursive: true });
    expect(() => inspectRepo(plain, false)).toThrow(HbError);

    const { clone } = makeRepoPair("detached");
    const rev = git(clone, "rev-parse", "HEAD");
    git(clone, "checkout", "--detach", rev);
    expect(() => inspectRepo(clone, false)).toThrow("detached HEAD");
  });
});
