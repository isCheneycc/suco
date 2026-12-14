import { deviceCache } from "./host.ts";
// Interface state: what the main view shows, panel layout, the session list's folds and the favorite models.
// Layout, folds and favorites are remembered across launches (Storage, per device); the view is not.
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { setColorScheme, setTheme, signal, Storage } from "nsh";
import type { Effort, ProviderId } from "@suco/protocol";
import { resolveHostCommand } from "../services/hostCommand.ts";
import { type FavoriteModel, parseFavorites, toggleFavorite } from "./favoriteModels.ts";
import { parseProviderEfforts, type ProviderEfforts, setProviderEffort } from "./providerEfforts.ts";
import type { SidebarMode } from "./sidebarModel.ts";
import {
  type AccentId,
  composeTheme,
  CUSTOM_THEME_EXAMPLE,
  type CustomTheme,
  DEFAULT_ACCENT,
  parseAccent,
  parseCustomTheme,
} from "./theme.ts";
import { DEFAULT_TYPOGRAPHY, parseTypography, type TextRole, type TextStyle, type Typography } from "./typography.ts";

export type MainView = { kind: "home" } | { kind: "thread"; threadId: string } | { kind: "archived" };
export type RightTab = "overview" | "delegations" | "changes";
const RIGHT_TAB_IDS: readonly RightTab[] = ["overview", "delegations", "changes"];
/** A saved tab, or the overview for one this version does not know (an older or newer value). */
export const parseRightTab = (value: unknown): RightTab => RIGHT_TAB_IDS.find((id) => id === value) ?? "overview";

export interface Layout {
  sidebarOpen: boolean;
  rightOpen: boolean;
  sidebarWidth: number;
  rightWidth: number;
  /** The side panel's width, docked where the right panel is (it is wider, for a conversation). */
  sideWidth: number;
  rightTab: RightTab;
}

/**
 * What the side panel shows over the right panel, opened from the conversation
 * `ownerThreadId` in the main view (it closes when another shows there): a delegation's child conversation, or the
 * conversation's side chat ("旁聊").
 */
export type SideView =
  | { kind: "delegation"; threadId: string; ownerThreadId: string }
  | { kind: "side"; threadId: string; ownerThreadId: string };

export interface ListFolds {
  collapsedGroups: ReadonlySet<string>;
  expandedThreads: ReadonlySet<string>;
}

export const SIDEBAR = { size: 260, min: 240, max: 400 } as const;
export const RIGHT_PANEL = { size: 360, min: 260, max: 560 } as const;
export const SIDE_PANEL = { size: 480, min: 360, max: 640 } as const;
/** Below these window widths the right panel, then the sidebar, become drawers. */
export const RIGHT_DRAWER_BELOW = 1100;
export const SIDEBAR_DRAWER_BELOW = 720;

export const mainView = signal<MainView>({ kind: "home" });
export const layout = signal<Layout>({
  sidebarOpen: true,
  rightOpen: true,
  sidebarWidth: SIDEBAR.size,
  rightWidth: RIGHT_PANEL.size,
  sideWidth: SIDE_PANEL.size,
  rightTab: "overview",
});
/** The side panel's view while it is open; not remembered. */
export const sideView = signal<SideView | null>(null);
/** The side panel fills the main view (the conversation under it stays as it was). */
export const sideMaximized = signal(false);
export const folds = signal<ListFolds>({ collapsedGroups: new Set(), expandedThreads: new Set() });
/** The sidebar in the user's groups first, or by project alone; per device like the folds. */
export const sidebarMode = signal<SidebarMode>("grouped");
/** A saved mode, or the default for one this version does not know. */
export const parseSidebarMode = (value: unknown): SidebarMode => (value === "byProject" ? "byProject" : "grouped");
/** Drawers are transient: closed whenever the window is wide enough to dock the panel. */
export const drawers = signal({ sidebar: false, right: false });
export const favoriteModels = signal<readonly FavoriteModel[]>([]);
export const providerEfforts = signal<ProviderEfforts>({});
export type Appearance = "system" | "light" | "dark";
/** Light, dark, or as the system is (settings › general); per device like the layout. */
export const appearance = signal<Appearance>("system");
/** The composer shows Markdown as its source, not formatted; per device like the layout. */
export const composerSource = signal(false);
/** The text sizes and weights of the interface, replies, the composer and code (settings › appearance); per device. */
export const typography = signal<Typography>(DEFAULT_TYPOGRAPHY);
/** Grayscale font antialiasing (`antialiased`) vs platform default (`subpixel-antialiased`); per device, default on. */
export const fontAntialiased = signal(true);
/** Tailwind font-smoothing class applied to the root window, reading/code views, and portal overlays. */
export const fontSmoothingClass = () => (fontAntialiased() ? "antialiased" : "subpixel-antialiased");
/** Conversation content column width (settings › appearance); per device. */
export type ConversationWidth = "default" | "medium" | "wide" | "full";
export const conversationWidth = signal<ConversationWidth>("default");
export const parseConversationWidth = (value: unknown): ConversationWidth =>
  value === "medium" || value === "wide" || value === "full" ? value : "default";
