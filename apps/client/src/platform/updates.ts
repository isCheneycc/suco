// Packaged releases check GitHub Releases through NSH and verify the manifest with the public key in nsh.json.
// Development runs and verification builds have no production update feed. Suco asks the user in its own dialog
// (features/updates/UpdateDialog.tsx): NSH's built-in prompt (`promptForUpdate`) is in English only.
import type { ProviderSnapshot, ProviderUpdateInfo } from "@suco/protocol/client";
import { effect, openUrl, signal, Storage } from "nsh";
import {
  type AppUpdate,
  checkForUpdate,
  downloadUpdate,
  installAndRestart,
  installOnQuit,
  shellInfo,
} from "nsh/updater";
import { onboardingOpen } from "../features/onboarding/actions.ts";
import {
  cachedNotesForVersion,
  createUpdatePrefsPersistence,
  DEFAULT_UPDATE_PREFS,
  pendingUpdateAnnouncement,
  RELEASES_URL,
  showsUpdateButton,
  updateFlow,
  type UpdateState,
} from "../services/updateFlow.ts";
import { orchestrationSync } from "../stores/host.ts";
import { showToast } from "../stores/toast.ts";
import { windowOpen } from "../stores/ui.ts";
import { resolveHostCommand } from "../services/hostCommand.ts";
import { resolveUpdateLocale } from "../stores/locale.ts";
import { activeLocale, t } from "./i18n.ts";
import { APP_VERSION } from "./version.ts";

/** How often a running app looks for a newer version. */
const CHECK_EVERY_MS = 60 * 60 * 1000;

/** Where the newer version is and what the dialog shows (services/updateFlow.ts). */
export const updates = signal<UpdateState<AppUpdate>>({
  stage: { kind: "none" },
  dialog: null,
  prefs: DEFAULT_UPDATE_PREFS,
});

/** Dev-only preview mode (`mode === "dev"` only, default off) for inspecting juice-cup states and restart dialog. */
export type DevUpdatePreviewMode = "off" | "available" | "downloading35" | "downloading75" | "failed" | "downloaded";

export const devUpdatePreviewMode = signal<DevUpdatePreviewMode>("off");
export const devPreviewRunningTurns = signal<number>(0);

/** Dev-only preview mode (`mode === "dev"` only, default off) for inspecting the sidebar provider-update icon. */
export type DevProviderUpdatePreviewMode = "off" | "single" | "multiple";
export const devProviderUpdatePreviewMode = signal<DevProviderUpdatePreviewMode>("off");

export function setDevProviderUpdatePreview(mode: DevProviderUpdatePreviewMode): void {
  if (!isDevUpdatePreviewAllowed()) return;
  devProviderUpdatePreviewMode.set(mode);
}

const PREVIEW_PROVIDER_UPDATES: Readonly<Record<string, { displayName: string; latestVersion: string }>> = {
  codex: { displayName: "Codex", latestVersion: "0.178.0" },
  antigravity: { displayName: "Antigravity", latestVersion: "1.9.0" },
};

/** Overlays synthetic provider update info in dev preview mode while preserving real disabled-provider filtering. */
export function devProviderUpdatePreviewSnapshots(
  real: readonly ProviderSnapshot[] | null,
): readonly ProviderSnapshot[] | null {
  if (!isDevUpdatePreviewAllowed()) return real;
  const mode = devProviderUpdatePreviewMode();
  if (mode === "off") return real;
  const targetIds = mode === "single" ? ["codex"] : ["codex", "antigravity"];
  const byId = new Map((real ?? []).map((s) => [s.provider, s]));
  return targetIds.map((id) => {
    const existing = byId.get(id);
    const meta = PREVIEW_PROVIDER_UPDATES[id]!;
    const update: ProviderUpdateInfo = {
      latestVersion: meta.latestVersion,
      hasUpdate: true,
      canUpdate: true,
      checkedAt: 0,
      error: null,
    };
    if (existing) return { ...existing, update };
    return {
      provider: id,
      displayName: meta.displayName,
      setup: null,
      status: {
        state: "ready",
        version: "0.1.0",
        executable: `/usr/local/bin/${id}`,
        account: { label: null, plan: null, billing: "subscription" },
      },
      executable: `/usr/local/bin/${id}`,
      update,
      models: null,
      commands: null,
      plugins: null,
      discoveryError: null,
      quota: null,
      capabilities: {
        steer: false,
        planMode: false,
        contextBreakdown: false,
        promptSuggestions: false,
        ultracode: false,
        directGoalClear: false,
        accent: "foreground",
        mcpStatus: true,
      },
      updatedAt: 0,
    };
  });
}

export function isDevUpdatePreviewAllowed(): boolean {
  try {
    return resolveHostCommand().mode === "dev";
  } catch {
    return false;
  }
}

const previewUpdate = (): AppUpdate => ({
  version: "0.3.10",
  shell: true,
  canInstall: true,
  url: RELEASES_URL,
  notes: t("updates.devPreviewNotes"),
});

