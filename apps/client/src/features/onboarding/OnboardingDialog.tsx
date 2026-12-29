// First-launch and replayable 3-step onboarding dialog:
// 1) Eclipse -> Suco welcome animation (no subtitle), 2) local 3-mode collaboration demo,
// 3) real local Provider detection with ready-row particle effects and setup help.
// Persists `settings.onboarded = true` only on first-launch Start / Later / normal close;
// replay from Settings › About never mutates `settings.onboarded`, projects, or sessions.
import { randomBytes } from "crypto";
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  WebView,
  type WebViewRef,
  windowSize,
} from "nsh";
import { Dialog } from "nsh/base";
import type { ProviderId, ProviderSnapshot } from "@suco/protocol/client";
import { Button, ProviderIcon, ToastHost } from "../../components/index.ts";
import { uiFont, uiText } from "../../platform/fonts.ts";
import { activeLocale, t } from "../../platform/i18n.ts";
import { ModalMark } from "../../platform/modals.ts";
import { APP_VERSION } from "../../platform/version.ts";
import { controlsInset } from "../../platform/windowControls.ts";
import { describeConnectionError } from "../../services/connectionErrors.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { onOrchestrationReset, orchestration, orchestrationSync, providers } from "../../stores/host.ts";
import {
  buildOnboardingStrings,
  canStartOnboarding,
  decideFocusRecheck,
  deriveOnboardingProviders,
  isOnboardingProvider,
  onboardingDismissEffect,
  type OnboardingDismissAction,
  type OnboardingMode,
  type OnboardingProviderRow,
  type OnboardingRefreshError,
  type OnboardingStep,
  type OnboardingWebState,
  parseOnboardingWebMessage,
  resolveSetupCommand,
} from "../../stores/onboarding.ts";
import { providerDisplayName } from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";
import { onboardingProviderSetups, runProviderSetup, settingUpAnyOnboarding } from "../settings/runtimeSetup.ts";
import { updateSettings } from "../settings/actions.ts";
import { fileFocus } from "../workbench/openFile.ts";
import { activeOnboardingMode, closeOnboardingReplay, firstLaunchDismissed, onboardingOpen } from "./actions.ts";
import { buildOnboardingHtml } from "./onboardingHtml.ts";

export { onboardingOpen };

const WEBVIEW_LOAD_TIMEOUT_MS = 6000;
const MAX_WEBVIEW_TERMINATION_RETRIES = 2;
const WEBVIEW_STABLE_RESET_MS = 15_000;
const AUTO_RECHECK_COOLDOWN_MS = 1500;

function providerStateFingerprint(
  snapshots: readonly ProviderSnapshot[] | null | undefined,
  ids: readonly ProviderId[],
): string {
  const list = snapshots ?? [];
  return ids
    .map((id) => {
      const snap = list.find((s) => s.provider === id);
      return `${id}:${snap?.status.state ?? "none"}`;
    })
    .join("|");
}

let firstLaunchPersisting = false;

onOrchestrationReset(() => {
  firstLaunchPersisting = false;
});

function dismissOnboarding(action: OnboardingDismissAction): void {
  const mode = untracked(activeOnboardingMode);
  if (!mode) return;
  const effectPlan = onboardingDismissEffect(mode, action);
  if (effectPlan.closeReplay) {
    closeOnboardingReplay();
    return;
  }
  if (!effectPlan.persistOnboarded || firstLaunchPersisting) return;
  firstLaunchPersisting = true;
  firstLaunchDismissed.set(true);
  void updateSettings({ onboarded: true }).finally(() => {
    firstLaunchPersisting = false;
  });
}

export function OnboardingDialog() {
  return <If when={activeOnboardingMode()}>{(mode) => <OnboardingSession mode={mode()} />}</If>;
}

function copyProviderSetup(provider: ProviderId, onCopied?: () => void): void {
  const command = resolveSetupCommand(
    untracked(providers),
    provider,
    untracked(orchestration).settings.disabledProviders,
  );
  if (!command) return;
  Clipboard.writeText(command).then(
    () => {
      showToast(t("common.copied"));
      onCopied?.();
    },
    (error: unknown) => showToast(t("common.copyFailed", { error: describeFailure(error) }), { tone: "error" }),
  );
}

