import { assertSandboxed } from "./sandbox";
import { expect, test, describe } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  instanceDir, sockPath, tokenFile, cdpFile, heliumRunning, parentHeliumData, STATE_DIR, HELIUM_DATA, WIN,
  remoteDebuggingPref, setRemoteDebugging,
} from "../../src/platform";

test("the tests run in their sandbox", () => {
  assertSandboxed(STATE_DIR, HELIUM_DATA, instanceDir());
});

describe("one state folder per Helium", () => {
  test("lives under hb's state folder, the same every time for one profile folder", () => {
    expect(instanceDir().startsWith(join(STATE_DIR, "instances"))).toBe(true);
    expect(instanceDir(HELIUM_DATA)).toBe(instanceDir());
    expect(instanceDir(HELIUM_DATA + "/")).toBe(instanceDir());
  });
  test("two profile folders never share one", () => {
    expect(instanceDir(join(STATE_DIR, "other-profile"))).not.toBe(instanceDir());
  });
  test("a symlinked path is the same Helium", () => {
    if (WIN) return;
    const real = join(STATE_DIR, "real-profile"), link = join(STATE_DIR, "link-profile");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    expect(instanceDir(link)).toBe(instanceDir(real));
  });
  test("socket, token and DevTools address sit together", () => {
    expect(tokenFile()).toBe(join(instanceDir(), "hb.token"));
    expect(cdpFile()).toBe(join(instanceDir(), "cdp.json"));
    if (WIN) expect(sockPath()).toStartWith("\\\\.\\pipe\\helium-bridge-");
    else expect(sockPath()).toBe(join(instanceDir(), "hb.sock"));
  });
});

test("a profile folder with no lock isn't a running Helium", () => {
  expect(heliumRunning()).toBe(false);
});

test("HB_HELIUM_DATA decides the host's profile folder", () => {
  expect(parentHeliumData()).toBe(HELIUM_DATA);
});

test("turning off Helium's legacy remote debugging switch keeps a backup and is idempotent", () => {
  assertSandboxed(HELIUM_DATA);
  const f = join(HELIUM_DATA, "Local State");
  writeFileSync(f, JSON.stringify({ devtools: { remote_debugging: { "user-enabled": true } }, keep: 1 }));
  expect(remoteDebuggingPref(HELIUM_DATA)).toBe(true);
  expect(setRemoteDebugging(HELIUM_DATA, false)).toBe("turned off");
  expect(remoteDebuggingPref(HELIUM_DATA)).toBe(false);
  expect(JSON.parse(readFileSync(f, "utf8")).keep).toBe(1);
  expect(readdirSync(HELIUM_DATA).some((n) => n.startsWith("Local State.hb-backup-"))).toBe(true);
  expect(setRemoteDebugging(HELIUM_DATA, false)).toBe("off");
});
