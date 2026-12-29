import type { ProviderId, ProviderRuntimePreference, ProviderUpdateInfo, RuntimeProgress } from "@suco/protocol";

export interface RuntimeLaunchSpec {
  command: string;
  argsPrefix: readonly string[];
  env?: Readonly<Record<string, string>>;
  source: "system" | "custom" | "managed";
  displayPath: string;
  managedVersion: string | null;
}

export interface StagedEntry {
  path: string;
  kind: "native" | "node";
}

export interface ReleaseInfo {
  version: string;
  url: string;
  sha512: string;
  entry: StagedEntry;
}

export interface DriverContext {
  signal: AbortSignal;
  progress: (progress: RuntimeProgress) => void;
}

export interface DistributionDriver {
  checkLatest(signal: AbortSignal): Promise<ReleaseInfo>;
  stage(release: ReleaseInfo, directory: string, ctx: DriverContext): Promise<StagedEntry>;
}

/** Bound to one external installation. Resolution and checking never run an update. */
export interface ExternalUpdate {
  manualCommand?: string | null;
  checkLatest?(signal: AbortSignal): Promise<string>;
  run?(signal: AbortSignal, path: string): Promise<void>;
}

export interface ExternalTarget {
  source: "system" | "custom";
  executable: string;
  identity: string;
}

export interface RuntimeObservation {
  launch: RuntimeLaunchSpec | null;
  version: string | null;
  fileIdentity: string | null;
  resolvedPath: string | null;
}

export interface ProviderRuntimeSpec {
  provider: ProviderId;
  systemBinaryNames: readonly string[];
  customNames?: readonly string[];
  minimumVersion: string;
  distribution: DistributionDriver | null;
  probeVersion(launch: RuntimeLaunchSpec, signal: AbortSignal): Promise<string>;
  resolveExternalUpdate?(executable: string, resolved: string): ExternalUpdate;
  resolveSystem?(): Promise<string | null>;
  /** Single-pass system discovery and version probe so observation avoids probing twice. */
  probeSystem?(signal: AbortSignal): Promise<{ executable: string; version: string; fileIdentity?: string } | null>;
}

export type RuntimeAction = "install" | "update" | "rollback";
export interface RuntimeTransaction extends DriverContext {
  action: RuntimeAction;
  currentVersion: string | null;
  external?: ExternalTarget;
  drain(): Promise<void>;
  authorize(): void;
  activate(): void;
}

export interface RuntimeUpdater {
  check(
    provider: ProviderId,
    currentVersion: string | null,
    executable: string | null,
    source: RuntimeLaunchSpec["source"] | null,
  ): Promise<ProviderUpdateInfo>;
  runUpdate(provider: ProviderId, tx: RuntimeTransaction): Promise<void>;
}

export interface RuntimeResolver {
  resolve(provider: ProviderId, preference: ProviderRuntimePreference): Promise<RuntimeLaunchSpec | null>;
  observe(provider: ProviderId, preference: ProviderRuntimePreference): Promise<RuntimeObservation>;
  isCurrent(observation: RuntimeObservation): boolean;
  installed(provider: ProviderId): { managedVersion: string | null; previousVersion: string | null };
  validate(provider: ProviderId, preference: ProviderRuntimePreference): void;
  lease(provider: ProviderId, launch: RuntimeLaunchSpec): () => void;
}
