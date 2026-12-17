// When Suco looks for a newer version, what it tells the user and how it installs one (platform/updates.ts wires it
// to `nsh/updater`, features/updates/UpdateDialog.tsx shows it). Suco draws its own dialog: NSH's built-in prompt is
// in English only. NSH runs one update operation at a time (a check while another runs fails, a download or install
// fails while a check holds the lock) and downloads and installs what the last check found, so: one look at a time,
// none once a download has started (a newer find would replace the version being installed), and a download only
// after the look under way has settled. Pure (no NSH imports) so node:test can cover it.

import {
  CLIENT_STORAGE,
  formatStorageBlockedReason,
  parseStorageEnvelope,
  readStorageEnvelope,
  serializeVersionedPayload,
  type ReadableStorage,
  type StorageBlockedReason,
  type StorageInvalidReason,
  type WritableStorage,
} from "../stores/clientStorage.ts";
import { tr } from "../stores/i18n.ts";

/** What a check finds: `AppUpdate`'s fields the flow reads. */
export interface UpdateInfo {
  version: string;
  /** Whether this app can download and install it itself; else Install opens `url`. */
  canInstall: boolean;
  url: string;
}

/** What the user chose, kept per device. */
export interface UpdatePrefs {
  /** The version the user skipped: quiet checks say nothing about it. */
  skipped: string | null;
  /** Download a newer version found by a quiet check and install it as the app quits, without asking. */
  auto: boolean;
}

export const DEFAULT_UPDATE_PREFS: UpdatePrefs = { skipped: null, auto: false };

export type UpdatePrefsStorageResult =
  | { status: "missing"; prefs: UpdatePrefs }
  | { status: "ok"; prefs: UpdatePrefs }
  | { status: "invalid_format"; reason: StorageInvalidReason; prefs: UpdatePrefs }
  | { status: "unsupported_version"; found: number; supported: number; prefs: UpdatePrefs };

/** Parses versioned `suco.updates` storage (`{ schemaVersion: 1, skipped, auto }`). */
export function parseUpdatePrefsStorage(raw: string | null): UpdatePrefsStorageResult {
  const envelope = parseStorageEnvelope(raw, CLIENT_STORAGE.updates.version);
  if (envelope.status === "missing") return { status: "missing", prefs: DEFAULT_UPDATE_PREFS };
  if (envelope.status === "unsupported_version") return { ...envelope, prefs: DEFAULT_UPDATE_PREFS };
  if (envelope.status === "invalid_format") {
    return { status: "invalid_format", reason: envelope.reason, prefs: DEFAULT_UPDATE_PREFS };
  }
  const { skipped, auto } = envelope.payload;
  return {
    status: "ok",
    prefs: { skipped: typeof skipped === "string" && skipped ? skipped : null, auto: auto === true },
  };
}

/** Reads saved prefs; anything missing, legacy, unsupported, or unreadable falls back to defaults. */
export function parseUpdatePrefs(raw: string | null): UpdatePrefs {
  return parseUpdatePrefsStorage(raw).prefs;
}

export function serializeUpdatePrefs(prefs: UpdatePrefs): string {
  return serializeVersionedPayload(CLIENT_STORAGE.updates.version, {
    skipped: prefs.skipped,
    auto: prefs.auto,
  });
}

/**
 * Loads update prefs solely from `suco.updates` (never imports legacy `updates/prompt.json` or old keys).
 * Marks `blocked: true` on read error or unsupported newer `schemaVersion` so callers avoid clobbering storage.
 */
export async function loadUpdatePrefs(
  storage: ReadableStorage,
): Promise<{ prefs: UpdatePrefs; blocked: boolean; blockedReason?: StorageBlockedReason; error?: string }> {
  const read = await readStorageEnvelope(storage, CLIENT_STORAGE.updates);
  if (read.status === "read_error") {
    return {
      prefs: DEFAULT_UPDATE_PREFS,
      blocked: true,
      blockedReason: { kind: "read_error", error: read.message },
      error: read.message,
    };
  }
  if (read.status === "unsupported_version") {
    return {
      prefs: DEFAULT_UPDATE_PREFS,
      blocked: true,
      blockedReason: { kind: "unsupported_version", found: read.found, supported: read.supported },
      error: `unsupported updates schemaVersion ${read.found} (expected ${read.supported})`,
    };
  }
  if (read.status === "invalid_format") {
    return { prefs: DEFAULT_UPDATE_PREFS, blocked: false, error: read.message ?? read.reason };
  }
  if (read.status === "missing") {
    return { prefs: DEFAULT_UPDATE_PREFS, blocked: false };
  }
  const { skipped, auto } = read.payload;
  return {
    prefs: { skipped: typeof skipped === "string" && skipped ? skipped : null, auto: auto === true },
    blocked: false,
  };
}

