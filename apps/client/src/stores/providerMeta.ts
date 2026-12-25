// Provider self-description and capability lookups from `ProviderSnapshot[]`. Pure (no NSH imports) so node:test
// covers it; components pass `providers()` so unknown or uninstalled historical providers still degrade cleanly.
import type {
  PermissionMode,
  ProviderId,
  ProviderSnapshot,
  ProviderUpdateErrorCode,
  ProviderUpdateInfo,
} from "@suco/protocol/client";
import { currentLocale, tr, trPlural } from "./i18n.ts";

export type ProviderCapabilities = ProviderSnapshot["capabilities"];
export type ProviderAccent = ProviderCapabilities["accent"];

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  steer: false,
  planMode: false,
  contextBreakdown: false,
  promptSuggestions: false,
  ultracode: false,
  directGoalClear: false,
  accent: "foreground",
  mcpStatus: true,
};

/** Capitalizes a provider id (`"gemini"` → `"Gemini"`) when no snapshot or `displayName` is available. */
export function fallbackProviderName(provider: ProviderId): string {
  return provider ? `${provider[0]!.toUpperCase()}${provider.slice(1)}` : provider;
}

export function findProvider(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  provider: ProviderId | null | undefined,
): ProviderSnapshot | undefined {
  if (!provider || !snapshots) return undefined;
  return snapshots.find((s) => s.provider === provider);
}

/** Display name from the provider's snapshot, falling back to capitalized `provider` id for removed/historical ones. */
export function providerDisplayName(
  provider: ProviderId,
  snapshots?: readonly (Pick<ProviderSnapshot, "provider"> & Partial<Pick<ProviderSnapshot, "displayName">>)[] | null,
): string {
  const name = snapshots?.find((s) => s.provider === provider)?.displayName?.trim();
  return name ? name : fallbackProviderName(provider);
}

/** Static capabilities declared by the provider, or safe defaults when the provider is unknown or still loading. */
export function providerCapabilities(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): ProviderCapabilities {
  return findProvider(snapshots, provider)?.capabilities ?? DEFAULT_CAPABILITIES;
}

/** Brand text accent for model mentions and delegation headers (`primary` or `foreground`). */
export function providerAccent(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): ProviderAccent {
  return providerCapabilities(provider, snapshots).accent;
}

/** Whether the provider clears goals directly via RPC rather than sending `/goal clear` as a message. */
export function providerDirectGoalClear(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): boolean {
  return providerCapabilities(provider, snapshots).directGoalClear;
}

/** Native permission-mode description declared by the provider for `mode`, or `null` when omitted. */
export function providerNativeModeLabel(
  provider: ProviderId,
  mode: PermissionMode,
  snapshots?: readonly ProviderSnapshot[] | null,
): string | null {
  const caps = providerCapabilities(provider, snapshots);
  const descriptor = caps.nativeModeDescriptors?.[mode];
  if (descriptor) {
    if (descriptor.noteCode === "session_auto_approve") {
      return tr("provider.nativeMode.sessionAutoApprove", { mode: descriptor.mode });
    }
    return descriptor.mode;
  }
  return caps.nativeModes?.[mode] ?? null;
}

/** Reads a provider's permission-mode override safely without touching `Object.prototype` keys like `"constructor"`. */
export function providerPermissionOverride(
  modes: Readonly<Record<string, PermissionMode | null | undefined>>,
  provider: ProviderId | null | undefined,
): PermissionMode | null {
  if (!provider || !Object.hasOwn(modes, provider)) return null;
  return modes[provider] ?? null;
}

export type ProviderMcpStatusCapability =
  | { state: "loading" }
  | { state: "supported" }
  | { state: "unsupported"; hint: string };

/**
 * Whether `provider` supports live MCP status queries. Distinguishes "provider snapshots not loaded yet"
 * (`loading`) from known support (`supported` / `unsupported`) so the overview never flashes an invalid button
 * before the first providers frame arrives; legacy snapshots lacking `mcpStatus` still default to `supported`.
 */
