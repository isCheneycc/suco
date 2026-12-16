// Product version and build derived from `apps/client/nsh.json` (single source of truth).
// Pure (no NSH imports) so node:test and platform/version.ts share identical logic.
import nshConfig from "../../nsh.json" with { type: "json" };
import type { AppEnvironment } from "../services/hostCommand.ts";

export function resolveManifestVersion(manifest: { version?: unknown }): string {
  if (typeof manifest.version !== "string" || manifest.version.trim() === "") {
    throw new Error("apps/client/nsh.json must declare a non-empty string version");
  }
  return manifest.version.trim();
}

export function resolveManifestBuild(manifest: { build?: unknown }): number {
  if (typeof manifest.build !== "number" || !Number.isSafeInteger(manifest.build) || manifest.build < 1) {
    throw new Error("apps/client/nsh.json must declare a positive integer build");
  }
  return manifest.build;
}

export const NSH_JSON_VERSION: string = resolveManifestVersion(nshConfig);
export const NSH_JSON_BUILD: number = resolveManifestBuild(nshConfig);

function validNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** Installed app version takes precedence (an updated app reports its installed version); falls back to nsh.json. */
export function resolveAppVersion(installed: string | null | undefined, fallback: string = NSH_JSON_VERSION): string {
  return validNonEmptyString(installed) ?? fallback;
}

/** Installed app build number takes precedence when valid (>= 1 positive integer); falls back to nsh.json. */
export function resolveAppBuild(installed: number | null | undefined, fallback: number = NSH_JSON_BUILD): number {
  return validPositiveInt(installed) ?? fallback;
}

export interface InstalledMetadataSources {
  shellVersion?: string | null;
  shellBuild?: number | null;
  shellNshVersion?: string | null;
  appVersion?: string | null;
  appBuild?: number | null;
}

export interface ResolvedInstalledMetadata {
  version: string;
  build: number;
  nshVersion: string | null;
}

/**
 * Resolves installed app metadata per field: `shellInfo` -> `appInfo` -> `nsh.json` fallback.
 * Keeps installed runtime metadata separate from any downloadable update version.
 */
export function resolveInstalledMetadata(
  sources: InstalledMetadataSources,
  fallback: { version?: string; build?: number } = {},
): ResolvedInstalledMetadata {
  const fallbackVersion = fallback.version ?? NSH_JSON_VERSION;
  const fallbackBuild = fallback.build ?? NSH_JSON_BUILD;
  return {
    version: validNonEmptyString(sources.shellVersion) ?? validNonEmptyString(sources.appVersion) ?? fallbackVersion,
    build: validPositiveInt(sources.shellBuild) ?? validPositiveInt(sources.appBuild) ?? fallbackBuild,
    nshVersion: validNonEmptyString(sources.shellNshVersion),
  };
}

export function aboutProductTitle(env: AppEnvironment): string {
  switch (env) {
    case "production":
      return "Suco";
    case "verify":
      return "Suco Verify";
    case "dev":
      return "Suco Dev";
  }
}

export interface DiagnosticVersionInfo {
  environment: AppEnvironment;
  version: string;
  build: number;
  protocolVersion?: number | null;
  nshVersion?: string | null;
  hostNodeVersion?: string | null;
}

/**
 * Formats copyable diagnostic version information using a strict field allowlist.
 * Omits unavailable optional values and never includes paths, accounts, tokens, logs, projects, or device IDs.
 */
export function formatDiagnosticVersionInfo(info: DiagnosticVersionInfo): string {
  const lines = [
    `${aboutProductTitle(info.environment)} ${info.version} (build ${info.build})`,
    `Environment: ${info.environment}`,
  ];
  const protocol = validPositiveInt(info.protocolVersion);
  if (protocol !== null) lines.push(`Protocol: ${protocol}`);
  const nsh = validNonEmptyString(info.nshVersion);
  if (nsh !== null) lines.push(`NSH: ${nsh}`);
  const hostNode = validNonEmptyString(info.hostNodeVersion);
  if (hostNode !== null) lines.push(`Host Node: ${hostNode}`);
  return lines.join("\n");
}