/**
 * Serializes `suco.updates` writes behind the initial storage probe so saving before `load()` finishes can never
 * overwrite unsupported or unreadable storage or clobber untouched persisted fields, and notifies `onSaveError` with
 * a localized reason when write-protected.
 */
export function createUpdatePrefsPersistence(
  storage: WritableStorage,
  options: { onLoadError?: (error: string) => void; onSaveError?: (error: string) => void } = {},
) {
  let probe: Promise<{
    prefs: UpdatePrefs;
    blocked: boolean;
    blockedReason?: StorageBlockedReason;
    error?: string;
  }> | null = null;
  let currentPrefs: UpdatePrefs = DEFAULT_UPDATE_PREFS;
  let pendingPatch: Partial<UpdatePrefs> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const init = () => {
    if (!probe) {
      probe = loadUpdatePrefs(storage).then((result) => {
        currentPrefs = result.prefs;
        if (result.error) options.onLoadError?.(result.error);
        return result;
      });
    }
    return probe;
  };

  return {
    async load(): Promise<UpdatePrefs> {
      const state = await init();
      return pendingPatch ? { ...state.prefs, ...pendingPatch } : state.prefs;
    },
    save(prefs: UpdatePrefs, patch?: Partial<UpdatePrefs>): Promise<void> {
      pendingPatch = { ...pendingPatch, ...(patch ?? prefs) };
      const next = writeChain.then(async () => {
        const state = await init();
        if (state.blocked) {
          const reason = state.blockedReason
            ? formatStorageBlockedReason(state.blockedReason)
            : (state.error ?? "storage write blocked");
          options.onSaveError?.(reason);
          return;
        }
        const merged = patch ? { ...currentPrefs, ...patch } : prefs;
        currentPrefs = merged;
        try {
          await storage.setItem(CLIENT_STORAGE.updates.key, serializeUpdatePrefs(merged));
        } catch (error) {
          options.onSaveError?.(error instanceof Error ? error.message : String(error));
        }
      });
      writeChain = next;
      return next;
    },
  };
}

/** Where the newer version is: nothing known, found, downloading, downloaded, being installed, or waiting for the quit. */
export type UpdateStage<U> =
  | { kind: "none" }
  | { kind: "available"; update: U }
  | { kind: "downloading"; update: U; received: number; total: number | null }
  | { kind: "downloadFailed"; update: U; error: string }
  /** `error`: the last install that failed (the download is still there to try again). */
  | { kind: "downloaded"; update: U; error: string | null }
  | { kind: "installing"; update: U; restart: boolean }
  | { kind: "queued"; update: U };

/** What the dialog shows: the user's check, its outcome, or the newer version's stage. `null`: closed. */
export type UpdateDialog =
  | { kind: "checking" }
  | { kind: "upToDate" }
  | { kind: "checkFailed"; error: string }
  | { kind: "update" };

export interface UpdateState<U> {
  stage: UpdateStage<U>;
  dialog: UpdateDialog | null;
  prefs: UpdatePrefs;
}

