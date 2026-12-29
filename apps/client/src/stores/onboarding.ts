// Pure state derivation, bridge validation, and lifecycle helpers for the 3-step onboarding & connect flow.
// Zero NSH/Node imports so both QuickJS client and node:test execute the exact same rules.
import { z } from "zod";
import { ProviderId, type ProviderSnapshot } from "@suco/protocol/client";
import {
  isProviderDisabled,
  isProviderReadyForWork,
  isProviderRebindPending,
  providerDisplayName,
  providerPendingSwitchDetail,
} from "./providerMeta.ts";
import { currentLocale, tr } from "./i18n.ts";

export type OnboardingMode = "first_launch" | "replay" | "connect";
export type OnboardingStep = 0 | 1 | 2;
export type OnboardingDismissAction = "complete" | "later" | "close";
export type OnboardingProviderIcon = "codex" | "antigravity" | "grok" | "generic";
export type OnboardingProviderState =
  | "checking"
  | "ready"
  | "not_installed"
  | "not_logged_in"
  | "version_too_old"
  | "error"
  | "disabled";
export type OnboardingProviderTone = "ready" | "checking" | "warning" | "error" | "muted";
export type OnboardingSummaryKind = "ready" | "login" | "upgrade" | "error" | "disabled" | "checking" | "install";

/** Providers presented and evaluated by onboarding & connect flows. */
export const ONBOARDING_PROVIDERS: readonly ProviderId[] = ["codex", "antigravity", "grok"];

export function isOnboardingProvider(provider: ProviderId): boolean {
  return ONBOARDING_PROVIDERS.includes(provider);
}

/** Filters Host snapshots to the onboarding provider set while preserving canonical order. */
export function filterOnboardingSnapshots(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
): ProviderSnapshot[] | null {
  if (!snapshots) return null;
  const byId = new Map<ProviderId, ProviderSnapshot>();
  for (const s of snapshots) {
    if (isOnboardingProvider(s.provider)) byId.set(s.provider, s);
  }
  const ordered: ProviderSnapshot[] = [];
  for (const id of ONBOARDING_PROVIDERS) {
    const snap = byId.get(id);
    if (snap) ordered.push(snap);
  }
  return ordered;
}

export interface OnboardingProviderRow {
  id: ProviderId;
  name: string;
  icon: OnboardingProviderIcon;
  state: OnboardingProviderState;
  tone: OnboardingProviderTone;
  statusLabel: string;
  meta: string | null;
  detail: string | null;
  setupHint: string | null;
  setupCommand: string | null;
}

export interface OnboardingRefreshError {
  message: string;
  /** `snapshot.updatedAt` observed for this provider when the failed refresh ran, or `null` if none was loaded yet. */
  snapshotUpdatedAt: number | null;
  /** Orchestration subscription generation when the failed refresh started; a newer generation (reconnect) clears stale RPC failures. */
  connectionGeneration?: number;
}

export interface OnboardingProvidersSummary {
  loaded: boolean;
  items: OnboardingProviderRow[];
  hasReady: boolean;
  checkingAny: boolean;
  refreshableIds: ProviderId[];
  nonReadyRefreshableIds: ProviderId[];
  summaryKind: OnboardingSummaryKind;
  summaryTitle: string;
  summarySubtitle: string;
}

