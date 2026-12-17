// hb update: pull the latest helium-bridge from git, rebuild binaries atomically, and refresh setup,
// agent skills, hooks autostart, and the running native host.

import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, chmodSync,
} from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { ROOT, HbError, request, takeFlag } from "./common";
import { WIN, EXE } from "./platform";

export type GitSyncStatus = {
  branch: string;
  upstream: string;
  head: string;
  fullHead: string;
  remote: string;
  ahead: number;
  behind: number;
  commits: string[];
};

function git(repoRoot: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  return { ok: r.status === 0, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

export function parseAheadBehind(raw: string): { ahead: number; behind: number } {
  const parts = raw.trim().split(/\s+/);
  if (parts.length !== 2) throw new HbError(`unexpected git rev-list output: ${raw}`);
  const ahead = Number(parts[0]), behind = Number(parts[1]);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) throw new HbError(`unexpected git rev-list counts: ${raw}`);
  return { ahead, behind };
}

export function inspectRepo(repoRoot: string, fetch = true): GitSyncStatus {
  if (!existsSync(join(repoRoot, ".git")))
    throw new HbError(`${repoRoot} isn't a git clone: reinstall from git to use hb update`);

  const branchRes = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branchRes.ok || !branchRes.stdout || branchRes.stdout === "HEAD")
    throw new HbError("detached HEAD: switch to a branch (for example: git checkout main) before running hb update");
  const branch = branchRes.stdout;

  const upRes = git(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (!upRes.ok || !upRes.stdout)
    throw new HbError(`no upstream branch configured for ${branch} (set one with: git branch --set-upstream-to=origin/${branch})`);
  const upstream = upRes.stdout;

  if (fetch) {
    const f = git(repoRoot, ["fetch", "--quiet"]);
    if (!f.ok) throw new HbError(`git fetch failed${f.stderr ? `: ${f.stderr}` : ""}`);
  }

  const head = git(repoRoot, ["rev-parse", "--short", "HEAD"]).stdout;
  const fullHead = git(repoRoot, ["rev-parse", "HEAD"]).stdout;
  const remote = git(repoRoot, ["rev-parse", "--short", "@{u}"]).stdout;
  const counts = git(repoRoot, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]);
  if (!counts.ok) throw new HbError(`couldn't compare ${branch} with ${upstream}: ${counts.stderr}`);
  const { ahead, behind } = parseAheadBehind(counts.stdout);

  const commits = behind > 0
    ? git(repoRoot, ["log", "--oneline", "HEAD..@{u}"]).stdout.split("\n").filter(Boolean)
    : [];

  return { branch, upstream, head, fullHead, remote, ahead, behind, commits };
}

export function hasTrackedChanges(repoRoot: string): boolean {
  const r = git(repoRoot, ["status", "--porcelain", "--untracked-files=no"]);
  if (!r.ok) throw new HbError(`git status failed: ${r.stderr}`);
  return r.stdout.length > 0;
}

export function needsBrowseRebuild(changedFiles: string[], browseBin: string, force: boolean): boolean {
  if (WIN) return false;
  if (force) return true;
  if (!existsSync(browseBin) || !existsSync(join(dirname(browseBin), "hb-libc.so"))) return true;
  return changedFiles.some((f) => f.startsWith("vendor/browse-core/"));
}

export function findBun(): string {
  const onPath = Bun.which("bun");
  if (onPath) return onPath;
  const fallback = join(homedir(), ".bun", "bin", `bun${EXE}`);
  if (existsSync(fallback)) return fallback;
  throw new HbError("Bun is needed to rebuild hb: install it from https://bun.sh");
}

// Replaces a compiled binary without overwriting a running inode in place:
// - POSIX: atomic rename into place (running processes keep their old inode safely)
// - Windows: rename the locked binary aside first, then move the new one into place
export function replaceBinary(src: string, dest: string) {
  const dir = dirname(dest);
  const name = basename(dest);
  mkdirSync(dir, { recursive: true });
  if (WIN) {
    try {
      for (const f of readdirSync(dir))
        if (f.startsWith(`${name}.old`)) try { unlinkSync(join(dir, f)); } catch {}
    } catch {}
    if (existsSync(dest)) renameSync(dest, join(dir, `${name}.old-${process.pid}`));
  }
  renameSync(src, dest);
  if (!WIN) chmodSync(dest, 0o755);
}

function readExtensionVersion(repoRoot: string): string | undefined {
  try { return JSON.parse(readFileSync(join(repoRoot, "release", "extension.json"), "utf8")).version; }
  catch { return undefined; }
}

function cleanBunBuildFiles(dir: string) {
  try {
    for (const f of readdirSync(dir))
      if (f.startsWith(".") && f.endsWith(".bun-build")) try { unlinkSync(join(dir, f)); } catch {}
  } catch {}
}

