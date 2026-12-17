// Preloaded before every test file: hb's paths are read from the environment when its modules load, so point
// them at a throwaway folder first. Nothing a test does can reach your real hb state or Helium profile.
import { mkdtempSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hb-test-")));
process.env.HB_STATE_DIR = join(root, "state");
process.env.HB_HELIUM_DATA = join(root, "helium");
process.env.HB_CONFIG_DIR = join(root, "config");
delete process.env.HB_SOCKET;
for (const d of ["state", "helium", "config"]) mkdirSync(join(root, d), { recursive: true });