export function providerMcpStatusCapability(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): ProviderMcpStatusCapability {
  if (!snapshots) return { state: "loading" };
  const caps = providerCapabilities(provider, snapshots);
  if (caps.mcpStatus === false) {
    if (caps.mcpStatusHintCode === "antigravity_acp_unsupported") {
      return { state: "unsupported", hint: tr("provider.mcpHint.antigravityAcpUnsupported") };
    }
    const hint = caps.mcpStatusHint?.trim();
    return { state: "unsupported", hint: hint || tr("provider.mcpUnsupportedDefault") };
  }
  return { state: "supported" };
}

/** Whether `provider` is turned off in Settings › 提供方. */
export function isProviderDisabled(
  provider: ProviderId | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): boolean {
  if (!provider || !disabledProviders || disabledProviders.length === 0) return false;
  return disabledProviders.includes(provider);
}

/** Filters `snapshots` to providers that are enabled in settings. */
export function enabledProviders(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): ProviderSnapshot[] {
  if (!snapshots) return [];
  if (!disabledProviders || disabledProviders.length === 0) return [...snapshots];
  const disabled = new Set(disabledProviders);
  return snapshots.filter((s) => !disabled.has(s.provider));
}

/** Current CLI version reported by `snapshot.status`, when known. */
export function providerCurrentVersion(snapshot: ProviderSnapshot | null | undefined): string | null {
  if (!snapshot) return null;
  return "version" in snapshot.status ? snapshot.status.version : null;
}

/**
 * Applies a batch of provider enable/disable overrides (`true` = enabled, `false` = disabled)
 * onto an existing `disabledProviders` list without clobbering unrelated entries.
 */
export function applyDisabledProviderOverrides(
  base: readonly ProviderId[],
  overrides: ReadonlyMap<ProviderId, boolean>,
): ProviderId[] {
  const next = new Set(base);
  for (const [provider, enabled] of overrides) {
    if (enabled) next.delete(provider);
    else next.add(provider);
  }
  return [...next];
}

/**
 * True only when both the local installed version and upstream version are known and no update is pending.
 * Never reports "up to date" for uninstalled, errored, or version-unknown providers.
 */
export function isProviderUpToDate(
  currentVersion: string | null,
  info: ProviderUpdateInfo | null | undefined,
): boolean {
  return (
    currentVersion !== null &&
    info !== null &&
    info !== undefined &&
    !info.error &&
    !info.hasUpdate &&
    info.latestVersion !== null
  );
}

export type InlineUpdateAction =
  | { kind: "update"; label: string; tooltip: string }
  | { kind: "options"; label: string; tooltip: string };

const UPDATE_ERROR_KEYS: Readonly<Record<ProviderUpdateErrorCode, { key: string; required: readonly string[] }>> = {
  unsupported_platform: { key: "provider.updateError.unsupported_platform", required: ["name", "target"] },
  invalid_version_format: { key: "provider.updateError.invalid_version_format", required: ["url"] },
};

function hasAllParams(params: Record<string, string | number>, required: readonly string[]): boolean {
  return required.every((field) => {
    if (!Object.hasOwn(params, field)) return false;
    const value = params[field];
    return typeof value === "number" || (typeof value === "string" && value.length > 0);
  });
}

/** Translates a structured upstream version check error when known, preserving raw HTTP/network errors verbatim. */
export function formatProviderUpdateError(
  info: Pick<ProviderUpdateInfo, "error" | "errorCode" | "errorParams" | "recheckError"> | null | undefined,
  providerName: string,
): string | null {
  if (!info) return null;
  if (info.errorCode && Object.hasOwn(UPDATE_ERROR_KEYS, info.errorCode)) {
    const spec = UPDATE_ERROR_KEYS[info.errorCode];
    const merged: Record<string, string | number> = { name: providerName, ...info.errorParams };
    if (hasAllParams(merged, spec.required)) return tr(spec.key, merged);
  }
  const trimmed = (info.recheckError ?? info.error)?.trim();
  return trimmed || null;
}

/** Descriptor for the compact inline CLI update icon shown beside a provider's version in Settings › 提供方. */
export function providerInlineUpdateAction(
  info: ProviderUpdateInfo | null | undefined,
  providerName: string,
): InlineUpdateAction | null {
  if (!info || info.error || !info.hasUpdate || !info.latestVersion) return null;
  if (info.canUpdate) {
    return {
      kind: "update",
      label: tr("provider.updateLabel", { name: providerName, version: info.latestVersion }),
      tooltip: tr("provider.updateTooltip", { version: info.latestVersion }),
    };
  }
  return {
    kind: "options",
    label: tr("provider.viewUpdateNoteLabel", { name: providerName }),
    tooltip: tr("runtime.options", { version: info.latestVersion }),
  };
}

