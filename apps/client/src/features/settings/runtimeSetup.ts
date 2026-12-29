import type { ProviderId, ProviderSnapshot } from "@suco/protocol/client";
import { randomUUID } from "crypto";
import { computed, signal } from "nsh";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { onOrchestrationReset, orchestration, providers } from "../../stores/host.ts";
import { ONBOARDING_PROVIDERS, type OnboardingProviderSetup } from "../../stores/onboarding.ts";
import { runtimeNoticeResolved, runtimeSuccessMessage, runtimeRetryAction } from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";

const methods = {
  install: "providers.installRuntime",
  update: "providers.updateRuntime",
  rollback: "providers.rollbackRuntime",
  login: "providers.login",
  cancel: "providers.cancelRuntime",
} as const;
type Action = keyof typeof methods;
interface Task {
  id: string;
  action: Exclude<Action, "cancel">;
  cancelling: boolean;
  initialStatus?: ProviderSnapshot["status"];
}
const pending = signal(new Map<string, Task>());
const notices = signal(new Map<string, { action: Task["action"]; text: string; recheck?: boolean }>());
onOrchestrationReset(() => {
  pending.set(new Map());
  notices.set(new Map());
});

export const runtimeBusy = (provider?: string) => (provider ? pending().has(provider) : pending().size > 0);
export const runtimeNotice = (provider: string) => {
  const notice = notices().get(provider);
  return notice ? ({ ...notice, retry: runtimeRetryAction(notice.action, !!notice.recheck) } as const) : undefined;
};
// Keep the identity row stable while the operation's final detection is pending.
export function runtimeHeader(snapshot: ProviderSnapshot) {
  const initial = pending().get(snapshot.provider)?.initialStatus;
  return initial && snapshot.status.state === "checking" ? { ...snapshot, status: initial } : snapshot;
}
export function downloadPercent(provider: string) {
  const p = providers()?.find((s) => s.provider === provider)?.runtime?.progress;
  return !cancelling(provider) && p?.phase === "download" && p.total
    ? Math.min(100, Math.floor(((p.bytes ?? 0) * 100) / p.total))
    : null;
}
export function clearResolvedRuntimeNotices() {
  const messages = notices();
  if (!messages.size) return;
  for (const snapshot of providers() ?? []) {
    const notice = messages.get(snapshot.provider);
    if (notice && runtimeNoticeResolved(notice.action, snapshot.status.state, snapshot.runtime?.source ?? null))
      clearRuntimeNotice(snapshot.provider);
  }
}
export const clearRuntimeNotice = (provider: string) => {
  const next = new Map(notices());
  next.delete(provider);
  notices.set(next);
};
export const cancelling = (provider: string) => pending().get(provider)?.cancelling;
export function progressText(provider: string) {
  const task = pending().get(provider);
  if (!task) return "";
  if (task.cancelling) return t("agySetup.cancelling");
  const runtime = providers()?.find((p) => p.provider === provider)?.runtime;
  const progress = runtime?.progress;
  if (task.action === "update" && runtime?.source !== "managed" && !progress) return t("runtime.updating");
  const percent = downloadPercent(provider);
  if (percent !== null) return t("runtime.percent", { percent });
  return t(`runtime.${progress?.phase ?? (task.action === "login" ? "login" : "check")}`);
}

export function canCancelRuntime(snapshot: ProviderSnapshot) {
  const phase = snapshot.runtime?.progress?.phase;
  return phase !== "switch" && phase !== "refresh" && !cancelling(snapshot.provider);
}

