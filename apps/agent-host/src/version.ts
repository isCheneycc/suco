// Product version and build derived from `apps/client/nsh.json` (single source of truth).
// Inlined into `dist/host.mjs` and `dist/daemon.mjs` at bundle time with zero runtime `nsh.json` dependency.
import type { HostMode } from "@suco/protocol";
import nshConfig from "../../client/nsh.json" with { type: "json" };
import { MIGRATIONS } from "./storage/migrations.ts";

export type ProductEnvironment = "production" | "verify" | "dev" | "unknown";

export function resolveProductVersion(manifest: { version?: unknown }): string {
  if (typeof manifest.version !== "string" || manifest.version.trim() === "") {
    throw new Error("apps/client/nsh.json must declare a non-empty string version");
  }
  return manifest.version.trim();
}

export function resolveProductBuild(manifest: { build?: unknown }): number {
  if (typeof manifest.build !== "number" || !Number.isSafeInteger(manifest.build) || manifest.build < 1) {
    throw new Error("apps/client/nsh.json must declare a positive integer build");
  }
  return manifest.build;
}

export const PRODUCT_VERSION: string = resolveProductVersion(nshConfig);
export const PRODUCT_BUILD: number = resolveProductBuild(nshConfig);
export const SCHEMA_VERSION: number = MIGRATIONS.length;

/** Classifies the product environment from the terminal directory name only, never exposing full paths. */
export function detectProductEnvironment(dataDir: string): ProductEnvironment {
  const trimmed = dataDir.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "unknown";
  const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const leaf = lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
  switch (leaf) {
    case ".suco":
      return "production";
    case ".suco-verify":
      return "verify";
    case ".suco-dev":
      return "dev";
    default:
      return "unknown";
  }
}

export interface HostStartupSummaryInput {
  version: string;
  build: number;
  productEnv: ProductEnvironment;
  hostMode: HostMode;
  protocolVersion: number;
  schemaVersion: number;
  nodeVersion: string;
  arch: string;
}

/** Concise one-line startup diagnostic summary with strict allowlisted runtime fields only. */
export function formatHostStartupSummary(info: HostStartupSummaryInput): string {
  return [
    "startup",
    `version=${info.version}`,
    `build=${info.build}`,
    `env=${info.productEnv}`,
    `mode=${info.hostMode}`,
    `protocol=${info.protocolVersion}`,
    `schema=${info.schemaVersion}`,
    `node=${info.nodeVersion}`,
    `arch=${info.arch}`,
  ].join(" ");
}