export interface UpdatableProvider {
  provider: ProviderId;
  displayName: string;
  latestVersion: string;
}

/** Enabled providers whose last update check succeeded and reported a newer upstream CLI version. */
export function updatableProviders(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): UpdatableProvider[] {
  const result: UpdatableProvider[] = [];
  for (const snapshot of enabledProviders(snapshots, disabledProviders)) {
    const update = snapshot.update;
    const latestVersion = update?.latestVersion?.trim();
    if (!update || update.error || !update.hasUpdate || !latestVersion) continue;
    result.push({
      provider: snapshot.provider,
      displayName: providerDisplayName(snapshot.provider, [snapshot]),
      latestVersion,
    });
  }
  return result;
}

/** Tooltip and accessibility label for the sidebar provider-update button; `null` when nothing is updatable. */
export function providerUpdateButtonLabel(items: readonly UpdatableProvider[]): string | null {
  if (items.length === 0) return null;
  const sep = currentLocale() === "en" ? ", " : "、";
  const list = items.map((item) => `${item.displayName} ${item.latestVersion}`).join(sep);
  return tr("provider.sidebarUpdateTooltip", { list });
}

export function runtimeNoticeResolved(
  action: "login" | "install" | "update" | "rollback",
  state: ProviderSnapshot["status"]["state"],
  source: NonNullable<ProviderSnapshot["runtime"]>["source"],
) {
  if (action === "login") return state === "ready";
  return action === "install" && source === "managed" && (state === "ready" || state === "not_logged_in");
}

// Managed releases use stable, three-component versions. Never compare version strings lexically.
export function localVersionAction(current: string | null, target: string | null) {
  if (!current || !target || !/^\d+\.\d+\.\d+$/.test(current) || !/^\d+\.\d+\.\d+$/.test(target)) return null;
  const from = current.split(".").map(Number);
  for (const [i, n] of target.split(".").map(Number).entries()) {
    if (n !== from[i]) return n > from[i]! ? "restore" : "rollback";
  }
  return null;
}

export function runtimeSuccessMessage(
  action: "install" | "switch" | "update" | "rollback",
  name: string,
  version: string | null,
  previous: string | null = null,
) {
  if (action === "install")
    return version ? tr("runtime.installed", { name, version }) : tr("runtime.installDone", { name });
  if (action === "switch")
    return version ? tr("runtime.switched", { name, version }) : tr("runtime.switchDone", { name });
  if (action === "rollback" && version) {
    const direction = localVersionAction(previous, version);
    if (direction) return tr(direction === "restore" ? "runtime.restored" : "runtime.rolledBack", { name, version });
  }
  return version
    ? tr("settings.providers.updatedTo", { name, version })
    : tr("settings.providers.updateDone", { name });
}

export function runtimeRetryAction(action: "install" | "login" | "update" | "rollback", recheck: boolean) {
  // Rollback exchanges two pointers. A transport failure can arrive before the
  // committed snapshot. Refresh first and require an explicit directional choice.
  return action === "rollback" || recheck ? "refresh" : action;
}
export type ProviderUpdateBanner =
  | { kind: "minimum"; minimum: string; latestVersion: string | null }
  | { kind: "update"; latestVersion: string };

/**
 * Classifies whether a provider requires an update banner, distinguishing a blocking minimum-version
 * requirement (`version_too_old`) from an ordinary available update.
 */
export function providerUpdateBanner(snapshot: ProviderSnapshot | null | undefined): ProviderUpdateBanner | null {
  if (!snapshot) return null;
  if (snapshot.status.state === "version_too_old") {
    const latest = snapshot.update && !snapshot.update.error ? snapshot.update.latestVersion?.trim() || null : null;
    return { kind: "minimum", minimum: snapshot.status.minimum, latestVersion: latest };
  }
  const info = snapshot.update;
  const latestVersion = info?.latestVersion?.trim();
  if (info && !info.error && info.hasUpdate && latestVersion) {
    return { kind: "update", latestVersion };
  }
  return null;
}

export function providerNeedsUpdate(snapshot: ProviderSnapshot | null | undefined): boolean {
  return providerUpdateBanner(snapshot) !== null;
}

