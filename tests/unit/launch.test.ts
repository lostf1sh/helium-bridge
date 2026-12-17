// hb launch helpers: Linux flags config (inside the temp sandbox).
import { assertSandboxed } from "./sandbox";
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "../../src/platform";
import { SILENT_FLAG, macLoginAgentPlist, installLinuxFlag, uninstallLinuxFlag } from "../../src/launch";

describe("hb launch helpers", () => {
  test("macLoginAgentPlist runs the normal hb launch --restart at login", () => {
    const plist = macLoginAgentPlist("/opt/hb/hb", "/tmp/hb-launch.log");
    expect(plist).toContain("<string>dev.hb.launch</string>");
    expect(plist).toContain("<string>/opt/hb/hb</string>");
    expect(plist).toContain("<string>launch</string>");
    expect(plist).toContain("<string>--restart</string>");
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("/tmp/hb-launch.log");
  });

  test("installLinuxFlag and uninstallLinuxFlag manage helium-browser-flags.conf idempotently", () => {
    assertSandboxed(STATE_DIR);
    const file = join(STATE_DIR, "helium-browser-flags.conf");
    writeFileSync(file, "--enable-features=Foo");

    const first = installLinuxFlag(file);
    expect(first.changed).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`--enable-features=Foo\n${SILENT_FLAG}\n`);

    const second = installLinuxFlag(file);
    expect(second.changed).toBe(false);

    expect(uninstallLinuxFlag(file)).toBe(true);
    expect(readFileSync(file, "utf8")).not.toContain(SILENT_FLAG);
    expect(readFileSync(file, "utf8")).toContain("--enable-features=Foo");
    expect(uninstallLinuxFlag(file)).toBe(false);
  });
});