export interface OnboardingStrings {
  skipDemo: string;
  replay: string;
  next: string;
  back: string;
  pause: string;
  play: string;
  later: string;
  backToNewSession: string;
  start: string;
  closeLabel: string;
  eclipseLabel: string;
  demoNavLabel: string;
  demoDirectTab: string;
  demoDelegateTab: string;
  demoSwitchTab: string;
  demoDirectTitle: string;
  demoDelegateTitle: string;
  demoSwitchTitle: string;
  demoDirectDesc: string;
  demoDelegateDesc: string;
  demoSwitchDesc: string;
  demoPlaceholder: string;
  demoPermission: string;
  demoPopupAuto: string;
  demoTurnOnly: string;
  demoTaskLabel: string;
  demoTaskRunning: string;
  demoTaskDone: string;
  demoSwatchPrimary: string;
  demoSwatchSecondary: string;
  demoSwitchLog: string;
  demoMsg1Prefix: string;
  demoMsg1Accent: string;
  demoMsg1Suffix: string;
  demoMsg2User: string;
  demoMsg3Neon: string;
  demoMsg4User: string;
  demoMsg5Astra: string;
  demoMsg6Astra: string;
  demoMsg7User: string;
  demoMsg8Neon: string;
  noProviders: string;
  recheck: string;
  retry: string;
  installAction: string;
  loginAction: string;
  upgradeAction: string;
  collapseAction: string;
  statusChecking: string;
  statusReadyShort: string;
  statusNotInstalled: string;
  statusNotLoggedInMini: string;
  statusVersionTooOldShort: string;
  statusError: string;
  statusDisabledMini: string;
  checkingInstallTemplate: string;
  checkingLoginTemplate: string;
  checkingGenericTemplate: string;
  loginCmdPrompt: string;
  upgradeCmdPromptTemplate: string;
  copyCommand: string;
  copiedCommand: string;
  installGuideBtn: string;
  loginGuideBtn: string;
  upgradeGuideBtn: string;
  guideInstallTitleTemplate: string;
  guideLoginTitleTemplate: string;
  guideUpgradeTitleTemplate: string;
  guideInstallStep1Npm: string;
  guideInstallStep1Plain: string;
  guideInstallStep2Template: string;
  guideInstallStep3: string;
  guideLoginStep1: string;
  guideLoginStep2Template: string;
  guideLoginStep3: string;
  guideUpgradeStep1: string;
  guideUpgradeStep2Template: string;
  guideUpgradeStep3: string;
  guideGotIt: string;
  replayRowTemplate: string;
}

export interface OnboardingProviderSetup {
  action: "install" | "login" | "cancel";
  label: string;
  message: string;
  manual: string;
  disabled: boolean;
}

export interface OnboardingWebState {
  locale: "zh-CN" | "en";
  version: string;
  mode: OnboardingMode;
  initialStep: OnboardingStep;
  reduceMotion: boolean;
  /** Left safe-area inset in CSS px for macOS window traffic lights (0 in macOS native fullscreen). */
  safeLeft: number;
  providersLoaded: boolean;
  providers: OnboardingProviderRow[];
  hasReady: boolean;
  checkingAny: boolean;
  canRecheck: boolean;
  providersError: string | null;
  recheckNotice: string | null;
  summaryKind: OnboardingSummaryKind;
  summaryTitle: string;
  summarySubtitle: string;
  /** Per-provider native setup action (e.g. Antigravity managed install / login, Grok CLI login). */
  providerSetups?: Partial<Record<ProviderId, OnboardingProviderSetup>>;
  /** Legacy alias kept for Antigravity callers. */
  agySetup?: OnboardingProviderSetup | null;
  strings: OnboardingStrings;
}

export const ONBOARDING_MESSAGE_MAX_BYTES = 4096;

const NonceSchema = z.string().min(16).max(128);
const RequestIdSchema = z.string().min(1).max(64);
const StepSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);

const OnboardingWebMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ nonce: NonceSchema, type: z.literal("ready") }),
  z.strictObject({ nonce: NonceSchema, type: z.literal("step"), step: StepSchema }),
  z.strictObject({ nonce: NonceSchema, type: z.literal("complete") }),
  z.strictObject({ nonce: NonceSchema, type: z.literal("later") }),
  z.strictObject({ nonce: NonceSchema, type: z.literal("close") }),
  z.strictObject({ nonce: NonceSchema, type: z.literal("recheck") }),
  z.strictObject({ nonce: NonceSchema, type: z.literal("agySetup"), action: z.enum(["install", "login", "cancel"]) }),
  z.strictObject({
    nonce: NonceSchema,
    type: z.literal("providerSetup"),
    provider: ProviderId,
    action: z.enum(["install", "login", "cancel"]),
  }),
  z.strictObject({ nonce: NonceSchema, type: z.literal("recheckProvider"), provider: ProviderId }),
  z.strictObject({
    nonce: NonceSchema,
    type: z.literal("copySetup"),
    provider: ProviderId,
    requestId: RequestIdSchema,
  }),
  z.strictObject({ nonce: NonceSchema, type: z.literal("pageError"), message: z.string().max(512) }),
]);