export const CONVERSATION_WIDTH_CLASSES: Record<ConversationWidth, string> = {
  default: "max-w-[760px]",
  medium: "max-w-[880px]",
  wide: "max-w-[1080px]",
  full: "max-w-full",
};
export const conversationWidthClass = () => CONVERSATION_WIDTH_CLASSES[conversationWidth()];
export function setConversationWidth(value: ConversationWidth): Promise<void> {
  conversationWidth.set(value);
  return saveNow();
}
/** The accent color (settings › appearance); per device. */
export const accent = signal<AccentId>(DEFAULT_ACCENT);
/** The user's theme variables as they wrote them (JSON) and as read; applied, per device. */
export const customTheme = signal<{ text: string; theme: CustomTheme }>({ text: "", theme: {} });
/** Why the saved theme could not be applied at launch (it is kept, unapplied, for the user to fix); `null`: it was. */
export const savedThemeError = signal<string | null>(null);
/** True only when a legacy theme failed to migrate to `theme.json` and can be retried with the current draft. */
export const savedThemeRetryable = signal(false);

const KEY = "suco.ui.v1";

interface Saved {
  layout?: Partial<Layout>;
  collapsedGroups?: string[];
  expandedThreads?: string[];
  sidebarMode?: unknown;
  favoriteModels?: unknown;
  providerEfforts?: unknown;
  appearance?: unknown;
  composerSource?: unknown;
  typography?: unknown;
  fontAntialiased?: unknown;
  conversationWidth?: unknown;
  accent?: unknown;
  customTheme?: unknown;
}

const clamp = (value: unknown, bounds: { size: number; min: number; max: number }) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(bounds.max, Math.max(bounds.min, value)) : bounds.size;

/**
 * Where `theme.json` lives: `${dataDir}/theme.json` in packaged apps, `${dataDir}/dev/theme.json` in `pnpm dev`
 * (inside NSH's granted `${dataDir}` sandbox, isolated from an installed Suco.app). `null` when `dataDir` is absent.
 */
export function themeFilePath(): string | null {
  const dir = process.dataDir;
  if (!dir) return null;
  let dev = false;
  try {
    dev = resolveHostCommand().mode === "dev";
  } catch {
    dev = false;
  }
  return dev ? `${dir}/dev/theme.json` : `${dir}/theme.json`;
}

/**
 * Holds the original legacy `Storage.customTheme` string until `theme.json` is durably written, loaded from disk,
 * or explicitly reset by the user — so unrelated preference saves or reloading a missing file never wipe it.
 */
let pendingLegacyTheme: string | null = null;

const parentDir = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "";
};

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";

async function writeThemeFile(text: string): Promise<void> {
  const path = themeFilePath();
  if (!path) return;
  if (text.trim() === "") {
    try {
      await unlink(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return;
  }
  const dir = parentDir(path);
  if (dir) await mkdir(dir, { recursive: true });
  await writeFile(path, text);
}

/** Creates a starter `theme.json` when absent and returns its path so the user can open it externally. */
export async function ensureThemeFile(): Promise<string> {
  const path = themeFilePath();
  if (!path) throw new Error("当前环境没有可用的数据目录");
  try {
    await readFile(path, "utf8");
  } catch (error) {
    if (!isMissing(error)) throw error;
    const dir = parentDir(path);
    if (dir) await mkdir(dir, { recursive: true });
    const seed = customTheme().text.trim() !== "" ? customTheme().text : `${CUSTOM_THEME_EXAMPLE}\n`;
    await writeFile(path, seed);
  }
  return path;
}

/** Re-reads `${dataDir}/theme.json` after an external edit and applies it if valid. */
export async function reloadThemeFile(): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const path = themeFilePath();
  if (!path) return { ok: false, error: "当前环境没有可用的数据目录" };
  let text = "";
  let existed = true;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (!isMissing(error)) {
      return { ok: false, error: `读取 theme.json 失败：${error instanceof Error ? error.message : String(error)}` };
    }
    existed = false;
  }
  const applied = applyCustomTheme(text, false);
  if (!applied.ok) return applied;
  if (existed && pendingLegacyTheme !== null) {
    pendingLegacyTheme = null;
    await saveNow().catch(() => {});
  }
  return { ok: true, text };
}

