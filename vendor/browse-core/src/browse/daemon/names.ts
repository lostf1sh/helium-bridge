import { MUTATING as MUTATING_COMMANDS } from "../tables.ts";

export const MUTATING: ReadonlySet<string> = new Set(MUTATING_COMMANDS);

export const SKIPPED: Readonly<Record<string, string>> = {
  connect: "hb browse always drives the running Helium (pick the endpoint with --data-dir, --port or --ws)",
  inspect: "opening DevTools on the user's tab isn't something the hb command does",
  install: "Helium is the browser; there's nothing to install",
  upgrade: "Helium updates the hb command itself",
  doctor: "run `hb browse session info` instead",
  dashboard: "not part of hb browse",
  chat: "Helium has no AI features, by the owner's decision",
  mcp: "not part of hb browse",
  profiles: "hb browse never reads browser profiles",
  confirm: "action confirmation (--confirm-actions) isn't part of hb browse",
  deny: "action confirmation (--confirm-actions) isn't part of hb browse",
  swipe: "iOS isn't supported",
  tap: "iOS isn't supported",
  device: "iOS isn't supported",
  skills: "use `hb --skill` (or `hb skills get --full`) to print the skill, `hb skills install` to copy it",
};