export type OnboardingWebMessage = z.infer<typeof OnboardingWebMessageSchema>;

/** Validates a raw message posted from the isolated onboarding WebView against schema and mount nonce. */
export function parseOnboardingWebMessage(raw: string, expectedNonce: string): OnboardingWebMessage | null {
  if (
    !expectedNonce ||
    raw.length > ONBOARDING_MESSAGE_MAX_BYTES ||
    new TextEncoder().encode(raw).length > ONBOARDING_MESSAGE_MAX_BYTES
  ) {
    return null;
  }
  try {
    const parsed = OnboardingWebMessageSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.nonce !== expectedNonce) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function providerIconKind(provider: ProviderId): OnboardingProviderIcon {
  if (provider === "codex" || provider === "antigravity" || provider === "grok") return provider;
  return "generic";
}

/** True only when Host is connected, snapshots have loaded, and at least one enabled onboarding provider is ready. */
export function canStartOnboarding(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
  hostReady = true,
): boolean {
  if (!hostReady) return false;
  const scoped = filterOnboardingSnapshots(snapshots);
  if (!scoped) return false;
  return scoped.some((s) => !isProviderDisabled(s.provider, disabledProviders) && isProviderReadyForWork(s));
}

export type FocusRecheckDecision =
  | { action: "run_now"; delayMs: 0 }
  | { action: "defer_until_idle"; delayMs: 0 }
  | { action: "schedule_cooldown"; delayMs: number }
  | { action: "skip"; delayMs: 0 };

/**
 * Decides how a window-focus return event on onboarding should be handled:
 * - Only runs on the Step 3 config view when Host is ready.
 * - Coalesces returns while a batch is already in flight (`defer_until_idle`).
 * - Respects cooldown without dropping the pending focus return (`schedule_cooldown`).
 */
export function decideFocusRecheck(input: {
  onConfigView: boolean;
  hostReady: boolean;
  rechecking: boolean;
  hasNonReadyTargets: boolean;
  now: number;
  lastAutoRecheckAt: number;
  cooldownMs: number;
}): FocusRecheckDecision {
  if (!input.onConfigView || !input.hostReady) {
    return { action: "skip", delayMs: 0 };
  }
  if (input.rechecking) {
    return { action: "defer_until_idle", delayMs: 0 };
  }
  if (!input.hasNonReadyTargets) {
    return { action: "skip", delayMs: 0 };
  }
  const elapsed = input.now - input.lastAutoRecheckAt;
  if (input.lastAutoRecheckAt > 0 && elapsed < input.cooldownMs) {
    return { action: "schedule_cooldown", delayMs: input.cooldownMs - elapsed };
  }
  return { action: "run_now", delayMs: 0 };
}

/**
 * True on the Home (new session) view when provider snapshots have settled and zero onboarding providers are ready.
 * Avoids flashing the connect banner while initial checks are still in progress or before snapshots load.
 */
export function needsHomeProviderConnect(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
): boolean {
  const scoped = filterOnboardingSnapshots(snapshots);
  if (!scoped) return false;
  const enabled = scoped.filter((s) => !isProviderDisabled(s.provider, disabledProviders));
  if (enabled.some((s) => s.status.state === "ready")) return false;
  if (enabled.length > 0 && enabled.every((s) => s.status.state === "checking")) return false;
  return true;
}

/** Looks up the trusted setup command for an onboarding provider snapshot on the native side (never trusts WebView strings). */
export function resolveSetupCommand(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  provider: ProviderId,
  disabledProviders?: readonly ProviderId[] | null,
): string | null {
  if (!isOnboardingProvider(provider) || !snapshots || isProviderDisabled(provider, disabledProviders)) return null;
  const snapshot = snapshots.find((s) => s.provider === provider);
  if (!snapshot?.setup) return null;
  switch (snapshot.status.state) {
    case "not_installed":
      return snapshot.setup.install || null;
    case "not_logged_in":
      return snapshot.setup.login || null;
    case "version_too_old":
      return snapshot.setup.upgrade || null;
    default:
      return null;
  }
}

/**
 * Returns true only while a refresh RPC failure still applies to `snapshot` on the same connection generation.
 * A newer `snapshot.updatedAt` or a reconnect (`currentConnectionGeneration` advanced) supersedes the stale failure.
 */
export function isRefreshErrorActive(
  error: OnboardingRefreshError | undefined,
  snapshot: ProviderSnapshot,
  currentConnectionGeneration?: number,
): boolean {
  if (!error) return false;
  if (
    currentConnectionGeneration !== undefined &&
    error.connectionGeneration !== undefined &&
    currentConnectionGeneration !== error.connectionGeneration
  ) {
    return false;
  }
  if (error.snapshotUpdatedAt !== null && snapshot.updatedAt > error.snapshotUpdatedAt) return false;
  if (error.snapshotUpdatedAt === null && snapshot.status.state === "ready") return false;
  return true;
}

const STATE_SORT_RANK: Record<OnboardingProviderState, number> = {
  ready: 0,
  error: 1,
  not_logged_in: 2,
  version_too_old: 3,
  not_installed: 4,
  checking: 5,
  disabled: 6,
};

function joinNames(names: readonly string[]): string {
  const sep = currentLocale() === "en" ? ", " : "、";
  return names.join(sep);
}

function resolveSummary(
  loaded: boolean,
  items: readonly OnboardingProviderRow[],
  hasReady: boolean,
  checkingAny: boolean,
  offlineError: string | null,
): { kind: OnboardingSummaryKind; title: string; subtitle: string } {
  if (offlineError) {
    return {
      kind: "error",
      title: tr("onboarding.summaryErrorTitle"),
      subtitle: tr("onboarding.summaryErrorGenericSubtitle"),
    };
  }
  if (!loaded) {
    return {
      kind: "checking",
      title: tr("onboarding.providersTitle"),
      subtitle: tr("onboarding.summaryCheckingSubtitle"),
    };
  }
  if (hasReady) {
    const readyNames = items.filter((item) => item.state === "ready").map((item) => item.name);
    return {
      kind: "ready",
      title: tr("onboarding.summaryReadyTitle"),
      subtitle: tr("onboarding.summaryReadySubtitle", { names: joinNames(readyNames) }),
    };
  }
  if (items.length === 0) {
    return {
      kind: "install",
      title: tr("onboarding.summaryInstallTitle"),
      subtitle: tr("onboarding.summaryInstallSubtitle"),
    };
  }
  if (items.some((item) => item.state === "not_logged_in")) {
    return {
      kind: "login",
      title: tr("onboarding.summaryLoginTitle"),
      subtitle: tr("onboarding.summaryLoginSubtitle"),
    };
  }
  if (items.some((item) => item.state === "version_too_old")) {
    return {
      kind: "upgrade",
      title: tr("onboarding.summaryUpgradeTitle"),
      subtitle: tr("onboarding.summaryUpgradeSubtitle"),
    };
  }
  const errored = items.filter((item) => item.state === "error");
  if (errored.length > 0) {
    return {
      kind: "error",
      title: tr("onboarding.summaryErrorTitle"),
      subtitle:
        errored.length === 1
          ? tr("onboarding.summaryErrorSingleSubtitle", { name: errored[0]!.name })
          : tr("onboarding.summaryErrorGenericSubtitle"),
    };
  }
  if (items.every((item) => item.state === "disabled")) {
    return {
      kind: "disabled",
      title: tr("onboarding.summaryDisabledTitle"),
      subtitle: tr("onboarding.summaryDisabledSubtitle"),
    };
  }
  if (checkingAny && items.every((item) => item.state === "checking" || item.state === "disabled")) {
    return {
      kind: "checking",
      title: tr("onboarding.providersTitle"),
      subtitle: tr("onboarding.summaryCheckingSubtitle"),
    };
  }
  return {
    kind: "install",
    title: tr("onboarding.summaryInstallTitle"),
    subtitle: tr("onboarding.summaryInstallSubtitle"),
  };
}

/** Projects real Host provider snapshots (Codex & Antigravity only) + live refresh status into sorted Step 3 rows. */
export function deriveOnboardingProviders(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  disabledProviders?: readonly ProviderId[] | null,
  refreshingIds?: ReadonlySet<ProviderId> | null,
  refreshErrors?: ReadonlyMap<ProviderId, OnboardingRefreshError> | null,
  currentConnectionGeneration?: number,
  offlineError: string | null = null,
): OnboardingProvidersSummary {
  const scoped = filterOnboardingSnapshots(snapshots);
  if (!scoped) {
    const summary = resolveSummary(false, [], false, true, offlineError);
    return {
      loaded: false,
      items: [],
      hasReady: false,
      checkingAny: true,
      refreshableIds: [],
      nonReadyRefreshableIds: [],
      summaryKind: summary.kind,
      summaryTitle: summary.title,
      summarySubtitle: summary.subtitle,
    };
  }

  const items: OnboardingProviderRow[] = [];
  const refreshableIds: ProviderId[] = [];
  const nonReadyRefreshableIds: ProviderId[] = [];
  let hasReady = false;
  let checkingAny = false;

  for (const snapshot of scoped) {
    const id = snapshot.provider;
    const name = providerDisplayName(id, [snapshot]);
    const icon = providerIconKind(id);
    const disabled = isProviderDisabled(id, disabledProviders);

    if (disabled) {
      items.push({
        id,
        name,
        icon,
        state: "disabled",
        tone: "muted",
        statusLabel: tr("onboarding.statusDisabled"),
        meta: null,
        detail: null,
        setupHint: null,
        setupCommand: null,
      });
      continue;
    }

    refreshableIds.push(id);
    const refreshing = refreshingIds?.has(id) ?? false;
    const rawRefreshError = refreshErrors?.get(id);
    const refreshError = isRefreshErrorActive(rawRefreshError, snapshot, currentConnectionGeneration)
      ? rawRefreshError!.message
      : null;

    if (refreshing || snapshot.status.state === "checking") {
      checkingAny = true;
      nonReadyRefreshableIds.push(id);
      items.push({
        id,
        name,
        icon,
        state: "checking",
        tone: "checking",
        statusLabel: tr("onboarding.statusChecking"),
        meta: null,
        detail: null,
        setupHint: null,
        setupCommand: null,
      });
      continue;
    }

    if (refreshError) {
      nonReadyRefreshableIds.push(id);
      items.push({
        id,
        name,
        icon,
        state: "error",
        tone: "error",
        statusLabel: tr("onboarding.statusError"),
        meta: null,
        detail: refreshError,
        setupHint: null,
        setupCommand: null,
      });
      continue;
    }

    if (isProviderRebindPending(snapshot)) {
      nonReadyRefreshableIds.push(id);
      items.push({
        id,
        name,
        icon,
        state: "checking",
        tone: "warning",
        statusLabel: tr("settings.providers.statusRebindPending"),
        meta: null,
        detail: providerPendingSwitchDetail(snapshot),
        setupHint: null,
        setupCommand: null,
      });
      continue;
    }

    const s = snapshot.status;
    switch (s.state) {
      case "ready": {
        hasReady = true;
        const version = s.version ? `v${s.version}` : null;
        const account = s.account.label?.trim() || null;
        const meta = [version, account].filter(Boolean).join(" · ") || null;
        items.push({
          id,
          name,
          icon,
          state: "ready",
          tone: "ready",
          statusLabel: tr("onboarding.statusReadyShort"),
          meta,
          detail: null,
          setupHint: null,
          setupCommand: null,
        });
        break;
      }
      case "not_installed": {
        nonReadyRefreshableIds.push(id);
        const command = snapshot.setup?.install?.trim() || null;
        items.push({
          id,
          name,
          icon,
          state: "not_installed",
          tone: "warning",
          statusLabel: tr("onboarding.statusNotInstalled"),
          meta: null,
          detail: s.message.trim() || null,
          setupHint: command
            ? id === "antigravity"
              ? tr("onboarding.agyInstallHint")
              : tr("onboarding.installCmdPrompt", { name })
            : null,
          setupCommand: command,
        });
        break;
      }
      case "not_logged_in": {
        nonReadyRefreshableIds.push(id);
        const command = snapshot.setup?.login?.trim() || null;
        items.push({
          id,
          name,
          icon,
          state: "not_logged_in",
          tone: "warning",
          statusLabel: tr("onboarding.statusNotLoggedIn"),
          meta: s.version ? `v${s.version}` : null,
          detail: s.message.trim() || null,
          setupHint: command ? tr("onboarding.loginHint") : null,
          setupCommand: command,
        });
        break;
      }
      case "version_too_old": {
        nonReadyRefreshableIds.push(id);
        const command = snapshot.setup?.upgrade?.trim() || null;
        items.push({
          id,
          name,
          icon,
          state: "version_too_old",
          tone: "warning",
          statusLabel: tr("onboarding.statusVersionTooOldShort"),
          meta: s.version ? `v${s.version}` : null,
          detail: tr("onboarding.statusVersionTooOld", { version: s.version, minimum: s.minimum }),
          setupHint: command ? tr("onboarding.upgradeHint") : null,
          setupCommand: command,
        });
        break;
      }
      case "error": {
        nonReadyRefreshableIds.push(id);
        items.push({
          id,
          name,
          icon,
          state: "error",
          tone: "error",
          statusLabel: tr("onboarding.statusError"),
          meta: null,
          detail: s.message.trim() || null,
          setupHint: null,
          setupCommand: null,
        });
        break;
      }
    }
  }

  const sorted = items.toSorted((a, b) => {
    const diff = STATE_SORT_RANK[a.state] - STATE_SORT_RANK[b.state];
    if (diff !== 0) return diff;
    return ONBOARDING_PROVIDERS.indexOf(a.id) - ONBOARDING_PROVIDERS.indexOf(b.id);
  });

  const effectiveHasReady = hasReady && !offlineError;
  const summary = resolveSummary(true, sorted, effectiveHasReady, checkingAny, offlineError);

  return {
    loaded: true,
    items: sorted,
    hasReady: effectiveHasReady,
    checkingAny,
    refreshableIds,
    nonReadyRefreshableIds,
    summaryKind: summary.kind,
    summaryTitle: summary.title,
    summarySubtitle: summary.subtitle,
  };
}

/**
 * Determines persistence side effects when onboarding is dismissed.
 * - First launch: persists `settings.onboarded = true` on Start, Later, or normal close.
 * - Replay / Connect: only closes the overlay; never mutates `settings.onboarded`.
 */
export function onboardingDismissEffect(
  mode: OnboardingMode,
  _action: OnboardingDismissAction,
): { persistOnboarded: boolean; closeReplay: boolean } {
  if (mode === "replay" || mode === "connect") {
    return { persistOnboarded: false, closeReplay: true };
  }
  return { persistOnboarded: true, closeReplay: false };
}

/** Collects all localized strings for the onboarding WebView from the active locale. */
export function buildOnboardingStrings(): OnboardingStrings {
  return {
    skipDemo: tr("onboarding.skipDemo"),
    replay: tr("onboarding.replay"),
    next: tr("onboarding.next"),
    back: tr("onboarding.back"),
    pause: tr("onboarding.pause"),
    play: tr("onboarding.play"),
    later: tr("onboarding.later"),
    backToNewSession: tr("onboarding.backToNewSession"),
    start: tr("onboarding.start"),
    closeLabel: tr("onboarding.closeLabel"),
    eclipseLabel: tr("onboarding.eclipseLabel"),
    demoNavLabel: tr("onboarding.demoNavLabel"),
    demoDirectTab: tr("onboarding.demoDirectTab"),
    demoDelegateTab: tr("onboarding.demoDelegateTab"),
    demoSwitchTab: tr("onboarding.demoSwitchTab"),
    demoDirectTitle: tr("onboarding.demoDirectTitle"),
    demoDelegateTitle: tr("onboarding.demoDelegateTitle"),
    demoSwitchTitle: tr("onboarding.demoSwitchTitle"),
    demoDirectDesc: tr("onboarding.demoDirectDesc"),
    demoDelegateDesc: tr("onboarding.demoDelegateDesc"),
    demoSwitchDesc: tr("onboarding.demoSwitchDesc"),
    demoPlaceholder: tr("composer.placeholderIdle"),
    demoPermission: tr("picker.permission.auto"),
    demoPopupAuto: tr("onboarding.demoPopupAuto"),
    demoTurnOnly: tr("onboarding.demoTurnOnly"),
    demoTaskLabel: tr("onboarding.demoTaskLabel"),
    demoTaskRunning: tr("onboarding.demoTaskRunning"),
    demoTaskDone: tr("onboarding.demoTaskDone"),
    demoSwatchPrimary: tr("onboarding.demoSwatchPrimary"),
    demoSwatchSecondary: tr("onboarding.demoSwatchSecondary"),
    demoSwitchLog: tr("onboarding.demoSwitchLog", { from: "Astra" }),
    demoMsg1Prefix: tr("onboarding.demoMsg1Prefix"),
    demoMsg1Accent: tr("onboarding.demoMsg1Accent"),
    demoMsg1Suffix: tr("onboarding.demoMsg1Suffix"),
    demoMsg2User: tr("onboarding.demoMsg2User"),
    demoMsg3Neon: tr("onboarding.demoMsg3Neon"),
    demoMsg4User: tr("onboarding.demoMsg4User"),
    demoMsg5Astra: tr("onboarding.demoMsg5Astra"),
    demoMsg6Astra: tr("onboarding.demoMsg6Astra"),
    demoMsg7User: tr("onboarding.demoMsg7User"),
    demoMsg8Neon: tr("onboarding.demoMsg8Neon"),
    noProviders: tr("onboarding.noProviders"),
    recheck: tr("onboarding.recheck"),
    retry: tr("onboarding.retry"),
    installAction: tr("onboarding.installAction"),
    loginAction: tr("onboarding.loginAction"),
    upgradeAction: tr("onboarding.upgradeAction"),
    collapseAction: tr("onboarding.collapseAction"),
    statusChecking: tr("onboarding.statusChecking"),
    statusReadyShort: tr("onboarding.statusReadyShort"),
    statusNotInstalled: tr("onboarding.statusNotInstalled"),
    statusNotLoggedInMini: tr("onboarding.statusNotLoggedInMini"),
    statusVersionTooOldShort: tr("onboarding.statusVersionTooOldShort"),
    statusError: tr("onboarding.statusError"),
    statusDisabledMini: tr("onboarding.statusDisabledMini"),
    checkingInstallTemplate: tr("onboarding.checkingInstall", { name: "__NAME__" }),
    checkingLoginTemplate: tr("onboarding.checkingLogin", { name: "__NAME__" }),
    checkingGenericTemplate: tr("onboarding.checkingGeneric", { name: "__NAME__" }),
    loginCmdPrompt: tr("onboarding.loginCmdPrompt"),
    upgradeCmdPromptTemplate: tr("onboarding.upgradeCmdPrompt", { name: "__NAME__" }),
    copyCommand: tr("onboarding.copyCommand"),
    copiedCommand: tr("onboarding.copiedCommand"),
    installGuideBtn: tr("onboarding.installGuideBtn"),
    loginGuideBtn: tr("onboarding.loginGuideBtn"),
    upgradeGuideBtn: tr("onboarding.upgradeGuideBtn"),
    guideInstallTitleTemplate: tr("onboarding.guideInstallTitle", { name: "__NAME__" }),
    guideLoginTitleTemplate: tr("onboarding.guideLoginTitle", { name: "__NAME__" }),
    guideUpgradeTitleTemplate: tr("onboarding.guideUpgradeTitle", { name: "__NAME__" }),
    guideInstallStep1Npm: tr("onboarding.guideInstallStep1Npm"),
    guideInstallStep1Plain: tr("onboarding.guideInstallStep1Plain"),
    guideInstallStep2Template: tr("onboarding.guideInstallStep2", { name: "__NAME__" }),
    guideInstallStep3: tr("onboarding.guideInstallStep3"),
    guideLoginStep1: tr("onboarding.guideLoginStep1"),
    guideLoginStep2Template: tr("onboarding.guideLoginStep2", { name: "__NAME__" }),
    guideLoginStep3: tr("onboarding.guideLoginStep3"),
    guideUpgradeStep1: tr("onboarding.guideUpgradeStep1"),
    guideUpgradeStep2Template: tr("onboarding.guideUpgradeStep2", { name: "__NAME__" }),
    guideUpgradeStep3: tr("onboarding.guideUpgradeStep3"),
    guideGotIt: tr("onboarding.guideGotIt"),
    replayRowTemplate: tr("onboarding.replayRowLabel", { name: "__NAME__", status: "__STATUS__" }),
  };
}

/** Escapes JSON for safe inline embedding inside a `<script>` tag. */
export function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}