/** Restores the saved layout; a missing or unreadable entry keeps the defaults. */
export async function loadUiState(): Promise<void> {
  let saved: Saved = {};
  try {
    saved = JSON.parse((await Storage.getItem(KEY)) ?? "{}") as Saved;
  } catch (error) {
    console.log("[client] ignoring unreadable saved layout:", error instanceof Error ? error.message : error);
  }
  const l = saved.layout ?? {};
  layout.set({
    sidebarOpen: l.sidebarOpen ?? true,
    rightOpen: l.rightOpen ?? true,
    sidebarWidth: clamp(l.sidebarWidth, SIDEBAR),
    rightWidth: clamp(l.rightWidth, RIGHT_PANEL),
    sideWidth: clamp(l.sideWidth, SIDE_PANEL),
    rightTab: parseRightTab(l.rightTab),
  });
  folds.set({
    collapsedGroups: new Set(Array.isArray(saved.collapsedGroups) ? saved.collapsedGroups : []),
    expandedThreads: new Set(Array.isArray(saved.expandedThreads) ? saved.expandedThreads : []),
  });
  sidebarMode.set(parseSidebarMode(saved.sidebarMode));
  favoriteModels.set(parseFavorites(saved.favoriteModels));
  providerEfforts.set(parseProviderEfforts(saved.providerEfforts));
  composerSource.set(saved.composerSource === true);
  typography.set(parseTypography(saved.typography));
  fontAntialiased.set(saved.fontAntialiased !== false);
  conversationWidth.set(parseConversationWidth(saved.conversationWidth));
  if (saved.appearance === "light" || saved.appearance === "dark") void setAppearance(saved.appearance, false);
  const accentId = parseAccent(saved.accent);
  const legacyText = typeof saved.customTheme === "string" ? saved.customTheme : "";
  const path = themeFilePath();
  if (path) {
    try {
      const fromFile = await readFile(path, "utf8");
      pendingLegacyTheme = null;
      savedThemeRetryable.set(false);
      loadTheme(accentId, fromFile);
      return;
    } catch (error) {
      if (!isMissing(error)) {
        const msg = `读取 theme.json 失败：${error instanceof Error ? error.message : String(error)}`;
        console.log("[client]", msg);
        // Preserve any legacy Storage backup intact while the disk file is unreadable, and do not mark Apply retryable
        // (draft is empty because the file's contents are unknown).
        pendingLegacyTheme = legacyText.trim() !== "" ? legacyText : null;
        accent.set(accentId);
        customTheme.set({ text: "", theme: {} });
        savedThemeError.set(msg);
        savedThemeRetryable.set(false);
        applyTheme(accentId, {});
        return;
      }
      if (legacyText.trim() !== "") {
        pendingLegacyTheme = legacyText;
        loadTheme(accentId, legacyText);
        // Migrate legacy Storage-stored theme once into `theme.json`; keep the original legacy copy until the file
        // write succeeds so a failed migration or later unrelated save never loses the user's only copy.
        try {
          await writeThemeFile(legacyText);
          pendingLegacyTheme = null;
          savedThemeRetryable.set(false);
          await saveNow().catch((saveError: unknown) => {
            console.log(
              "[client] clearing legacy theme copy failed:",
              saveError instanceof Error ? saveError.message : saveError,
            );
          });
        } catch (migrateError) {
          const msg = `迁移主题到 theme.json 失败：${migrateError instanceof Error ? migrateError.message : String(migrateError)}`;
          console.log("[client]", msg);
          savedThemeError.set(msg);
          savedThemeRetryable.set(true);
        }
        return;
      }
      pendingLegacyTheme = null;
      savedThemeRetryable.set(false);
      loadTheme(accentId, "");
      return;
    }
  }
  pendingLegacyTheme = null;
  savedThemeRetryable.set(false);
  loadTheme(accentId, legacyText);
}

/**
 * Makes the theme the app's (`setTheme`): `null` when it was, else NSH's error naming the value it could not read,
 * the theme shown staying as it was.
 */
