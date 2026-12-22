import type { ProviderSnapshot } from "@suco/protocol/client";
import { randomUUID } from "crypto";
import { computed, signal } from "nsh";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { onOrchestrationReset, orchestration, providers } from "../../stores/host.ts";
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
  const progress = providers()?.find((p) => p.provider === provider)?.runtime?.progress;
  const percent = downloadPercent(provider);
  if (percent !== null) return t("runtime.percent", { percent });
  return t(`runtime.${progress?.phase ?? (task.action === "login" ? "login" : "check")}`);
}

export async function runRuntime(provider: string, action: Action) {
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
    const result = await connection.request(methods[action], { provider, requestId: id }, { timeoutMs: 540000 });
    if (pending().get(provider)?.id !== id || action === "cancel") return;
    clearRuntimeNotice(provider);
    if (result.outcome !== "success") {
      const text =
        result.outcome === "failed"
          ? t(action === "login" ? "agySetup.loginFailed" : "runtime.failed")
          : t(`agySetup.${result.outcome}`);
      const status = result.snapshot.status;
      notices.set(
        new Map(notices()).set(provider, {
          action,
          // A failed post-activation probe must not replay a rollback in the opposite direction.
          recheck: result.outcome === "failed" && action !== "login",
          text: result.outcome === "failed" && status.state === "error" ? status.message : text,
        }),
      );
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

// Keep the existing onboarding WebView bridge narrow. Only the native client
// chooses the provider, validates the visible action and owns the request id.
export const settingUpAntigravity = () => runtimeBusy("antigravity");
export const antigravitySetup = computed(() => {
  const provider = "antigravity";
  const snap = providers()?.find((p) => p.provider === provider);
  if (!snap || orchestration().settings.disabledProviders.includes(provider)) return null;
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
    label: t(action === "cancel" ? "common.cancel" : action === "login" ? "agySetup.login" : "runtime.install"),
    message: progressText(provider) || runtimeNotice(provider)?.text || "",
    disabled: !!cancelling(provider) || connection.status().phase !== "ready",
    manual: t("agySetup.manual"),
  } as const;
});
export function runAntigravitySetup(action: "install" | "login" | "cancel") {
  const state = antigravitySetup();
  if (state && !state.disabled && state.action === action) return runRuntime("antigravity", action);
}