export async function runRuntime(provider: string, action: Action, targetId?: string) {
  const task = pending().get(provider);
  if (connection.status().phase !== "ready" || task?.cancelling || (action === "cancel" ? !task : !!task)) return;
  const before = providers()?.find((s) => s.provider === provider);
  const switching = action === "install" && !!before?.runtime?.source && before.status.state !== "not_installed";
  const id = task?.id ?? randomUUID();
  clearRuntimeNotice(provider);
  pending.set(
    new Map(pending()).set(
      provider,
      action === "cancel"
        ? { ...task!, cancelling: true }
        : { id, action, cancelling: false, initialStatus: before?.status },
    ),
  );
  try {
    const params = { provider, requestId: id, ...(targetId ? { targetId } : {}) };
    const result = await connection.request(methods[action], params, { timeoutMs: 540000 });
    if (pending().get(provider)?.id !== id) return;
    if (action === "cancel") {
      if (result.outcome === "failed" && task) pending.set(new Map(pending()).set(provider, task));
      return;
    }
    clearRuntimeNotice(provider);
    const unchanged =
      action === "update" && result.currentVersion && result.currentVersion === result.previousVersion
        ? t("runtime.unchanged", { name: result.snapshot.displayName, version: result.currentVersion })
        : null;
    if (result.outcome !== "success") {
      const status = result.snapshot.status;
      let text: string;
      if (result.outcome !== "failed") text = t(`agySetup.${result.outcome}`);
      else if (status.state === "error") text = status.message;
      else if (targetId) text = unchanged ?? t("runtime.unverified");
      else text = t(action === "login" ? "agySetup.loginFailed" : "runtime.failed");
      // Re-detect before retrying a potentially completed write.
      notices.set(
        new Map(notices()).set(provider, {
          action,
          text,
          recheck: !!targetId || (result.outcome === "failed" && action !== "login"),
        }),
      );
    } else if (unchanged) {
      showToast(unchanged);
    } else if (action !== "login")
      showToast(
        runtimeSuccessMessage(
          switching ? "switch" : action,
          result.snapshot.displayName,
          result.currentVersion,
          before?.runtime?.managedVersion ?? result.previousVersion,
        ),
      );
  } catch (error) {
    if (pending().get(provider)?.id !== id) return;
    if (action === "cancel" && task) pending.set(new Map(pending()).set(provider, task));
    notices.set(
      new Map(notices()).set(provider, {
        action: action === "cancel" ? task!.action : action,
        text: describeFailure(error),
        recheck: !!targetId,
      }),
    );
  } finally {
    if (action !== "cancel" && pending().get(provider)?.id === id) {
      const next = new Map(pending());
      next.delete(provider);
      pending.set(next);
    }
  }
}

// Keep the onboarding WebView bridge narrow. Only the native client chooses
// the provider, validates the visible action and owns the request id.
function providerSetupState(provider: ProviderId): OnboardingProviderSetup | null {
  const snap = providers()?.find((p) => p.provider === provider);
  if (!snap || orchestration().settings.disabledProviders.includes(provider)) return null;
  if (runtimeBusy(provider) && !canCancelRuntime(snap)) return null;
  const action = runtimeBusy(provider)
    ? "cancel"
    : snap.status.state === "not_installed" && snap.runtime?.managedSupported
      ? "install"
      : snap.status.state === "not_logged_in" && snap.runtime?.loginSupported
        ? "login"
        : null;
  if (!action) return null;
  return {
    action,
    label: t(
      action === "cancel"
        ? "common.cancel"
        : action === "login"
          ? provider === "antigravity"
            ? "agySetup.login"
            : "runtime.signIn"
          : "runtime.install",
    ),
    message: progressText(provider) || runtimeNotice(provider)?.text || "",
    disabled: !!cancelling(provider) || connection.status().phase !== "ready",
    manual: t("agySetup.manual"),
  };
}

export const settingUpAnyOnboarding = () => ONBOARDING_PROVIDERS.some((id) => runtimeBusy(id));
export const onboardingProviderSetups = computed<Partial<Record<ProviderId, OnboardingProviderSetup>>>(() => {
  const result: Partial<Record<ProviderId, OnboardingProviderSetup>> = {};
  for (const id of ONBOARDING_PROVIDERS) {
    const setup = providerSetupState(id);
    if (setup) result[id] = setup;
  }
  return result;
});
export function runProviderSetup(provider: ProviderId, action: "install" | "login" | "cancel") {
  const state = onboardingProviderSetups()[provider];
  if (state && !state.disabled && state.action === action) return runRuntime(provider, action);
}

export const settingUpAntigravity = () => runtimeBusy("antigravity");
export const antigravitySetup = computed(() => onboardingProviderSetups().antigravity ?? null);
export function runAntigravitySetup(action: "install" | "login" | "cancel") {
  return runProviderSetup("antigravity", action);
}
