// Settings: kept by the Host; a change is a command, and the snapshot's settings come back changed.
import { batch, signal, untracked } from "nsh";
import { AlertDialog } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import type { RpcResult, SettingsPatch } from "@suco/protocol/client";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { activeLocale, t, tp } from "../../platform/i18n.ts";
import { orchestration } from "../../stores/host.ts";
import { describeCompactResult, formatByteSize } from "../../stores/storageFormatting.ts";
import { showToast } from "../../stores/toast.ts";
import type { SettingsSectionId } from "../../stores/commandPalette.ts";
import { closeOnboardingReplay, openOnboardingReplay } from "../onboarding/actions.ts";
export type SettingsSection = SettingsSectionId;

/** The open settings dialog's section, `null` while closed. */
export const settingsSection = signal<SettingsSection | null>(null);

/** One-shot request set by `openProviderUpdates()` so Settings › Providers focuses the first updatable provider once. */
export const pendingProviderUpdateFocus = signal(false);

export function openSettings(section: SettingsSection = "general"): void {
  batch(() => {
    closeOnboardingReplay();
    pendingProviderUpdateFocus.set(false);
    settingsSection.set(section);
  });
}

export function closeSettings(): void {
  batch(() => {
    pendingProviderUpdateFocus.set(false);
    settingsSection.set(null);
  });
}

/** Opens Settings › Providers and focuses the first enabled provider that has an update (expanding external guidance). */
export function openProviderUpdates(): void {
  batch(() => {
    closeOnboardingReplay();
    pendingProviderUpdateFocus.set(true);
    settingsSection.set("providers");
  });
}

/** Consumes a pending provider-update focus request once so remounting or reopening Settings never jumps again. */
export function consumeProviderUpdateFocus(): boolean {
  if (!untracked(pendingProviderUpdateFocus)) return false;
  pendingProviderUpdateFocus.set(false);
  return true;
}

/** Closes Settings before opening onboarding from Step 1 in replay mode (no stacked modals, no `onboarded` reset). */
export function replayOnboarding(): void {
  batch(() => {
    pendingProviderUpdateFocus.set(false);
    settingsSection.set(null);
    openOnboardingReplay();
  });
}

export async function saveSettings(patch: SettingsPatch) {
  try {
    await connection.dispatch({ type: "settings.update", patch });
    return { ok: true } as const;
  } catch (error) {
    return { ok: false, error: describeFailure(error) } as const;
  }
}

export async function updateSettings(patch: SettingsPatch): Promise<boolean> {
  const result = await saveSettings(patch);
  if (!result.ok) showToast(t("settings.saveFailed", { error: result.error }), { tone: "error" });
  return result.ok;
}

type DataOperation = "export" | "compact" | "clear";

/** Shared in-flight lock across Settings › Data actions so export, compact, and clear stay mutually exclusive across tab switches. */
export const activeDataOperation = signal<DataOperation | null>(null);

async function runDataOperation(op: DataOperation, fn: () => Promise<void>): Promise<void> {
  if (untracked(activeDataOperation) !== null) return;
  activeDataOperation.set(op);
  try {
    await fn();
  } finally {
    if (untracked(activeDataOperation) === op) activeDataOperation.set(null);
  }
}

async function performExportAll(directory: string): Promise<void> {
  try {
    const { folder, files } = await connection.request("export.markdown", { directory, locale: activeLocale() });
    showToast(tp("settings.data.exported.one", "settings.data.exported.other", files, { folder }));
  } catch (error) {
    showToast(t("settings.data.exportFailed", { error: describeFailure(error) }), { tone: "error" });
  }
}

/** Prompts for a destination folder and exports every conversation while holding the shared data-operation lock. */
export async function exportAllToFolder(): Promise<void> {
  await runDataOperation("export", async () => {
    let folder: string | null;
    try {
      folder = await FileDialog.openFolder({
        title: t("settings.data.exportDialogTitle"),
        buttonLabel: t("common.export"),
      });
    } catch (error) {
      showToast(t("settings.data.pickerFailed", { error: error instanceof Error ? error.message : String(error) }), {
        tone: "error",
      });
      return;
    }
    if (!folder || connection.status().phase !== "ready") return;
    await performExportAll(folder);
  });
}