export interface UpdateFlowDeps<U extends UpdateInfo> {
  /** Asks the update source (`checkForUpdate`). */
  check: () => Promise<U | null>;
  /** Downloads what the last check found (`downloadUpdate`). */
  download: (onProgress: (received: number, total: number | null) => void) => Promise<void>;
  /** Installs the download and restarts; settles only on failure (`installAndRestart`). */
  installAndRestart: () => Promise<void>;
  /** Installs the download as the app quits (`installOnQuit`). */
  installOnQuit: () => Promise<void>;
  /** Opens the update's page, where the app cannot install it itself. */
  openUrl: (url: string) => void;
  /** Keeps the prefs (per device), receiving the changed field patch so pre-load edits can merge safely. */
  savePrefs: (prefs: UpdatePrefs, patch?: Partial<UpdatePrefs>) => void;
  /** The state changed. */
  changed: (state: UpdateState<U>) => void;
  /** A quiet look, download or install that failed: logged (the user's own see it in the dialog). */
  failed: (what: string, error: unknown) => void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Stages a look may run in: once a download has started, the version it installs stays the last one found. */
const canLook = (stage: UpdateStage<unknown>) =>
  stage.kind === "none" || stage.kind === "available" || stage.kind === "downloadFailed";

/** Whether the top bar's update button shows: a newer version the user did not skip, or one on its way in. */
export function showsUpdateButton<U extends UpdateInfo>(state: UpdateState<U>): U | null {
  const { stage, prefs } = state;
  if (stage.kind === "none") return null;
  if (stage.kind === "available" && stage.update.version === prefs.skipped) return null;
  return stage.update;
}

export interface UpdateButtonMeta {
  visual: "available" | "downloading" | "downloadFailed" | "ready";
  tooltip: string;
  /** 0..100 when downloading with known total; `null` when indeterminate or not downloading. */
  percent: number | null;
}

const MB = 1024 * 1024;

/** Visual state, progress percentage, and tooltip copy for the sidebar juice-cup update button. */
export function updateButtonMeta<U extends UpdateInfo>(stage: UpdateStage<U>): UpdateButtonMeta | null {
  switch (stage.kind) {
    case "none":
      return null;
    case "available":
      return {
        visual: "available",
        tooltip: tr("updates.tooltipAvailable", { version: stage.update.version }),
        percent: null,
      };
    case "downloading": {
      const percent =
        stage.total && stage.total > 0
          ? Math.min(100, Math.max(0, Math.round((stage.received / stage.total) * 100)))
          : null;
      return {
        visual: "downloading",
        tooltip:
          percent !== null
            ? tr("updates.tooltipDownloadingPercent", { version: stage.update.version, percent })
            : tr("updates.tooltipDownloadingMb", {
                version: stage.update.version,
                mb: (stage.received / MB).toFixed(1),
              }),
        percent,
      };
    }
    case "downloadFailed":
      return {
        visual: "downloadFailed",
        tooltip: tr("updates.tooltipDownloadFailed", { version: stage.update.version }),
        percent: null,
      };
    case "downloaded":
      return {
        visual: "ready",
        tooltip: tr("updates.tooltipReady", { version: stage.update.version }),
        percent: null,
      };
    case "queued":
      return {
        visual: "ready",
        tooltip: tr("updates.tooltipQueued", { version: stage.update.version }),
        percent: null,
      };
    case "installing":
      return {
        visual: "ready",
        tooltip: tr("updates.tooltipInstalling", { version: stage.update.version }),
        percent: null,
      };
  }
}

export function updateFlow<U extends UpdateInfo>(deps: UpdateFlowDeps<U>) {
  let state: UpdateState<U> = { stage: { kind: "none" }, dialog: null, prefs: DEFAULT_UPDATE_PREFS };
  const set = (next: Partial<UpdateState<U>>) => {
    state = { ...state, ...next };
    deps.changed(state);
  };

  let looking: Promise<void> | null = null;
  type CheckIntent = "quiet" | "dialog" | "download";
  let intent: CheckIntent = "quiet";

  const settle = (found: { update: U | null } | { error: unknown }) => {
    // NSH has released the check lock. Only now can we download its latest result.
    looking = null;
    const action = intent;
    intent = "quiet";
    const dialogChecking = state.dialog?.kind === "checking";
    const showOutcome = dialogChecking || action === "download";
    if ("error" in found) {
      deps.failed("check", found.error);
      // What the last look found stays (the button too).
      if (showOutcome) set({ dialog: { kind: "checkFailed", error: message(found.error) } });
      return;
    }
    const update = found.update;
    if (!canLook(state.stage)) return;
    if (update === null) {
      // Up to date, or the version found before was withdrawn.
      set({ stage: { kind: "none" }, dialog: showOutcome ? { kind: "upToDate" } : closeUpdate() });
      return;
    }
    const same = state.stage.kind !== "none" && state.stage.update.version === update.version;
    // A failed download of this version keeps its error until the user tries again; a newer version replaces it.
    const stage: UpdateStage<U> =
      same && state.stage.kind === "downloadFailed" ? { ...state.stage, update } : { kind: "available", update };
    if (action !== "quiet") {
      set({ stage, dialog: dialogChecking ? { kind: "update" } : state.dialog });
      if (action === "download") return install(false);
      return;
    }
    set({ stage });
    if (update.version === state.prefs.skipped) return;
    if (state.prefs.auto && update.canInstall) void install(true);
  };

  /** The dialog, unless it showed the newer version that is no longer there. */
  const closeUpdate = () => (state.dialog?.kind === "update" ? null : state.dialog);

  /** Share a running check. A sidebar click requests one download even if a timer or Settings joins it. */
  const look = (request: CheckIntent): Promise<void> => {
    if (intent === "quiet" || request === "download") intent = request;
    looking ??= deps.check().then(
      (update) => settle({ update }),
      (error: unknown) => settle({ error }),
    );
    return looking;
  };

  /** Downloads the version found, then installs it as the app quits (`quietly`) or asks how (the dialog's Install). */
  const install = async (quietly: boolean): Promise<void> => {
    const s = state.stage;
    if (s.kind !== "available" && s.kind !== "downloadFailed") return;
    if (looking) return look("download");
    const update = s.update;
    if (!update.canInstall) {
      deps.openUrl(update.url);
      set({ dialog: null });
      return;
    }
    if (state.prefs.skipped === update.version) applyPrefsPatch({ skipped: null });
    set({ stage: { kind: "downloading", update, received: 0, total: null } });
    try {
      await deps.download((received, total) => {
        if (state.stage.kind === "downloading" && state.stage.update === update)
          set({ stage: { kind: "downloading", update, received, total } });
      });
    } catch (error) {
      if (quietly) deps.failed("download", error);
      set({ stage: { kind: "downloadFailed", update, error: message(error) } });
      return;
    }
    set({ stage: { kind: "downloaded", update, error: null } });
    if (quietly) await installLater(true);
  };

  const installLater = async (quietly = false): Promise<void> => {
    const s = state.stage;
    if (s.kind !== "downloaded") return;
    set({ stage: { kind: "installing", update: s.update, restart: false } });
    try {
      await deps.installOnQuit();
    } catch (error) {
      if (quietly) deps.failed("install", error);
      set({ stage: { kind: "downloaded", update: s.update, error: message(error) } });
      return;
    }
    set({ stage: { kind: "queued", update: s.update }, dialog: quietly ? state.dialog : null });
  };

  let started = false;
  let pendingPatch: Partial<UpdatePrefs> = {};

  const applyPrefsPatch = (patch: Partial<UpdatePrefs>) => {
    if (!started) pendingPatch = { ...pendingPatch, ...patch };
    const prefs = { ...state.prefs, ...patch };
    set({ prefs });
    deps.savePrefs(prefs, patch);
  };

  return {
    state: () => state,
    /** At launch, with the saved prefs: a quiet look that reveals the sidebar button without opening the dialog, or
     * downloads and installs as the app quits once the user chose that. */
    start: (prefs: UpdatePrefs): Promise<void> => {
      started = true;
      const merged: UpdatePrefs = { ...prefs, ...pendingPatch };
      pendingPatch = {};
      set({ prefs: merged });
      return look("quiet");
    },
    /** Now and then: a quiet look (the button follows it), unless the dialog is open or a download has started. */
    tick: (): Promise<void> => (state.dialog !== null || !canLook(state.stage) ? Promise.resolve() : look("quiet")),
    /** "Check for updates…" in Settings › About: the dialog, with a look first unless a download has started. */
    checkNow: (): Promise<void> => {
      if (state.dialog !== null) return looking ?? Promise.resolve();
      if (!canLook(state.stage)) {
        set({ dialog: { kind: "update" } });
        return Promise.resolve();
      }
      set({ dialog: { kind: "checking" } });
      return look("dialog");
    },
    /**
     * Sidebar update icon click:
     * - `available`: rechecks silently, then downloads the current release or opens its download page
     * - `downloading` / `downloadFailed` / `downloaded` / `queued` / `installing`: opens the update dialog
     */
    downloadNow: (): Promise<void> => {
      const s = state.stage;
      if (s.kind === "none") return Promise.resolve();
      if (s.kind === "available") return look("download");
      set({ dialog: { kind: "update" } });
      return Promise.resolve();
    },
    /** Closes the dialog; a download goes on. */
    close: (): void => set({ dialog: null }),
    /** "Skip this version": quiet checks say nothing about it until a newer one comes. */
    skip: (): void => {
      const s = state.stage;
      if (s.kind !== "available" && s.kind !== "downloadFailed") return;
      applyPrefsPatch({ skipped: s.update.version });
      set({ stage: { kind: "available", update: s.update }, dialog: null });
    },
    /** "Install update" and, after a failed download, "Try again". */
    install: (): Promise<void> => install(false),
    /** Installs the download now and restarts. */
    restart: async (): Promise<void> => {
      const s = state.stage;
      if (s.kind !== "downloaded" && s.kind !== "queued") return;
      set({ stage: { kind: "installing", update: s.update, restart: true } });
      try {
        await deps.installAndRestart();
      } catch (error) {
        set({ stage: { kind: "downloaded", update: s.update, error: message(error) } });
      }
    },
    /** Installs the download as the app quits. */
    installOnQuit: (): Promise<void> => installLater(),
    /** "Automatically download and install updates". */
    setAuto: (auto: boolean): void => applyPrefsPatch({ auto }),
  };
}

export type UpdateFlow<U extends UpdateInfo> = ReturnType<typeof updateFlow<U>>;
