// hb launch helpers: macOS launcher bundle and Linux flags config (inside the temp sandbox).
import { assertSandboxed } from "./sandbox";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR, WIN } from "../../src/platform";
import { SILENT_FLAG, installMacLauncher, installLinuxFlag, uninstallLinuxFlag } from "../../src/launch";

describe("hb launch helpers", () => {
  test("installMacLauncher creates a valid launcher app bundle without touching Helium.app", () => {
    assertSandboxed(STATE_DIR);
    const fakeHelium = join(STATE_DIR, "FakeHelium.app");
    const dest = join(STATE_DIR, "Helium (hb).app");
    mkdirSync(join(fakeHelium, "Contents", "Resources"), { recursive: true });
    writeFileSync(join(fakeHelium, "Contents", "Resources", "app.icns"), "fake-icon");

    const out = installMacLauncher(fakeHelium, dest);
    expect(out).toBe(dest);
    const plist = readFileSync(join(dest, "Contents", "Info.plist"), "utf8");
    expect(plist).toContain("<string>Helium (hb)</string>");
    expect(plist).toContain("<key>LSUIElement</key>");
    expect(plist).toContain("<key>CFBundleIconFile</key>");
    expect(existsSync(join(dest, "Contents", "Resources", "app.icns"))).toBe(true);

    const script = readFileSync(join(dest, "Contents", "MacOS", "launch"), "utf8");
    expect(script).toContain(SILENT_FLAG);
    expect(script).toContain(fakeHelium);
    if (!WIN) expect(statSync(join(dest, "Contents", "MacOS", "launch")).mode & 0o111).not.toBe(0);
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
