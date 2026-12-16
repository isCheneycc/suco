// Pure dialog-lifetime draft and inline-error helpers for SettingsDialog (zero NSH imports, tested via node:test).
import { tr } from "./i18n.ts";
import { type KeyProblem, reservedKeyUse, shortcutDef, type ShortcutId } from "./shortcuts.ts";
import { formatThemeError, type ThemeError } from "./theme.ts";

/**
 * Custom theme JSON editor state kept for the lifetime of an open Settings dialog.
 * Switching sections inside Settings preserves unsaved text and structured errors;
 * closing the dialog discards them and never auto-saves unconfirmed edits.
 */
export interface CustomThemeDraftState {
  readonly draft: string;
  readonly error: ThemeError | null;
  readonly dirty: boolean;
}

export function createCustomThemeDraft(savedText: string): CustomThemeDraftState {
  return { draft: savedText, error: null, dirty: false };
}

/** Updates draft text on user edit; ignores no-op value echoes so remounting does not clear inline errors. */
export function editCustomThemeDraft(
  state: CustomThemeDraftState,
  value: string,
  savedText: string,
): CustomThemeDraftState {
  if (value === state.draft) return state;
  return { draft: value, error: null, dirty: value !== savedText };
}

/** Records a structured validation/apply/reload error while preserving the unsaved draft intact. */
export function failCustomThemeDraft(state: CustomThemeDraftState, detail: ThemeError): CustomThemeDraftState {
  return { ...state, error: detail };
}

/** Commits confirmed/reloaded theme text as clean with no inline error. */
export function commitCustomThemeDraft(savedText: string): CustomThemeDraftState {
  return { draft: savedText, error: null, dirty: false };
}

/** Resets the draft to empty after an explicit Restore Default action. */
export function resetCustomThemeDraft(): CustomThemeDraftState {
  return { draft: "", error: null, dirty: false };
}

/** Synchronizes clean drafts when the persisted theme text changes externally; never clobbers dirty edits. */
export function syncCustomThemeDraft(state: CustomThemeDraftState, savedText: string): CustomThemeDraftState {
  if (state.dirty || state.draft === savedText) return state;
  return { ...state, draft: savedText };
}

/** Resolves the active-locale inline problem line for the custom theme editor at display time. */
export function resolveCustomThemeProblem(
  state: CustomThemeDraftState,
  savedText: string,
  savedError: string | null,
): string | null {
  if (state.error) return formatThemeError(state.error);
  if (savedError && state.draft === savedText) {
    return tr("settings.appearance.savedThemeError", { error: savedError });
  }
  return null;
}

/** Structured shortcut validation/conflict notice kept across section switches and translated at display time. */
export type ShortcutNotice =
  | { readonly id: ShortcutId; readonly kind: "problem"; readonly problem: KeyProblem; readonly keys: string }
  | { readonly id: ShortcutId; readonly kind: "unsupported"; readonly key: string };

export function shortcutNoticeReplaceKey(notice: ShortcutNotice | null): string | undefined {
  if (notice?.kind === "problem" && notice.problem.kind === "conflict") return notice.keys;
  return undefined;
}

export function formatShortcutNotice(notice: ShortcutNotice, formatKeys: (keys: string) => string): string {
  if (notice.kind === "unsupported") {
    return tr("settings.shortcuts.unsupportedKey", { key: notice.key });
  }
  switch (notice.problem.kind) {
    case "needsModifier":
      return tr("settings.shortcuts.needsModifier");
    case "fixed":
      return tr("settings.shortcuts.fixedEsc");
    case "reserved":
      return tr("settings.shortcuts.reserved", {
        keys: formatKeys(notice.keys),
        use: reservedKeyUse(notice.keys) ?? notice.problem.use,
      });
    case "conflict":
      return tr("settings.shortcuts.conflict", {
        keys: formatKeys(notice.keys),
        label: shortcutDef(notice.problem.with).label,
      });
    case "invalid":
      return tr("settings.shortcuts.invalidKey");
  }
}

export type LaunchAtLoginState =
  | { readonly kind: "loading" }
  | { readonly kind: "known"; readonly enabled: boolean; readonly refreshError: string | null }
  | { readonly kind: "failed"; readonly error: string };

export interface LaunchAtLoginDriver {
  get: () => Promise<boolean>;
  set: (checked: boolean) => Promise<void>;
  onChange: (state: LaunchAtLoginState) => void;
  onError: (error: unknown) => void;
}

export interface LaunchAtLoginController {
  state(): LaunchAtLoginState;
  refresh(): Promise<void>;
  set(checked: boolean): Promise<boolean>;
}

function describeLaunchAtLoginError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.trim() !== "" ? text : String(error);
}

function sameLaunchAtLoginState(a: LaunchAtLoginState, b: LaunchAtLoginState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "loading") return true;
  if (a.kind === "failed" && b.kind === "failed") return a.error === b.error;
  if (a.kind === "known" && b.kind === "known") return a.enabled === b.enabled && a.refreshError === b.refreshError;
  return false;
}

/**
 * Caches the system launch-at-login state across Settings section switches so returning to General never
 * flashes the toggle disabled. Distinguishes loading, known (with optional refresh error), and initial read
 * failure; serializes user writes and discards older in-flight reads so stale responses cannot overwrite
 * newer reads or user toggles.
 */
export function createLaunchAtLoginController(driver: LaunchAtLoginDriver): LaunchAtLoginController {
  let current: LaunchAtLoginState = { kind: "loading" };
  let readSeq = 0;
  let writeEpoch = 0;
  let pendingWrites = 0;
  let writeQueue: Promise<void> = Promise.resolve();

  const publish = (next: LaunchAtLoginState) => {
    if (sameLaunchAtLoginState(current, next)) return;
    current = next;
    driver.onChange(current);
  };

  async function refresh(): Promise<void> {
    if (pendingWrites > 0) return;
    const myRead = ++readSeq;
    const myWriteEpoch = writeEpoch;
    try {
      const enabled = await driver.get();
      if (pendingWrites === 0 && myWriteEpoch === writeEpoch && myRead === readSeq) {
        publish({ kind: "known", enabled, refreshError: null });
      }
    } catch (error) {
      if (pendingWrites === 0 && myWriteEpoch === writeEpoch && myRead === readSeq) {
        const message = describeLaunchAtLoginError(error);
        publish(
          current.kind === "known"
            ? { kind: "known", enabled: current.enabled, refreshError: message }
            : { kind: "failed", error: message },
        );
      }
    }
  }

  function set(checked: boolean): Promise<boolean> {
    writeEpoch++;
    readSeq++;
    pendingWrites++;
    const run = writeQueue.then(async () => {
      try {
        await driver.set(checked);
        publish({ kind: "known", enabled: checked, refreshError: null });
        return true;
      } catch (error) {
        driver.onError(error);
        return false;
      } finally {
        pendingWrites--;
      }
    });
    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    state: () => current,
    refresh,
    set,
  };
}