function fallbackToneClass(tone: OnboardingProviderRow["tone"]): string {
  switch (tone) {
    case "ready":
      return "text-success";
    case "warning":
      return "text-warning";
    case "error":
      return "text-destructive";
    default:
      return "text-muted-foreground";
  }
}

function OnboardingSession(props: { mode: OnboardingMode }) {
  const initialStep: OnboardingStep = props.mode === "connect" ? 2 : 0;
  const currentStep = signal<OnboardingStep>(initialStep);
  const refreshingIds = signal<ReadonlySet<ProviderId>>(new Set());
  const refreshErrors = signal<ReadonlyMap<ProviderId, OnboardingRefreshError>>(new Map());
  const globalError = signal<string | null>(null);
  const recheckNotice = signal<string | null>(null);
  const webviewError = signal<string | null>(null);
  const reloadGeneration = signal(0);
  const webReady = signal(false);
  const webRef = signal<WebViewRef | null>(null);

  let alive = true;
  let rechecking = false;
  let terminationRetries = 0;
  let lastFocusSeq = untracked(fileFocus);
  let lastAutoRecheckAt = 0;
  let pendingFocusRecheck = false;
  let pendingFocusTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingFocusRecheck = () => {
    pendingFocusRecheck = false;
    if (pendingFocusTimer !== null) {
      clearTimeout(pendingFocusTimer);
      pendingFocusTimer = null;
    }
  };

  cleanup(() => {
    alive = false;
    clearPendingFocusRecheck();
  });

  // Cancel any pending focus follow-up if the user leaves Step 3 (and is not on fallback).
  effect(() => {
    if (currentStep() !== 2 && webviewError() === null) {
      clearPendingFocusRecheck();
    }
  });

  // Clear transient offline banner once the Host connection recovers.
  effect(() => {
    if (connection.status().phase === "ready" && untracked(globalError) !== null) {
      globalError.set(null);
    }
  });

  const offlineError = computed(() => {
    const status = connection.status();
    if (status.phase === "ready") return null;
    return describeConnectionError(status.error, status.errorDetail) ?? t("onboarding.providersOffline");
  });

  const providerSummary = computed(() =>
    deriveOnboardingProviders(
      providers(),
      orchestration().settings.disabledProviders,
      refreshingIds(),
      refreshErrors(),
      orchestrationSync().generation,
      offlineError(),
    ),
  );

  // Clear "no change" hint once a provider becomes ready or starts checking.
  effect(() => {
    const summary = providerSummary();
    if ((summary.hasReady || summary.checkingAny) && untracked(recheckNotice) !== null) {
      recheckNotice.set(null);
    }
  });

  const webState = computed<OnboardingWebState>(() => {
    const summary = providerSummary();
    const setups = onboardingProviderSetups();
    return {
      locale: activeLocale(),
      version: APP_VERSION,
      mode: props.mode,
      initialStep,
      reduceMotion: reduceMotion(),
      safeLeft: controlsInset(),
      providersLoaded: summary.loaded,
      providers: summary.items,
      hasReady: summary.hasReady,
      providerSetups: setups,
      agySetup: setups.antigravity ?? null,
      checkingAny: summary.checkingAny || settingUpAnyOnboarding(),
      canRecheck: summary.loaded && summary.refreshableIds.length > 0 && connection.status().phase === "ready",
      providersError: globalError() ?? offlineError(),
      recheckNotice: recheckNotice(),
      summaryKind: summary.summaryKind,
      summaryTitle: summary.summaryTitle,
      summarySubtitle: summary.summarySubtitle,
      strings: buildOnboardingStrings(),
    };
  });

  const recheckProviders = async (
    targetIds: readonly ProviderId[],
    options: { showNoChangeNotice: boolean; showErrorToast: boolean },
  ) => {
    if (rechecking || settingUpAnyOnboarding()) return;
    if (connection.status().phase !== "ready") {
      if (options.showNoChangeNotice) {
        globalError.set(t("onboarding.providersOffline"));
      }
      return;
    }
    const allowed = new Set(untracked(providerSummary).refreshableIds);
    const ids = targetIds.filter((id) => isOnboardingProvider(id) && allowed.has(id));
    if (ids.length === 0) return;

    rechecking = true;
    globalError.set(null);
    recheckNotice.set(null);
    const clearedErrors = new Map(untracked(refreshErrors));
    for (const id of ids) clearedErrors.delete(id);
    refreshErrors.set(clearedErrors);
    refreshingIds.set(new Set(ids));

    const requestGeneration = untracked(orchestrationSync).generation;
    const beforeFingerprint = providerStateFingerprint(untracked(providers), ids);
    const baselineUpdatedAt = new Map<ProviderId, number | null>(
      ids.map((id) => [id, untracked(providers)?.find((s) => s.provider === id)?.updatedAt ?? null]),
    );
    let hadError = false;

    try {
      await Promise.allSettled(
        ids.map(async (provider) => {
          try {
            await connection.request("providers.refresh", { provider });
          } catch (error) {
            hadError = true;
            if (!alive) return;
            const message = describeFailure(error);
            const currentSnap = untracked(providers)?.find((s) => s.provider === provider);
            const nextErrors = new Map(untracked(refreshErrors));
            nextErrors.set(provider, {
              message,
              snapshotUpdatedAt: currentSnap?.updatedAt ?? baselineUpdatedAt.get(provider) ?? null,
              connectionGeneration: requestGeneration,
            });
            refreshErrors.set(nextErrors);
            if (options.showErrorToast) {
              const name = providerDisplayName(provider, untracked(providers));
              showToast(t("onboarding.recheckFailed", { name, error: message }), { tone: "error" });
            }
          } finally {
            if (alive) {
              const nextRefreshing = new Set(untracked(refreshingIds));
              nextRefreshing.delete(provider);
              refreshingIds.set(nextRefreshing);
            }
          }
        }),
      );
    } finally {
      rechecking = false;
      if (alive && untracked(refreshingIds).size > 0) {
        refreshingIds.set(new Set());
      }
      if (alive && options.showNoChangeNotice && !hadError) {
        const afterFingerprint = providerStateFingerprint(untracked(providers), ids);
        const summary = untracked(providerSummary);
        if (beforeFingerprint === afterFingerprint && !summary.hasReady) {
          recheckNotice.set(t("onboarding.recheckNoChange"));
        }
      }
      if (alive && pendingFocusRecheck) {
        flushPendingFocusRecheck();
      }
    }
  };

  const recheckAll = () => {
    void recheckProviders(untracked(providerSummary).refreshableIds, {
      showNoChangeNotice: true,
      showErrorToast: true,
    });
  };

  const recheckSingle = (provider: ProviderId) => {
    if (!isOnboardingProvider(provider)) return;
    void recheckProviders([provider], {
      showNoChangeNotice: false,
      showErrorToast: true,
    });
  };

  const flushPendingFocusRecheck = () => {
    if (!alive) return;
    const targets = untracked(providerSummary).nonReadyRefreshableIds;
    const now = Date.now();
    const decision = decideFocusRecheck({
      onConfigView: untracked(currentStep) === 2 || untracked(webviewError) !== null,
      hostReady: untracked(connection.status).phase === "ready",
      rechecking,
      hasNonReadyTargets: targets.length > 0,
      now,
      lastAutoRecheckAt,
      cooldownMs: AUTO_RECHECK_COOLDOWN_MS,
    });
    if (decision.action === "skip") {
      clearPendingFocusRecheck();
      return;
    }
    if (decision.action === "defer_until_idle") {
      pendingFocusRecheck = true;
      return;
    }
    if (decision.action === "schedule_cooldown") {
      pendingFocusRecheck = true;
      if (pendingFocusTimer === null) {
        pendingFocusTimer = setTimeout(() => {
          pendingFocusTimer = null;
          flushPendingFocusRecheck();
        }, decision.delayMs);
      }
      return;
    }
    clearPendingFocusRecheck();
    lastAutoRecheckAt = now;
    void recheckProviders(targets, { showNoChangeNotice: false, showErrorToast: false });
  };

  // Auto-recheck non-ready onboarding providers when the user returns focus to Suco from Terminal (Step 3 only).
  // R2-3: Coalesces focus returns that occur during an active recheck or cooldown window into one follow-up refresh.
  effect(() => {
    const seq = fileFocus();
    if (seq === lastFocusSeq) return;
    lastFocusSeq = seq;
    flushPendingFocusRecheck();
  });

  const retryInteractive = () => {
    terminationRetries = 0;
    webviewError.set(null);
    webReady.set(false);
    webRef.set(null);
    reloadGeneration.set(untracked(reloadGeneration) + 1);
  };

  const sessionInstance = computed(() => {
    const gen = reloadGeneration();
    const nonce = randomBytes(24).toString("hex");
    const html = buildOnboardingHtml(nonce, untracked(webState));
    return { gen, nonce, html };
  });

  // Guard against WebView failing silently before sending its "ready" handshake.
  effect(() => {
    if (webviewError()) return;
    reloadGeneration();
    if (webReady()) return;
    const timer = setTimeout(() => {
      if (alive && !untracked(webReady) && !untracked(webviewError)) {
        webviewError.set("WebView initialization timed out");
      }
    }, WEBVIEW_LOAD_TIMEOUT_MS);
    cleanup(() => clearTimeout(timer));
  });

  // R1-3: Only reset crash retry budget after sustained healthy uptime (prevents infinite crash-reload loops).
  effect(() => {
    if (!webReady() || webviewError()) return;
    const timer = setTimeout(() => {
      if (alive && untracked(webReady) && !untracked(webviewError)) {
        terminationRetries = 0;
      }
    }, WEBVIEW_STABLE_RESET_MS);
    cleanup(() => clearTimeout(timer));
  });

  // Push reactive state updates (providers, locale, reduceMotion) once WebView signals ready.
  effect(() => {
    if (webviewError() || !webReady()) return;
    const payload = webState();
    const nonce = untracked(sessionInstance).nonce;
    webRef()?.postMessage(JSON.stringify({ nonce, type: "state", payload }));
  });

  // 2.4: Forward native Esc to WebView when interactive so it closes guide → expanded row → overlay in order;
  // falls back to immediate dismiss while loading or in native fallback.
  const handleNativeEscape = () => {
    if (!alive) return;
    if (untracked(webReady) && !untracked(webviewError) && untracked(webRef)) {
      const nonce = untracked(sessionInstance).nonce;
      webRef()?.postMessage(JSON.stringify({ nonce, type: "escape" }));
      return;
    }
    dismissOnboarding("close");
  };

  const handleMessage = (raw: string, nonce: string) => {
    if (!alive) return;
    const message = parseOnboardingWebMessage(raw, nonce);
    if (!message) return;
    switch (message.type) {
      case "ready":
        webReady.set(true);
        break;
      case "step":
        currentStep.set(message.step);
        break;
      case "complete":
        if (
          canStartOnboarding(
            untracked(providers),
            untracked(orchestration).settings.disabledProviders,
            untracked(connection.status).phase === "ready",
          )
        ) {
          dismissOnboarding("complete");
        }
        break;
      case "later":
        dismissOnboarding("later");
        break;
      case "close":
        dismissOnboarding("close");
        break;
      case "recheck":
        recheckAll();
        break;
      case "recheckProvider":
        recheckSingle(message.provider);
        break;
      case "agySetup":
        if (untracked(currentStep) === 2 && untracked(webReady) && !untracked(webviewError) && !rechecking) {
          void runProviderSetup("antigravity", message.action);
        }
        break;
      case "providerSetup":
        if (
          isOnboardingProvider(message.provider) &&
          untracked(currentStep) === 2 &&
          untracked(webReady) &&
          !untracked(webviewError) &&
          !rechecking
        ) {
          void runProviderSetup(message.provider, message.action);
        }
        break;
      case "copySetup":
        copyProviderSetup(message.provider, () => {
          if (
            !alive ||
            !untracked(webReady) ||
            untracked(webviewError) !== null ||
            untracked(sessionInstance).nonce !== nonce
          ) {
            return;
          }
          webRef()?.postMessage(
            JSON.stringify({
              nonce,
              type: "copyCopied",
              provider: message.provider,
              requestId: message.requestId,
            }),
          );
        });
        break;
      case "pageError":
        webviewError.set(message.message || "WebView script error");
        break;
    }
  };

  const handleWebError = (error: { message: string; code?: string }) => {
    if (!alive) return;
    if (error.code === "ERR_NSH_WEBVIEW_TERMINATED" && terminationRetries < MAX_WEBVIEW_TERMINATION_RETRIES) {
      terminationRetries++;
      webReady.set(false);
      webRef.set(null);
      reloadGeneration.set(untracked(reloadGeneration) + 1);
      return;
    }
    const detail = error.code ? `${error.code}: ${error.message}` : error.message;
    webviewError.set(detail || "WebView load failed");
  };

  return (
    <>
      <ModalMark onClose={handleNativeEscape} />
      <Dialog
        // First launch replaces the startup splash. A translucent first frame exposes the workspace underneath.
        animation={props.mode === "first_launch" ? "none" : "fade"}
        accessibilityLabel={t("onboarding.title")}
        closeOnBackdropPress={false}
        closeOnEscape={false}
        onOpenChange={({ open }) => {
          if (!open) dismissOnboarding("close");
        }}
        backdropClass="bg-[#060609]"
        class={`relative h-full w-full overflow-hidden bg-[#060609] p-0 ${uiFont()}`}
      >
        <If
          when={webviewError()}
          else={
            <View class="relative flex-1 bg-[#060609]">
              <Each of={[sessionInstance()]} key={(s) => s.gen}>
                {(inst) => (
                  <WebView
                    class="flex-1 bg-[#060609]"
                    html={inst().html}
                    allowNavigation={[]}
                    incognito
                    scrollable={false}
                    zoomable={false}
                    ref={(node) => webRef.set(node)}
                    onMessage={(event) => handleMessage(event.data, inst().nonce)}
                    onError={handleWebError}
                  />
                )}
              </Each>
              {/* Empty center band of the 48pt macOS titlebar stays draggable without blocking header controls. */}
              <If when={windowSize().width >= 600}>
                <View
                  desktop={{ windowDrag: true }}
                  class="absolute top-0 h-12"
                  style={{ left: controlsInset() + 190, right: 210 }}
                />
              </If>
            </View>
          }
        >
          {(err) => (
            <OnboardingFallback
              error={err()}
              state={webState()}
              onRetryView={retryInteractive}
              onRecheck={recheckAll}
              onRecheckProvider={recheckSingle}
              onCopySetup={copyProviderSetup}
              onStart={() => {
                if (
                  canStartOnboarding(
                    untracked(providers),
                    untracked(orchestration).settings.disabledProviders,
                    untracked(connection.status).phase === "ready",
                  )
                ) {
                  dismissOnboarding("complete");
                }
              }}
              onLater={() => dismissOnboarding("later")}
            />
          )}
        </If>
        <ToastHost />
      </Dialog>
    </>
  );
}