/** True when an external CLI installation has an update banner and is idle (guide stays reachable beside a retry notice). */
export function canShowExternalUpdateGuide(snapshot: ProviderSnapshot | null | undefined, busy: boolean): boolean {
  return !busy && snapshot?.runtime?.source !== "managed" && providerNeedsUpdate(snapshot);
}

/** True when any enabled provider has an update or fails the minimum-version requirement. */
export function hasProviderUpdateAttention(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): boolean {
  return enabledProviders(snapshots, disabledProviders).some(providerNeedsUpdate);
}

/** First enabled provider needing an update (for sidebar shortcut navigation), with whether to expand its external guide. */
export function firstUpdateTargetProvider(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): { provider: ProviderId; expandGuide: boolean } | null {
  const target = enabledProviders(snapshots, disabledProviders).find(providerNeedsUpdate);
  if (!target) return null;
  return {
    provider: target.provider,
    expandGuide: target.runtime?.source !== "managed" && !target.runtime?.externalUpdate,
  };
}

const OFFICIAL_CLI_GUIDES: Readonly<Record<string, string>> = {
  codex: "https://developers.openai.com/codex/cli/",
  antigravity: "https://antigravity.google/cli",
  claude: "https://code.claude.com/docs/en/setup",
};

/** Official CLI upgrade/install documentation URL for built-in providers, or `null` for unknown ones. */
export function providerOfficialGuideUrl(provider: ProviderId): string | null {
  return Object.hasOwn(OFFICIAL_CLI_GUIDES, provider) ? OFFICIAL_CLI_GUIDES[provider]! : null;
}

export interface ExternalUpdateInfo {
  command: string | null;
  executable: string | null;
  guideUrl: string | null;
  managedSupported: boolean;
}

/** Resolves trusted manual-update guidance for an external (system PATH / custom path) CLI installation. */
export function resolveExternalUpdateInfo(snapshot: ProviderSnapshot): ExternalUpdateInfo {
  const command = snapshot.runtime?.updateCommand?.trim() || null;
  const statusExecutable =
    snapshot.status.state === "ready" || snapshot.status.state === "version_too_old"
      ? snapshot.status.executable
      : null;
  const executable = snapshot.runtime?.executable ?? snapshot.executable ?? statusExecutable;
  return {
    command,
    executable,
    guideUrl: providerOfficialGuideUrl(snapshot.provider),
    managedSupported: Boolean(snapshot.runtime?.managedSupported),
  };
}

/** User-facing feedback after manually running "Check for Updates" in Settings › Providers. */
export function summarizeProviderUpdateCheck(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): { message: string; tone?: "error" } {
  const enabled = enabledProviders(snapshots, disabledProviders);
  if (enabled.length === 0) {
    return { message: tr("settings.providers.checkResultNoEnabled") };
  }
  const updateCount = enabled.filter(providerNeedsUpdate).length;
  if (updateCount > 0) {
    return {
      message: trPlural(
        "settings.providers.checkResultUpdates.one",
        "settings.providers.checkResultUpdates.other",
        updateCount,
      ),
    };
  }
  const hasError = enabled.some((s) => Boolean(s.update?.error) || s.status.state === "error");
  if (hasError) {
    return { message: tr("settings.providers.checkResultPartialError"), tone: "error" };
  }
  const allConfirmedUpToDate = enabled.every((s) => isProviderUpToDate(providerCurrentVersion(s), s.update));
  if (allConfirmedUpToDate) {
    return { message: tr("settings.providers.checkResultAllUpToDate") };
  }
  return { message: tr("settings.providers.checkResultNoUpdates") };
}

/** User-facing feedback after re-checking a single provider via `providers.refresh`. */
export function summarizeProviderRefresh(snapshot: ProviderSnapshot): { message: string; tone?: "error" } {
  const display = providerDisplayName(snapshot.provider, [snapshot]);
  if (snapshot.status.state === "error") {
    return {
      message: tr("settings.providers.refreshFailed", { name: display, error: snapshot.status.message }),
      tone: "error",
    };
  }
  const ver = providerCurrentVersion(snapshot);
  return {
    message: ver
      ? tr("settings.providers.recheckDone", { name: display, version: ver })
      : tr("settings.providers.recheckDoneNoVersion", { name: display }),
  };
}