function applyTheme(accentId: AccentId, custom: CustomTheme): string | null {
  try {
    setTheme(composeTheme(accentId, custom));
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The saved accent and theme variables at launch; variables that no longer read or apply are kept, unapplied. */
function loadTheme(accentId: AccentId, text: string) {
  const parsed = parseCustomTheme(text);
  const error = parsed.ok ? applyTheme(accentId, parsed.theme) : parsed.error;
  accent.set(accentId);
  if (error === null) {
    customTheme.set({ text, theme: parsed.ok ? parsed.theme : {} });
    return;
  }
  console.log("[client] the saved theme does not apply:", error);
  savedThemeError.set(error);
  customTheme.set({ text, theme: {} });
  applyTheme(accentId, {});
}

export type AccentApplyResult = { ok: true; saved: Promise<void> } | { ok: false; error: string };

/** Changes the accent color, separating apply failure from persistence failure (so retries work cleanly). */
export function setAccent(id: AccentId): AccentApplyResult {
  const error = applyTheme(id, customTheme().theme);
  if (error !== null) return { ok: false, error };
  accent.set(id);
  return { ok: true, saved: saveNow() };
}

export type ThemeApplyResult = { ok: true; saved: Promise<void> } | { ok: false; error: string };

/**
 * Applies the theme variables the user wrote: refused with the reason when they do not read or NSH cannot apply
 * them (the theme shown stays); persisted to `${dataDir}/theme.json` (or `Storage` when `dataDir` is absent).
 */
export function applyCustomTheme(text: string, syncFile = true): ThemeApplyResult {
  const parsed = parseCustomTheme(text);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const error = applyTheme(accent(), parsed.theme);
  if (error !== null) return { ok: false, error };
  customTheme.set({ text, theme: parsed.theme });
  savedThemeError.set(null);
  savedThemeRetryable.set(false);
  const saved = themeFilePath()
    ? syncFile
      ? writeThemeFile(text)
          .then(async () => {
            if (pendingLegacyTheme !== null) {
              pendingLegacyTheme = null;
              await saveNow().catch(() => {});
            }
          })
          .catch((writeError: unknown) => {
            if (pendingLegacyTheme !== null) {
              savedThemeError.set(
                `写入 theme.json 失败：${writeError instanceof Error ? writeError.message : String(writeError)}`,
              );
              savedThemeRetryable.set(true);
            }
            throw writeError;
          })
      : Promise.resolve()
    : saveNow();
  return { ok: true, saved };
}

/** Back to the built theme with the accent chosen: clears `${dataDir}/theme.json` and any legacy `Storage` copy. */
export function resetCustomTheme(): Promise<void> {
  applyTheme(accent(), {});
  customTheme.set({ text: "", theme: {} });
  savedThemeError.set(null);
  savedThemeRetryable.set(false);
  return writeThemeFile("").then(() => {
    pendingLegacyTheme = null;
    return saveNow();
  });
}

/** Shows the app in `value`; `remember` saves it at once (the promise settles once it is written). */
export function setAppearance(value: Appearance, remember = true): Promise<void> {
  appearance.set(value);
  setColorScheme(value);
  return remember ? saveNow() : Promise.resolve();
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

/** Writes what is remembered now, replacing a save still waiting; rejects when it cannot be written. */
function saveNow(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  const f = folds();
  const value: Saved = {
    layout: layout(),
    collapsedGroups: [...f.collapsedGroups],
    expandedThreads: [...f.expandedThreads],
    sidebarMode: sidebarMode(),
    favoriteModels: favoriteModels(),
    providerEfforts: providerEfforts(),
    appearance: appearance(),
    composerSource: composerSource(),
    typography: typography(),
    fontAntialiased: fontAntialiased(),
    conversationWidth: conversationWidth(),
    accent: accent(),
    ...(!themeFilePath()
      ? { customTheme: customTheme().text }
      : pendingLegacyTheme !== null
        ? { customTheme: pendingLegacyTheme }
        : {}),
  };
  return Storage.setItem(KEY, JSON.stringify(value));
}

function save() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveNow().catch((error: unknown) => {
      console.log("[client] could not save the layout:", error instanceof Error ? error.message : error);
    });
  }, 300);
}

/** Changes one role's text size or weight (settings › appearance); saved at once. */
export function setTextStyle(role: TextRole, patch: Partial<TextStyle>): Promise<void> {
  typography.set({ ...typography(), [role]: { ...typography()[role], ...patch } });
  return saveNow();
}

/** Toggles grayscale font antialiasing (settings › appearance › 字体); saved at once. */
export function setFontAntialiased(value: boolean): Promise<void> {
  fontAntialiased.set(value);
  return saveNow();
}

