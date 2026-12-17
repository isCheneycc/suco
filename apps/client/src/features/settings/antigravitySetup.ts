import { randomUUID } from "crypto";
import { computed, signal } from "nsh";
import type { RpcParams, RpcResult } from "@suco/protocol";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { onOrchestrationReset, orchestration, providers } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";

type Action = RpcParams<"providers.setup">["action"];
type Operation = Exclude<Action, "cancel">;
type Outcome = RpcResult<"providers.setup">["outcome"];
const pending = signal<{ action: Operation; id: string; cancelling: boolean } | null>(null);
const notice = signal<{ action: Operation; outcome: Exclude<Outcome, "success"> } | null>(null);

onOrchestrationReset(() => {
  pending.set(null);
  notice.set(null);
});

export const settingUpAntigravity = () => pending() !== null;
export const antigravitySetup = computed(() => {
  const snapshot = providers()?.find((p) => p.provider === "antigravity");
  if (!snapshot || orchestration().settings.disabledProviders.includes("antigravity")) return null;
  const task = pending();
  const state = snapshot.status.state;
  const next = state === "not_installed" ? "install" : state === "not_logged_in" ? "login" : null;
  if (!task && !next) return null;
  const last = notice();
  const message = task
    ? task.cancelling
      ? t("agySetup.cancelling")
      : task.action === "login"
        ? t("agySetup.authorizing")
        : t("agySetup.installing")
    : last && last.action === next
      ? last.outcome === "failed"
        ? next === "login"
          ? t("agySetup.loginFailed")
          : t("agySetup.installFailed")
        : t(`agySetup.${last.outcome}`)
      : "";
  return {
    action: (task ? "cancel" : next!) as Action,
    label: task ? t("common.cancel") : next === "login" ? t("agySetup.login") : t("agySetup.install"),
    message,
    disabled: !!task?.cancelling || connection.status().phase !== "ready",
    manual: t("agySetup.manual"),
  };
});

// Shared by the native settings panel and both onboarding surfaces. Only the native
// client owns the request id. A stale WebView action must never start another operation.
export async function runAntigravitySetup(action: Action) {
  const current = antigravitySetup();
  if (!current || current.disabled || current.action !== action) return;
  const task = pending();
  if (action === "cancel" && !task) return;
  const id = task?.id ?? randomUUID();
  if (action === "cancel") pending.set({ ...task!, cancelling: true });
  else {
    notice.set(null);
    pending.set({ id, action, cancelling: false });
  }
  try {
    const result = await connection.request(
      "providers.setup",
      { provider: "antigravity", action, requestId: id },
      { timeoutMs: 300_000 },
    );
    if (pending()?.id !== id || action === "cancel") return;
    if (result.outcome !== "success") notice.set({ action, outcome: result.outcome });
  } catch (error) {
    if (pending()?.id !== id) return;
    if (action === "cancel") pending.set(task);
    showToast(describeFailure(error), { tone: "error" });
  } finally {
    if (action !== "cancel" && pending()?.id === id) pending.set(null);
  }
}
