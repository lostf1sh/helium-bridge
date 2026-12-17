// Imported first by every test file. hb's paths are read from the environment when its modules load, so this
// points them at a throwaway folder before any of them does. However the tests are started (bun test, a single
// file, an editor's runner), nothing they do can reach your real hb state or Helium profile.
import { mkdtempSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

const g = globalThis as any;
if (!g.__hbSandbox) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hb-test-")));
  process.env.HB_STATE_DIR = join(root, "state");
  process.env.HB_HELIUM_DATA = join(root, "helium");
  process.env.HB_CONFIG_DIR = join(root, "config");
  delete process.env.HB_SOCKET;
  for (const d of ["state", "helium", "config"]) mkdirSync(join(root, d), { recursive: true });
  g.__hbSandbox = root;
}
export const SANDBOX: string = g.__hbSandbox;

// For tests that write files or start processes: stop before touching anything that isn't in the sandbox.
export function assertSandboxed(...paths: string[]) {
  for (const p of paths)
    if (!p.startsWith(SANDBOX + sep) && !p.startsWith("\\\\.\\pipe\\"))
      throw new Error(`refusing to run: ${p} is outside the test sandbox ${SANDBOX}`);
}
