// Packaged releases check GitHub Releases through NSH and verify the manifest with the public key in nsh.json.
// Development runs and verification builds have no production update feed. Suco asks the user in its own dialog
// (features/updates/UpdateDialog.tsx): NSH's built-in prompt (`promptForUpdate`) is in English only.
import { readFile } from "fs/promises";
import type { ProviderSnapshot, ProviderUpdateInfo } from "@suco/protocol";
import { openUrl, signal, Storage } from "nsh";
import {
  type AppUpdate,
  checkForUpdate,
  downloadUpdate,
  installAndRestart,
  installOnQuit,
  shellInfo,
} from "nsh/updater";
import {
  DEFAULT_UPDATE_PREFS,
  parseLegacyUpdatePrefs,
  parseUpdatePrefs,
  showsUpdateButton,
  updateFlow,
  type UpdatePrefs,
  type UpdateState,
} from "../services/updateFlow.ts";
import { showToast } from "../stores/toast.ts";
import { resolveHostCommand } from "../services/hostCommand.ts";

/** How often a running app looks for a newer version. */
const CHECK_EVERY_MS = 3 * 60 * 60 * 1000;

/** The language of the notes, when the manifest has them in it. */
const LOCALE = "zh-CN";

/** Skipped version and automatic updates, per device. */
const PREFS_KEY = "suco.updates.v1";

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
        skillPrefix: "/",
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

const PREVIEW_UPDATE: AppUpdate = {
  version: "0.2.0",
  shell: true,
  canInstall: true,
  url: "https://github.com/isCheneycc/suco/releases",
  notes: "预览发布说明：用于验证侧栏果汁杯更新状态与重启提醒弹窗。",
};

export function setDevUpdatePreview(mode: DevUpdatePreviewMode): void {
  if (!isDevUpdatePreviewAllowed()) return;
  devUpdatePreviewMode.set(mode);
  const prefs = updates().prefs;
  switch (mode) {
    case "off":
      devPreviewRunningTurns.set(0);
      updates.set({ stage: { kind: "none" }, dialog: null, prefs });
      return;
    case "available":
      updates.set({ stage: { kind: "available", update: PREVIEW_UPDATE }, dialog: null, prefs });
      return;
    case "downloading35":
      updates.set({
        stage: { kind: "downloading", update: PREVIEW_UPDATE, received: 35 * 1024 * 1024, total: 100 * 1024 * 1024 },
        dialog: null,
        prefs,
      });
      return;
    case "downloading75":
      updates.set({
        stage: { kind: "downloading", update: PREVIEW_UPDATE, received: 75 * 1024 * 1024, total: 100 * 1024 * 1024 },
        dialog: null,
        prefs,
      });
      return;
    case "failed":
      updates.set({
        stage: { kind: "downloadFailed", update: PREVIEW_UPDATE, error: "network connection reset (preview)" },
        dialog: null,
        prefs,
      });
      return;
    case "downloaded":
      updates.set({
        stage: { kind: "downloaded", update: PREVIEW_UPDATE, error: null },
        dialog: null,
        prefs,
      });
      return;
  }
}

/** The newer version the top bar's update button offers, `null` while there is none to offer. */
export const availableUpdate = () => showsUpdateButton(updates());

/** Whether this build checks for updates: packaged with an `"updater"` in nsh.json. */
export function updatesConfigured(): boolean {
  try {
    return shellInfo().version != null;
  } catch {
    return false;
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Keeps the prefs; the choice holds until Suco quits even when this fails, and the toast says it is not kept. */
function savePrefs(prefs: UpdatePrefs): void {
  Storage.setItem(PREFS_KEY, JSON.stringify(prefs)).catch((error: unknown) =>
    showToast(`更新设置没有保存：${errorText(error)}`, { tone: "error" }),
  );
}

/**
 * The saved prefs. None yet: those NSH's built-in prompt kept (Suco 0.1.0 used it), carried over and saved once.
 * Unreadable: the defaults (logged).
 */
async function loadPrefs(): Promise<UpdatePrefs> {
  let saved: string | null;
  try {
    saved = await Storage.getItem(PREFS_KEY);
  } catch (error) {
    console.warn("update choices unreadable:", error);
    return DEFAULT_UPDATE_PREFS;
  }
  if (saved !== null) return parseUpdatePrefs(saved);
  const dir = process.dataDir;
  if (!dir) return DEFAULT_UPDATE_PREFS;
  let legacy: string;
  try {
    legacy = await readFile(`${dir}/updates/prompt.json`, "utf8");
  } catch {
    // None: NSH's prompt never saved a choice here.
    return DEFAULT_UPDATE_PREFS;
  }
  const prefs = parseLegacyUpdatePrefs(legacy);
  savePrefs(prefs);
  return prefs;
}

export const updateActions = updateFlow<AppUpdate>({
  check: () => checkForUpdate({ locale: LOCALE }),
  download: (onProgress) => downloadUpdate(({ received, total }) => onProgress(received, total ?? null)),
  installAndRestart,
  installOnQuit,
  openUrl: (url) => {
    openUrl(url).then(
      ({ opened }) => {
        if (!opened) showToast("打不开下载页面：没有可以打开它的应用", { tone: "error" });
      },
      (error: unknown) => showToast(`打不开下载页面：${errorText(error)}`, { tone: "error" }),
    );
  },
  savePrefs,
  changed: (state) => updates.set(state),
  failed: (what, error) => console.warn(`update ${what} failed:`, error),
});

/**
 * At launch: a quiet look (a newer version the user did not skip reveals the sidebar button, or downloads and installs
 * as the app quits once the user chose that), then one every 3 hours while the dialog is closed.
 */
export function startUpdates(): void {
  if (!updatesConfigured()) return;
  void loadPrefs()
    .then((prefs) => updateActions.start(prefs))
    .then(() => {
      setInterval(() => void updateActions.tick(), CHECK_EVERY_MS);
    });
}

/** "Check for updates…" in Settings › About: the dialog, where the user hears every outcome. */
export function checkForUpdatesNow(): void {
  void updateActions.checkNow();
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
