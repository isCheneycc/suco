// Provider self-description and capability lookups from `ProviderSnapshot[]`. Pure (no NSH imports) so node:test
// covers it; components pass `providers()` so unknown or uninstalled historical providers still degrade cleanly.
import {
  resolvePermissionMode,
  SelectablePermissionMode,
  type ConfiguredMcp,
  type LiveSession,
  type McpServer,
  type PermissionMode,
  type ProviderId,
  type ProviderSnapshot,
  type ProviderUpdateErrorCode,
  type ProviderUpdateInfo,
  type Turn,
} from "@suco/protocol/client";
import { isNewerVersion } from "@suco/shared";
import { currentLocale, tr, trPlural } from "./i18n.ts";

export type ProviderCapabilities = ProviderSnapshot["capabilities"];
export type ProviderAccent = ProviderCapabilities["accent"];

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  steer: false,
  permissionModes: [],
  contextBreakdown: false,
  promptSuggestions: false,
  ultracode: false,
  directGoalClear: false,
  accent: "foreground",
  mcpStatus: true,
};

const BUILTIN_PROVIDER_NAMES: Readonly<Record<string, string>> = {
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok Build",
};

/** Capitalizes a provider id (`"gemini"` → `"Gemini"`) when no snapshot or `displayName` is available. */
export function fallbackProviderName(provider: ProviderId): string {
  if (Object.hasOwn(BUILTIN_PROVIDER_NAMES, provider)) return BUILTIN_PROVIDER_NAMES[provider]!;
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

const SELECTABLE_PERMISSION_MODES: readonly PermissionMode[] = SelectablePermissionMode.options;

function permissionModeLabel(mode: PermissionMode): string {
  switch (mode) {
    case "plan":
      return tr("picker.permission.plan");
    case "ask":
      return tr("picker.permission.ask");
    case "auto":
      return tr("picker.permission.auto");
    case "review":
      return tr("picker.permission.review");
    case "full":
      return tr("picker.permission.full");
  }
}

/**
 * Permission modes declared by `provider`, or `null` when snapshots have not loaded yet.
 * Unknown or missing providers fail closed to `[]` (`DEFAULT_CAPABILITIES.permissionModes`).
 */
export function providerPermissionModes(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): readonly PermissionMode[] | null {
  if (!provider || !snapshots) return null;
  return providerCapabilities(provider, snapshots).permissionModes;
}

/** Selectable execution permission modes natively declared by `provider`, or `null` while loading. */
export function providerSupportedSelectableModes(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): PermissionMode[] | null {
  const modes = providerPermissionModes(provider, snapshots);
  if (modes === null) return null;
  return SELECTABLE_PERMISSION_MODES.filter((mode) => modes.includes(mode));
}

export type ProviderPermissionSupport =
  | { state: "loading" }
  | { state: "exact"; mode: PermissionMode; supportedModes: readonly PermissionMode[] }
  | { state: "stricter"; mode: PermissionMode; supportedModes: readonly PermissionMode[] }
  | {
      state: "unsupported";
      reason: "not_supported" | "would_degrade_to_plan";
      supportedModes: readonly PermissionMode[];
    };

/**
 * Evaluates whether `provider` can execute `mode` using the shared protocol `resolvePermissionMode` rule.
 * Never escalates or silently degrades a write request to read-only `plan`.
 */
export function providerPermissionSupport(
  provider: ProviderId | null | undefined,
  mode: PermissionMode,
  snapshots?: readonly ProviderSnapshot[] | null,
): ProviderPermissionSupport {
  const supportedModes = providerPermissionModes(provider, snapshots);
  if (supportedModes === null) return { state: "loading" };
  const resolved = resolvePermissionMode(mode, supportedModes);
  if (resolved.kind !== "unsupported") return { state: resolved.kind, mode: resolved.mode, supportedModes };
  return { state: "unsupported", reason: resolved.reason, supportedModes };
}

/** Side chats require read-only `plan` mode support. */
export function providerSupportsSideChat(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): "loading" | "supported" | "unsupported" {
  const support = providerPermissionSupport(provider, "plan", snapshots);
  if (support.state === "loading") return "loading";
  return support.state === "unsupported" ? "unsupported" : "supported";
}

/** Formats selectable supported modes into a localized list (e.g. `"完全访问"` / `"Full access"`). */
export function formatSupportedPermissionModes(modes: readonly PermissionMode[]): string {
  const sep = currentLocale() === "en" ? ", " : "、";
  return SELECTABLE_PERMISSION_MODES.filter((mode) => modes.includes(mode))
    .map(permissionModeLabel)
    .join(sep);
}

/**
 * Concise localized restriction label when a provider supports only a strict subset of selectable execution modes
 * (e.g. `"仅支持完全访问"`), or `null` when all selectable modes are supported or still loading.
 */
export function describePermissionRestriction(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): string | null {
  const selectable = providerSupportedSelectableModes(provider, snapshots);
  if (selectable === null || selectable.length === SELECTABLE_PERMISSION_MODES.length) return null;
  if (selectable.length === 0) return tr("provider.permission.noneSupported");
  return tr("provider.permission.onlySupported", { modes: formatSupportedPermissionModes(selectable) });
}

export interface UnsupportedPermissionFeedback {
  provider: ProviderId;
  message: string;
}

/** The provider blocking submission and the message to show when the user tries to send. */
export function describeUnsupportedPermission(args: {
  provider: ProviderId | null | undefined;
  mode: PermissionMode;
  snapshots?: readonly ProviderSnapshot[] | null;
}): UnsupportedPermissionFeedback | null {
  const { provider, mode, snapshots } = args;
  if (!provider) return null;
  const support = providerPermissionSupport(provider, mode, snapshots);
  if (support.state !== "unsupported") return null;
  const name = providerDisplayName(provider, snapshots);
  if (mode === "plan") return { provider, message: tr("provider.permission.unsupportedSideChat", { name }) };
  const supported = formatSupportedPermissionModes(support.supportedModes);
  const current = permissionModeLabel(mode);
  return {
    provider,
    message: supported
      ? tr("provider.permission.unsupportedWithModes", { name, supported, current })
      : tr("provider.permission.unsupportedNone", { name, current }),
  };
}

/**
 * Shared permission check for the permission picker and submission.
 * - On Home (`hasThread === false`), validates the session-creating main model FIRST (before any worktree or
 *   thread creation), then validates the first-turn target when it uses a different provider (e.g. `@model;reply`).
 * - In an existing thread (`hasThread === true`), validates only the actual turn target.
 */
export function describeComposerPermissionIssue(args: {
  hasThread: boolean;
  sessionProvider: ProviderId | null | undefined;
  turnProvider: ProviderId | null | undefined;
  mode: PermissionMode;
  snapshots?: readonly ProviderSnapshot[] | null;
}): UnsupportedPermissionFeedback | null {
  const { hasThread, sessionProvider, turnProvider, mode, snapshots } = args;
  const target = turnProvider ?? sessionProvider;
  if (!hasThread && sessionProvider && sessionProvider !== target) {
    const issue = describeUnsupportedPermission({ provider: sessionProvider, mode, snapshots });
    if (issue) return issue;
  }
  return describeUnsupportedPermission({ provider: target, mode, snapshots });
}

/**
 * Modes listed in Settings › Permissions for one provider: its natively supported selectable modes, plus any
 * currently saved unsupported override so existing settings stay visible and explicitly flagged instead of vanishing.
 */
export function providerPermissionChoiceModes(
  provider: ProviderId,
  currentOverride: PermissionMode | null,
  snapshots?: readonly ProviderSnapshot[] | null,
): { mode: PermissionMode; supported: boolean }[] {
  const selectable = providerSupportedSelectableModes(provider, snapshots);
  const supported = selectable ?? [...SELECTABLE_PERMISSION_MODES];
  const items = supported.map((mode) => ({ mode, supported: true }));
  if (
    currentOverride !== null &&
    SELECTABLE_PERMISSION_MODES.includes(currentOverride) &&
    !supported.includes(currentOverride)
  ) {
    items.unshift({ mode: currentOverride, supported: false });
  }
  return items;
}

/**
 * Whether selecting Full Access takes effect only on the next turn because the running provider declares
 * `permissionActivation: "next_turn"`. Unknown or legacy snapshots return `false` to avoid false deferral notices.
 */
export function fullAccessStartsNextTurn(
  turn: Pick<Turn, "status" | "model"> | undefined,
  session: Pick<LiveSession, "provider" | "state" | "appliedPermissionMode"> | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
): boolean {
  if (turn?.status !== "running" || session?.state !== "open" || turn.model.provider !== session.provider) return false;
  if (session.appliedPermissionMode === null || session.appliedPermissionMode === "full") return false;
  return findProvider(snapshots, session.provider)?.capabilities.permissionActivation === "next_turn";
}

type OverviewMcpConfig = ConfiguredMcp | { state: "loading" | "unread" | "unavailable" | "failed" };

export interface McpAuthGuide {
  title: string;
  description: string;
  copyCommand: string;
}

export type ProviderMcpStatusCapability =
  | { state: "loading" }
  | { state: "supported" }
  | { state: "unsupported"; hint: string }
  | { state: "configured"; config: OverviewMcpConfig; authGuide: McpAuthGuide | null };

function configuredMcpState(
  snapshot: ProviderSnapshot,
  disabledProviders?: readonly ProviderId[] | null,
): OverviewMcpConfig {
  if (isProviderDisabled(snapshot.provider, disabledProviders)) return { state: "unavailable" };
  if (snapshot.status.state === "error" || snapshot.discoveryError !== null) return { state: "failed" };
  if (snapshot.status.state === "checking" && !snapshot.pendingSwitch) return { state: "loading" };
  if (!isProviderReadyForWork(snapshot)) return { state: "unavailable" };
  // A probe timeout may preserve a ready binding without starting discovery.
  return snapshot.configuredMcp ?? { state: snapshot.pendingSwitch ? "unavailable" : "unread" };
}

function mcpAuthGuideFor(caps: ProviderCapabilities, config: OverviewMcpConfig): McpAuthGuide | null {
  if (caps.mcpStatusHintCode !== "antigravity_acp_unsupported") return null;
  if (config.state !== "ok" || !config.servers.some((s) => s.enabled)) return null;
  return {
    title: tr("provider.mcpAuthGuide.antigravityAcpUnsupportedTitle"),
    description: tr("provider.mcpAuthGuide.antigravityAcpUnsupportedDesc"),
    copyCommand: "/mcp",
  };
}

/**
 * Resolves the overview MCP state from the active provider snapshot (open guest session first, else current
 * provider). Distinguishes loading snapshots from live support, static global config (`configuredMcp`), and
 * unsupported providers while suppressing stale entries and endless loading across disable, rebind, or failure.
 */
export function providerMcpStatusCapability(
  provider: ProviderId | null | undefined,
  snapshots?: readonly ProviderSnapshot[] | null,
  session?: Pick<LiveSession, "provider" | "state"> | null,
  disabledProviders?: readonly ProviderId[] | null,
): ProviderMcpStatusCapability {
  if (!snapshots) return { state: "loading" };
  // The Host queries an open guest runtime in preference to the main session's next model.
  const snapshot = findProvider(snapshots, session?.state === "open" ? (session.provider ?? provider) : provider);
  const caps = snapshot?.capabilities ?? DEFAULT_CAPABILITIES;
  if (caps.mcpStatus !== false) return { state: "supported" };
  if (snapshot && snapshot.configuredMcp !== undefined) {
    const config = configuredMcpState(snapshot, disabledProviders);
    return { state: "configured", config, authGuide: mcpAuthGuideFor(caps, config) };
  }
  if (caps.mcpStatusHintCode === "antigravity_acp_unsupported") {
    return { state: "unsupported", hint: tr("provider.mcpHint.antigravityAcpUnsupported") };
  }
  const hint = caps.mcpStatusHint?.trim();
  return { state: "unsupported", hint: hint || tr("provider.mcpUnsupportedDefault") };
}

interface McpServerPresentation {
  /** The login action replaces the label unless a failure or cancellation also needs attention. */
  stateLabel: string | null;
  login: "sign_in" | NonNullable<McpServer["login"]> | null;
  note: string | null;
  error: string | null;
  toolsError: string | null;
  tooltip: { text: string; detail: string | null } | null;
}

export function describeMcpServer(server: McpServer): McpServerPresentation {
  const { state, auth, inactiveReason, toolCount } = server;
  if (state === "disabled") {
    return {
      stateLabel: tr("overview.mcpState.disabled"),
      login: null,
      note: null,
      error: null,
      toolsError: null,
      tooltip: null,
    };
  }
  // Older Hosts report needs_auth without a method. An explicit "unknown" supplies no OAuth action.
  const canSignIn = auth === "not_logged_in" || (state === "needs_auth" && (auth === "oauth" || auth === undefined));
  const login = server.login ?? (canSignIn ? "sign_in" : null);
  const fault = state === "failed" || (state === "unknown" && inactiveReason === "cancelled");
  let stateLabel: string | null =
    state === "unknown" && inactiveReason
      ? tr(`overview.mcpInactive.${inactiveReason}`)
      : tr(`overview.mcpState.${state}`);
  let note: string | null = null;
  let tooltipText: string | null = null;
  if (login === "refresh_failed") {
    const prompt = tr("overview.mcpLoginRefreshFailed");
    if (fault) note = prompt;
    else stateLabel = prompt;
  } else if (login) {
    if (!fault) stateLabel = null;
    // Pending includes the refresh after a successful login. The previous auth status is stale.
    if (login === "sign_in") {
      tooltipText =
        state === "connected"
          ? tr("overview.mcpConnectedTooltip.not_logged_in")
          : tr("overview.mcpNeedsAuthTooltip.oauth");
    }
  } else if (state === "needs_auth") {
    stateLabel = tr("overview.mcpNeedsAuthManual");
    const method = auth === "bearer_token" || auth === "unsupported" ? auth : "unknown";
    note = tr(`overview.mcpNeedsAuthTooltip.${method}`);
  } else if (auth === "oauth" || auth === "bearer_token") {
    tooltipText = tr(`overview.mcpAuthTooltip.${auth}`);
  } else if (state === "connected") {
    tooltipText =
      auth === undefined ? tr("overview.mcpConnectedTooltip.unchecked") : tr("overview.mcpConnectedTooltip.unreported");
  }

  const toolsError = server.toolsError ? tr("overview.mcpToolsError", { error: server.toolsError }) : null;
  const detail =
    tooltipText && state === "connected" && toolCount !== null && !toolsError
      ? trPlural("overview.mcpToolCount.one", "overview.mcpToolCount.other", toolCount)
      : null;
  const tooltip = tooltipText ? { text: tooltipText, detail } : null;
  return { stateLabel, login, note, error: server.error, toolsError, tooltip };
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

/** True when the provider detected an account or CLI source change and pauses new work until rebind completes. */
export function isProviderRebindPending(snapshot: Pick<ProviderSnapshot, "pendingSwitch"> | null | undefined): boolean {
  const pending = snapshot?.pendingSwitch;
  return pending?.reason === "account" || pending?.reason === "source";
}

/**
 * True when `snapshot` can accept new work (new sessions, models, commands, quota):
 * - `pendingSwitch.reason === "version"` stays ready on the existing binding.
 * - `pendingSwitch.reason === "account" | "source"` pauses new work so stale state is never reused.
 */
export function isProviderReadyForWork(
  snapshot: Pick<ProviderSnapshot, "status" | "pendingSwitch"> | null | undefined,
): boolean {
  return snapshot?.status.state === "ready" && !isProviderRebindPending(snapshot);
}

/**
 * Installed CLI version on disk when known: prefers `pendingSwitch.detectedVersion` over the older running
 * `status.version` while a version switch waits for active work to become idle.
 */
export function providerInstalledVersion(snapshot: ProviderSnapshot | null | undefined): string | null {
  if (!snapshot) return null;
  if (snapshot.pendingSwitch?.reason === "version") {
    const detected = snapshot.pendingSwitch.detectedVersion.trim();
    if (detected) return detected;
  }
  return providerCurrentVersion(snapshot);
}

/**
 * Localized detail line for `snapshot.pendingSwitch`, or `null` when no switch is pending.
 */
export function providerPendingSwitchDetail(
  snapshot: Pick<ProviderSnapshot, "pendingSwitch"> | null | undefined,
): string | null {
  const pending = snapshot?.pendingSwitch;
  if (!pending) return null;
  if (pending.reason === "version") {
    return tr("settings.providers.pendingVersionDetail", { version: pending.detectedVersion });
  }
  if (pending.reason === "account") {
    return tr("settings.providers.pendingAccountDetail");
  }
  return tr("settings.providers.pendingSourceDetail");
}

/**
 * Localized block reason when a new submission targets a provider whose account or CLI source changed.
 * Version-only `pendingSwitch` continues on the existing binding and returns `null`.
 */
export function describeProviderRebindBlock(
  provider: ProviderId | null | undefined,
  snapshots: readonly ProviderSnapshot[] | null | undefined,
): string | null {
  if (!provider || !snapshots) return null;
  const snapshot = findProvider(snapshots, provider);
  if (!isProviderRebindPending(snapshot)) return null;
  const name = providerDisplayName(provider, snapshots);
  return snapshot!.pendingSwitch!.reason === "account"
    ? tr("provider.rebindBlockedAccount", { name })
    : tr("provider.rebindBlockedSource", { name });
}

/**
 * True only when `snapshot.update` reports a newer upstream release AND the actual installed version on disk
 * (including `pendingSwitch.detectedVersion`) is confirmed behind upstream. Suppressed while an account/source
 * rebind is pending so stale pre-rebind update info never renders a spurious upgrade entry.
 */
export function providerHasAvailableUpdate(snapshot: ProviderSnapshot | null | undefined): boolean {
  if (!snapshot || isProviderRebindPending(snapshot)) return false;
  const info = snapshot.update;
  const latestVersion = info?.latestVersion?.trim();
  if (!info || info.error || !info.hasUpdate || !latestVersion) return false;
  const installed = providerInstalledVersion(snapshot);
  // The Host also supports providers that publish update information before a local version is known.
  return !installed || isNewerVersion(installed, latestVersion);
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
 * True only when both the local installed version and upstream version are known, no update is pending,
 * and no runtime switch is awaiting idle completion. Never reports "up to date" for uninstalled, errored,
 * pending-switch, or version-unknown providers.
 */
export function isProviderUpToDate(
  currentVersion: string | null,
  info: ProviderUpdateInfo | null | undefined,
  pendingSwitch?: ProviderSnapshot["pendingSwitch"],
): boolean {
  if (pendingSwitch) return false;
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

/** Enabled providers whose last update check succeeded and confirmed a newer upstream CLI version than installed. */
export function updatableProviders(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): UpdatableProvider[] {
  const result: UpdatableProvider[] = [];
  for (const snapshot of enabledProviders(snapshots, disabledProviders)) {
    if (!providerHasAvailableUpdate(snapshot)) continue;
    const latestVersion = snapshot.update!.latestVersion!.trim();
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
  if (providerHasAvailableUpdate(snapshot)) {
    return { kind: "update", latestVersion: snapshot.update!.latestVersion!.trim() };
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
  grok: "https://docs.grok.com/build/cli",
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
  if (enabled.some(isProviderRebindPending)) {
    return { message: tr("settings.providers.checkResultPendingRebind") };
  }
  if (enabled.some((s) => s.pendingSwitch?.reason === "version")) {
    return { message: tr("settings.providers.checkResultPendingVersion") };
  }
  const allConfirmedUpToDate = enabled.every((s) =>
    isProviderUpToDate(providerCurrentVersion(s), s.update, s.pendingSwitch),
  );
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
  if (snapshot.pendingSwitch?.reason === "version") {
    return {
      message: tr("settings.providers.recheckPendingVersion", {
        name: display,
        version: snapshot.pendingSwitch.detectedVersion,
      }),
    };
  }
  if (snapshot.pendingSwitch?.reason === "account") {
    return { message: tr("settings.providers.recheckPendingAccount", { name: display }) };
  }
  if (snapshot.pendingSwitch?.reason === "source") {
    return { message: tr("settings.providers.recheckPendingSource", { name: display }) };
  }
  const ver = providerCurrentVersion(snapshot);
  return {
    message: ver
      ? tr("settings.providers.recheckDone", { name: display, version: ver })
      : tr("settings.providers.recheckDoneNoVersion", { name: display }),
  };
}