async function checkCompactPreconditions(): Promise<RpcResult<"storage.info"> | null> {
  const state = orchestration();
  if (state.activeTurns.size > 0) {
    showToast(
      tp("settings.data.compactActiveWarning.one", "settings.data.compactActiveWarning.other", state.activeTurns.size),
      { tone: "error" },
    );
    return null;
  }
  const info = await connection.request("storage.info", {});
  if (info.environmentId !== connection.environmentId) {
    throw new RequestError("environment_mismatch", "environment_mismatch", "environment_mismatch");
  }
  if (info.activeTurns > 0) {
    showToast(
      tp("settings.data.compactActiveWarning.one", "settings.data.compactActiveWarning.other", info.activeTurns),
      { tone: "error" },
    );
    return null;
  }
  if (info.restoring) {
    showToast(t("settings.data.compactRestoringWarning"), { tone: "error" });
    return null;
  }
  if (info.freeDiskBytes === null) {
    showToast(t("settings.data.compactErrorDiskSpaceUnknown"), { tone: "error" });
    return null;
  }
  if (info.freeDiskBytes < info.requiredCompactBytes) {
    showToast(
      t("settings.data.compactErrorDiskSpace", {
        required: formatByteSize(info.requiredCompactBytes),
        available: formatByteSize(info.freeDiskBytes),
      }),
      { tone: "error" },
    );
    return null;
  }
  return info;
}

/** Pre-checks storage safety, asks for explicit confirmation, re-verifies Host state, and runs exclusive database compaction. */
export async function compactDatabase(): Promise<void> {
  await runDataOperation("compact", async () => {
    try {
      const info = await checkCompactPreconditions();
      if (!info) return;

      const size = formatByteSize(info.dbBytes + info.walBytes);
      const confirmation = await AlertDialog.show({
        title: t("settings.data.compactConfirmTitle"),
        description:
          info.autoVacuum !== "incremental"
            ? t("settings.data.compactConfirmDescLegacy", { size })
            : t("settings.data.compactConfirmDesc", { size }),
        actions: [
          { id: "compact", label: t("settings.data.compactConfirmAction") },
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
        ],
        closeOnEscape: true,
      });
      if (confirmation.action !== "compact") return;

      const rechecked = await checkCompactPreconditions();
      if (!rechecked) return;

      const result = await connection.compactDatabase();
      const feedback = describeCompactResult(result);
      showToast(feedback.message, { tone: feedback.tone === "error" ? "error" : "neutral" });
    } catch (error) {
      showToast(t("settings.data.compactFailed", { error: describeFailure(error) }), { tone: "error" });
    }
  });
}

/** Two explicit confirmations of one immutable environment cut. */
export async function clearEnvironment(): Promise<void> {
  await runDataOperation("clear", async () => {
    const state = orchestration();
    if (state.activeTurns.size > 0) {
      showToast(
        tp("settings.data.clearActiveWarning.one", "settings.data.clearActiveWarning.other", state.activeTurns.size),
        {
          tone: "error",
        },
      );
      return;
    }
    try {
      const target = await connection.request("data.clearPreview", {});
      if (target.environmentId !== connection.environmentId) throw new Error("environment_mismatch");
      const first = await AlertDialog.show({
        title: t("settings.data.clearConfirmTitle"),
        description: t("settings.data.clearConfirmDesc", {
          envId: target.environmentId,
          projects: target.projects,
          threads: target.threads,
        }),
        actions: [
          { id: "next", label: t("common.continue"), role: "destructive" },
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
        ],
        closeOnEscape: true,
      });
      if (first.action !== "next") return;
      const second = await AlertDialog.show({
        title: t("settings.data.clearSecondTitle"),
        description: t("settings.data.clearSecondDesc"),
        actions: [
          { id: "clear", label: t("common.clear"), role: "destructive" },
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
        ],
        closeOnEscape: true,
      });
      if (second.action !== "clear") return;
      await connection.dispatch({
        type: "data.clear",
        environmentId: target.environmentId,
        expectedScope: target.expectedScope,
      });
      showToast(t("settings.data.clearDone"));
    } catch (error) {
      showToast(t("settings.data.clearFailed", { error: describeFailure(error) }), { tone: "error" });
    }
  });
}