/** Native fallback shown if the isolated WebView crashes or fails to initialize; preserves full provider check & start. */
function OnboardingFallback(props: {
  error: string;
  state: OnboardingWebState;
  onRetryView: () => void;
  onRecheck: () => void;
  onRecheckProvider: (provider: ProviderId) => void;
  onCopySetup: (provider: ProviderId) => void;
  onStart: () => void;
  onLater: () => void;
}) {
  return (
    <View class="flex-1 bg-background">
      <View desktop={{ windowDrag: true }} class="h-12 shrink-0" />
      <View class="mx-auto min-h-0 w-full max-w-[560px] flex-1 gap-4 px-6 pb-8 pt-2">
        <View class="flex-row items-center justify-between gap-3">
          <View class="min-w-0 flex-1 gap-1">
            <Text class={`${uiText("lg", 600)} text-foreground`}>{props.state.summaryTitle}</Text>
            <Text class={`${uiText("sm")} text-muted-foreground`}>{props.state.summarySubtitle}</Text>
          </View>
          <Text class={`font-mono ${uiText("xs")} text-faint`}>{props.state.version}</Text>
        </View>

        <View
          selectable
          class="flex-row items-center justify-between gap-3 rounded-lg corner-squircle border border-destructive/30 bg-destructive/10 px-3 py-2"
        >
          <Text class={`flex-1 ${uiText("xs", 400, 18)} text-destructive`}>
            {t("onboarding.fallbackNotice", { error: props.error })}
          </Text>
          <Button label={t("onboarding.fallbackRetry")} variant="ghost" onPress={props.onRetryView} />
        </View>

        <If when={props.state.providersError}>
          {(err) => (
            <View
              selectable
              class="rounded-lg corner-squircle border border-destructive/30 bg-destructive/10 px-3 py-2"
            >
              <Text class={`${uiText("xs", 400, 18)} text-destructive`}>{err()}</Text>
            </View>
          )}
        </If>

        <Scroll
          class="min-h-0 flex-1 rounded-lg corner-squircle border border-border"
          contentClass="divide-y divide-border"
        >
          <If
            when={props.state.providersLoaded}
            else={
              <Text class={`px-4 py-3 ${uiText("sm")} text-muted-foreground`}>{t("onboarding.statusChecking")}</Text>
            }
          >
            <If
              when={props.state.providers.length > 0}
              else={
                <Text class={`px-4 py-3 ${uiText("sm")} text-muted-foreground`}>{t("onboarding.noProviders")}</Text>
              }
            >
              <Each of={props.state.providers} key={(item) => item.id}>
                {(row) => (
                  <View class="gap-2 border-b border-border px-4 py-3 last:border-b-0">
                    <View class="flex-row items-center justify-between gap-3">
                      <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
                        <ProviderIcon provider={row().id} size={18} dim={row().state === "disabled"} />
                        <Text class={`${uiText("sm", 500)} text-foreground`}>{row().name}</Text>
                        <If when={row().meta}>
                          {(meta) => <Text class={`line-clamp-1 font-mono ${uiText("xs")} text-faint`}>{meta()}</Text>}
                        </If>
                      </View>
                      <View class="flex-row items-center gap-2">
                        <Text class={`${uiText("xs")} ${fallbackToneClass(row().tone)}`}>{row().statusLabel}</Text>
                        <If when={row().state === "error"}>
                          <Button
                            label={t("onboarding.retry")}
                            variant="ghost"
                            disabled={!props.state.canRecheck || props.state.checkingAny}
                            onPress={() => props.onRecheckProvider(row().id)}
                          />
                        </If>
                      </View>
                    </View>
                    <If when={row().detail}>
                      {(detail) => (
                        <View selectable>
                          <Text
                            class={`${uiText("xs", 400, 18)} ${row().tone === "error" ? "text-destructive" : "text-muted-foreground"}`}
                          >
                            {detail()}
                          </Text>
                        </View>
                      )}
                    </If>
                    <If
                      when={
                        props.state.providerSetups?.[row().id] ??
                        (row().id === "antigravity" ? props.state.agySetup : null)
                      }
                    >
                      {(setup) => (
                        <View class="gap-1">
                          <If when={setup().message}>
                            <Text class={`${uiText("xs")} text-muted-foreground`}>{setup().message}</Text>
                          </If>
                          <Button
                            label={setup().label}
                            disabled={setup().disabled}
                            onPress={() => void runProviderSetup(row().id, setup().action)}
                          />
                        </View>
                      )}
                    </If>
                    <If
                      when={
                        !(
                          (
                            props.state.providerSetups?.[row().id] ??
                            (row().id === "antigravity" ? props.state.agySetup : null)
                          )?.action === "cancel"
                        ) && row().setupCommand
                      }
                    >
                      {(cmd) => (
                        <View class="gap-1.5">
                          <If when={row().setupHint}>
                            {(hint) => <Text class={`${uiText("xs")} text-muted-foreground`}>{hint()}</Text>}
                          </If>
                          <View class="flex-row items-center gap-2 rounded-md corner-squircle bg-muted py-1 pl-2.5 pr-1">
                            <View class="flex-1" selectable>
                              <Text class="font-mono text-xs text-foreground">{cmd()}</Text>
                            </View>
                            <Button
                              label={t("onboarding.copyCommand")}
                              variant="ghost"
                              onPress={() => props.onCopySetup(row().id)}
                            />
                          </View>
                        </View>
                      )}
                    </If>
                  </View>
                )}
              </Each>
            </If>
          </If>
        </Scroll>

        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <Button
              label={t("onboarding.recheck")}
              busy={props.state.checkingAny}
              disabled={!props.state.canRecheck || props.state.checkingAny}
              onPress={props.onRecheck}
            />
            <If when={props.state.recheckNotice && !props.state.hasReady && !props.state.checkingAny}>
              <Text class={`${uiText("xs")} text-muted-foreground`}>{props.state.recheckNotice}</Text>
            </If>
          </View>
          <View class="flex-row items-center gap-2">
            <Button
              label={props.state.mode === "connect" ? t("onboarding.backToNewSession") : t("onboarding.later")}
              variant="secondary"
              onPress={props.onLater}
            />
            <If when={props.state.hasReady}>
              <Button label={t("onboarding.start")} variant="primary" onPress={props.onStart} />
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}