function buildBinaries(repoRoot: string, rebuildBrowse: boolean) {
  const bun = findBun();
  const distDir = join(repoRoot, "dist");
  mkdirSync(distDir, { recursive: true });
  // Stage inside dist/ so renameSync stays on the same filesystem (no EXDEV) and Bun's .bun-build temp file
  // is removed with the staging folder.
  const staging = join(distDir, `.update-staging-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });

  try {
    const hbOut = join(staging, `hb${EXE}`);
    const r = spawnSync(bun, ["build", join(repoRoot, "src", "main.ts"), "--compile", "--outfile", hbOut], {
      cwd: staging,
      encoding: "utf8",
    });
    if (r.status !== 0)
      throw new HbError(`building hb failed:\n${(r.stderr || r.stdout || "").trim()}`);
    replaceBinary(hbOut, join(distDir, `hb${EXE}`));

    if (rebuildBrowse) {
      const browseStage = join(staging, "browse");
      mkdirSync(browseStage, { recursive: true });
      const vendorDir = join(repoRoot, "vendor", "browse-core");
      const browseOut = join(browseStage, "hb-browse");
      const br = spawnSync("sh", ["scripts/build.sh", "--bun-only", "--out", browseOut], {
        cwd: vendorDir,
        encoding: "utf8",
      });
      cleanBunBuildFiles(vendorDir);
      if (br.status !== 0)
        throw new HbError(`building hb-browse failed:\n${(br.stderr || br.stdout || "").trim()}`);
      replaceBinary(browseOut, join(distDir, "hb-browse"));
      replaceBinary(join(browseStage, "hb-libc.so"), join(distDir, "hb-libc.so"));
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function update(args: string[]) {
  const checkOnly = takeFlag(args, "--check");
  const force = takeFlag(args, "--force");
  if (args.length) throw new HbError("usage: hb update [--check] [--force]");

  const repoRoot = ROOT;
  const status = inspectRepo(repoRoot, true);

  if (checkOnly) {
    if (status.behind === 0 && status.ahead === 0) {
      console.log(`hb is up to date (${status.branch} @ ${status.head})`);
      return;
    }
    if (status.ahead > 0 && status.behind === 0) {
      console.log(`hb is ahead of ${status.upstream} by ${status.ahead} commit(s) (${status.branch} @ ${status.head})`);
      return;
    }
    if (status.ahead > 0 && status.behind > 0) {
      console.log(`hb has diverged from ${status.upstream} (${status.ahead} ahead, ${status.behind} behind)`);
      return;
    }
    console.log(`${status.behind} update(s) available on ${status.upstream} (${status.head} -> ${status.remote}):`);
    for (const c of status.commits) console.log(`  ${c}`);
    console.log("Run `hb update` to install.");
    return;
  }

  if (status.behind > 0 && status.ahead > 0)
    throw new HbError(`${status.branch} has diverged from ${status.upstream} (${status.ahead} ahead, ${status.behind} behind): reconcile in ${repoRoot} first`);

  if (status.behind === 0 && !force) {
    if (status.ahead > 0)
      console.log(`hb is ahead of ${status.upstream} by ${status.ahead} commit(s) (${status.branch} @ ${status.head}); nothing to pull (use --force to rebuild)`);
    else
      console.log(`hb is already up to date (${status.branch} @ ${status.head}); use --force to rebuild`);
    return;
  }

  const oldExtVer = readExtensionVersion(repoRoot);
  let changedFiles: string[] = [];

  if (status.behind > 0) {
    if (hasTrackedChanges(repoRoot))
      throw new HbError(`uncommitted changes in ${repoRoot}: commit or stash them before running hb update`);
    console.log(`Updating ${status.head} -> ${status.remote} (${status.behind} commit(s)):`);
    for (const c of status.commits) console.log(`  ${c}`);
    const pull = git(repoRoot, ["pull", "--ff-only", "--quiet"]);
    if (!pull.ok) throw new HbError(`git pull failed${pull.stderr ? `: ${pull.stderr}` : ""}`);
    const diff = git(repoRoot, ["diff", "--name-only", status.fullHead, "HEAD"]);
    if (diff.ok && diff.stdout) changedFiles = diff.stdout.split("\n").filter(Boolean);
  }

  const newHead = git(repoRoot, ["rev-parse", "--short", "HEAD"]).stdout;
  const newExtVer = readExtensionVersion(repoRoot);
  const rebuildBrowse = needsBrowseRebuild(changedFiles, join(repoRoot, "dist", "hb-browse"), force);

  console.log(rebuildBrowse ? "Building hb and hb-browse..." : "Building hb...");
  buildBinaries(repoRoot, rebuildBrowse);

  // Run post-update steps with the newly built binary so new setup/skill logic applies immediately.
  const newBin = join(repoRoot, "dist", `hb${EXE}`);
  for (const cmdArgs of [["setup"], ["skills", "install", "--auto"], ["hooks", "restart", "--if-installed"]]) {
    const r = spawnSync(newBin, cmdArgs, { stdio: "inherit" });
    if (r.status !== 0)
      throw new HbError(`hb ${cmdArgs.join(" ")} exited with status ${r.status ?? 1}`);
  }

  // If Helium is connected, reload the extension so its native host restarts on the new binary.
  let connected = false;
  try { connected = !!(await request("ping", {}, 1500)).pong; } catch {}
  if (connected) {
    try {
      await request("bridge.reload", {}, 3000);
      console.log("• native host & extension: reloaded");
    } catch {}
  }

  if (newExtVer && oldExtVer && newExtVer !== oldExtVer) {
    console.log(`• extension package updated (${oldExtVer} -> ${newExtVer}): restart Helium to load the new version`);
  }

  console.log(`\nUpdated hb (${newHead}).`);
}