export function setDevUpdatePreview(mode: DevUpdatePreviewMode): void {
  if (!isDevUpdatePreviewAllowed()) return;
  devUpdatePreviewMode.set(mode);
  const prefs = updates().prefs;
  const preview = previewUpdate();
  switch (mode) {
    case "off":
      devPreviewRunningTurns.set(0);
      updates.set({ stage: { kind: "none" }, dialog: null, prefs });
      return;
    case "available":
      updates.set({ stage: { kind: "available", update: preview }, dialog: null, prefs });
      return;
    case "downloading35":
      updates.set({
        stage: { kind: "downloading", update: preview, received: 35 * 1024 * 1024, total: 100 * 1024 * 1024 },
        dialog: null,
        prefs,
      });
      return;
    case "downloading75":
      updates.set({
        stage: { kind: "downloading", update: preview, received: 75 * 1024 * 1024, total: 100 * 1024 * 1024 },
        dialog: null,
        prefs,
      });
      return;
    case "failed":
      updates.set({
        stage: { kind: "downloadFailed", update: preview, error: "network connection reset (preview)" },
        dialog: null,
        prefs,
      });
      return;
    case "downloaded":
      updates.set({
        stage: { kind: "downloaded", update: preview, error: null },
        dialog: null,
        prefs,
      });
      return;
  }
}

/** The newer version the top bar's update button offers, `null` while there is none to offer. */
export const availableUpdate = () => showsUpdateButton(updates());

/** Cached release notes matching the installed version, or `null` when unavailable (e.g. fresh DMG install). */
export const currentReleaseNotes = () => cachedNotesForVersion(updates(), APP_VERSION);

/** Whether this build checks for updates: packaged with an `"updater"` in nsh.json. */
export function updatesConfigured(): boolean {
  try {
    return shellInfo().version != null;
  } catch {
    return false;
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function openExternalUrl(url: string): void {
  openUrl(url).then(
    ({ opened }) => {
      if (!opened) showToast(t("updates.openDownloadNoApp"), { tone: "error" });
    },
    (error: unknown) => showToast(t("updates.openDownloadFailed", { error: errorText(error) }), { tone: "error" }),
  );
}

/** Opens the GitHub Releases archive in the default browser. */
export function openReleasesPage(): void {
  openExternalUrl(RELEASES_URL);
}

const prefsPersistence = createUpdatePrefsPersistence(Storage, {
  onLoadError: (error) => console.warn("update choices unreadable:", error),
  onSaveError: (error) => showToast(t("updates.prefsUnsaved", { error }), { tone: "error" }),
  onSilentSaveError: (error) => console.warn("update notes cache unsaved:", error),
});

export const updateActions = updateFlow<AppUpdate>({
  currentVersion: APP_VERSION,
  check: () => checkForUpdate({ locale: resolveUpdateLocale(activeLocale()) }),
  download: (onProgress) => downloadUpdate(({ received, total }) => onProgress(received, total ?? null)),
  installAndRestart,
  installOnQuit,
  openUrl: openExternalUrl,
  savePrefs: (prefs, patch, options) => prefsPersistence.save(prefs, patch, options),
  changed: (state) => updates.set(state),
  failed: (what, error) => console.warn(`update ${what} failed:`, error),
});

let postUpdateWatcherStarted = false;
let postUpdateAnnounced = false;

/** Shows a single quiet toast once the main window is visible after upgrading into a cached release. */
function watchPostUpdateToast(): void {
  if (postUpdateWatcherStarted) return;
  postUpdateWatcherStarted = true;
  effect(() => {
    if (postUpdateAnnounced) return;
    if (!orchestrationSync().loaded || onboardingOpen() || !windowOpen()) return;
    const pending = pendingUpdateAnnouncement(updates().prefs, APP_VERSION);
    if (!pending) return;
    postUpdateAnnounced = true;
    void updateActions.markNotesAnnounced(APP_VERSION);
    showToast(t("updates.updatedToast", { version: pending.version }), {
      durationMs: 8000,
      action: { label: t("updates.viewNotes"), run: openReleaseNotes },
    });
  });
}

/**
 * At launch: hydrates cached release notes (showing the one-time post-update toast once the window is ready),
 * and for packaged builds runs a quiet look plus hourly checks while the dialog is closed.
 */
export function startUpdates(): void {
  watchPostUpdateToast();
  if (!updatesConfigured()) {
    void prefsPersistence.load().then((prefs) => updateActions.hydrate(prefs));
    return;
  }
  void prefsPersistence
    .load()
    .then((prefs) => updateActions.start(prefs))
    .then(() => {
      setInterval(() => void updateActions.tick(), CHECK_EVERY_MS);
    });
}

/** "Check for updates…" in Settings › About: the dialog, where the user hears every outcome. */
export function checkForUpdatesNow(): void {
  void updateActions.checkNow();
}

/** Opens the cached release notes dialog for the current version, falling back to GitHub Releases when uncached. */
export function openReleaseNotes(): void {
  if (!updateActions.openReleaseNotes()) openReleasesPage();
}

/** Sidebar juice-cup button click: starts background download directly when available, else opens the dialog. */
export function pressUpdateButton(): void {
  if (isDevUpdatePreviewAllowed() && devUpdatePreviewMode() !== "off") {
    const current = updates();
    if (current.stage.kind === "available") {
      setDevUpdatePreview("downloading35");
      return;
    }
    updates.set({ ...current, dialog: { kind: "update" } });
    return;
  }
  void updateActions.downloadNow();
}

export function closeUpdateDialog(): void {
  if (isDevUpdatePreviewAllowed() && devUpdatePreviewMode() !== "off") {
    updates.set({ ...updates(), dialog: null });
    return;
  }
  updateActions.close();
}
