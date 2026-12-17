declare const HB_CLI_VERSION: string | undefined;
declare const HB_CLI_BUILD: string | undefined;

export function cliVersion(): string {
  return typeof HB_CLI_VERSION === "string" ? HB_CLI_VERSION : "0.0.0.dev0";
}

export function isDevBuild(): boolean {
  const version = cliVersion();
  return version.includes(".dev") || version.startsWith("0.0.0");
}

export const BUILD_OVERRIDE = "HB_BROWSE_BUILD";

export function buildStamp(): string {
  const override = process.env[BUILD_OVERRIDE];
  if (override) return override;
  return typeof HB_CLI_BUILD === "string" ? HB_CLI_BUILD : `${cliVersion()}+source`;
}