/** Every text size, weight and font smoothing back to the default; saved at once. */
export function resetTypography(): Promise<void> {
  typography.set(DEFAULT_TYPOGRAPHY);
  fontAntialiased.set(true);
  return saveNow();
}

/**
 * The appearance, the accent, the theme variables and the text sizes back to the defaults (local data cleared),
 * saved before the promise settles.
 */
export function resetAppearance(): Promise<void> {
  typography.set(DEFAULT_TYPOGRAPHY);
  fontAntialiased.set(true);
  conversationWidth.set("default");
  accent.set(DEFAULT_ACCENT);
  customTheme.set({ text: "", theme: {} });
  savedThemeError.set(null);
  savedThemeRetryable.set(false);
  applyTheme(DEFAULT_ACCENT, {});
  return writeThemeFile("").then(() => {
    pendingLegacyTheme = null;
    return setAppearance("system");
  });
}

/** Shows the composer's Markdown formatted or as its source (settings › general); saved at once. */
export function setComposerSource(value: boolean): Promise<void> {
  composerSource.set(value);
  return saveNow();
}

/** Stars or unstars a model of the model menu. */
export function toggleFavoriteModel(provider: ProviderId, model: string) {
  favoriteModels.set(toggleFavorite(favoriteModels(), provider, model));
  save();
}

/** Remembers the latest reasoning effort explicitly chosen for `provider` (per device). */
export function rememberProviderEffort(provider: ProviderId, effort: Effort) {
  const next = setProviderEffort(providerEfforts(), provider, effort);
  if (next === providerEfforts()) return;
  providerEfforts.set(next);
  save();
}

/** Backfills `provider`'s remembered effort only when none has been recorded yet (e.g. leaving a legacy thread). */
export function rememberProviderEffortIfMissing(provider: ProviderId, effort: Effort) {
  if (providerEfforts()[provider] !== undefined) return;
  rememberProviderEffort(provider, effort);
}

/** Clears remembered per-provider reasoning efforts (called on clear local data). */
export function resetProviderEfforts(): Promise<void> {
  providerEfforts.set({});
  return saveNow();
}

export function updateLayout(patch: Partial<Layout>) {
  layout.set({ ...layout(), ...patch });
  save();
}

const toggled = (set: ReadonlySet<string>, key: string) => {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
};

export function toggleGroup(key: string) {
  folds.set({ ...folds(), collapsedGroups: toggled(folds().collapsedGroups, key) });
  save();
}

export function setSidebarMode(mode: SidebarMode) {
  if (sidebarMode() === mode) return;
  sidebarMode.set(mode);
  save();
}

/** Unfolds a group of the sidebar (a project found from ⌘K shows its conversations). */
export function expandGroup(key: string) {
  if (!folds().collapsedGroups.has(key)) return;
  folds.set({ ...folds(), collapsedGroups: toggled(folds().collapsedGroups, key) });
  save();
}

export function toggleThreadChildren(threadId: string) {
  folds.set({ ...folds(), expandedThreads: toggled(folds().expandedThreads, threadId) });
  save();
}

/** Shows the children of a sidebar row (a new child conversation, or a delegation brought in, shows at once). */
export function expandThreadChildren(threadId: string) {
  if (folds().expandedThreads.has(threadId)) return;
  folds.set({ ...folds(), expandedThreads: new Set([...folds().expandedThreads, threadId]) });
  save();
}

export function openThread(threadId: string) {
  mainView.set({ kind: "thread", threadId });
  drawers.set({ ...drawers(), sidebar: false });
  Storage.setItem(LAST_THREAD_KEY, threadId).catch(() => {});
}

const LAST_THREAD_KEY = "suco.lastThread.v2";

/** The conversation open when the app was last used ("open the last conversation at launch"). */
export async function lastThread(): Promise<string | null> {
  try {
    return await Storage.getItem(LAST_THREAD_KEY);
  } catch {
    return null;
  }
}

/** The main window is open; closed, the app may stay in the menu bar. */
export const windowOpen = signal(true);

export function openArchived() {
  mainView.set({ kind: "archived" });
  drawers.set({ ...drawers(), sidebar: false });
}

export function openHome() {
  mainView.set({ kind: "home" });
  drawers.set({ ...drawers(), sidebar: false });
}

deviceCache.onClear(() => {
  sideView.set(null);
  sideMaximized.set(false);
  mainView.set({ kind: "home" });
  drawers.set({ sidebar: false, right: false });
});
