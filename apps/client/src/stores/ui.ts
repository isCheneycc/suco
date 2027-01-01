import { openConversation } from "./conversations.ts";
import { deviceCache, onOrchestrationEvent, orchestration, orchestrationSync } from "./host.ts";
// Interface state: what the main view shows, panel layout, the session list's folds and the favorite models.
// Layout, folds and favorites are remembered across launches (Storage, per device); the view is not.
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { batch, untracked, computed, effect, setColorScheme, setTheme, signal, Storage } from "nsh";
import { type Effort, effortOverrideKey, type ProviderId } from "@suco/protocol/client";
import { resolveHostCommand } from "../services/hostCommand.ts";
import { shouldLeaveOnArchived } from "./archiveNavigation.ts";
import { createLastThreadStorageController } from "./clientStorage.ts";
import { type Density, type DensitySurface, resolveSurfaceDensity, ROW_DENSITY } from "./density.ts";
import { type FavoriteModel, toggleFavorite } from "./favoriteModels.ts";
import { type HiddenModel, setModelHidden } from "./hiddenModels.ts";
import { pickHomeGreeting } from "./homeGreeting.ts";
import { tr } from "./i18n.ts";
import type { AppLocale, LanguagePreference } from "./locale.ts";
import type { ModelPickerTab } from "./modelPickerTab.ts";
import type { OrchestrationState } from "./orchestrationState.ts";
import { type ProviderEfforts, setProviderEffort } from "./providerEfforts.ts";
import {
  applySidebarOrderEvent,
  reconcileHiddenProjects,
  reconcileSidebarOrder,
  type SidebarMode,
} from "./sidebarModel.ts";
import {
  EMPTY_SIDEBAR_ORDER,
  type SidebarOrder,
  type SidebarOrderStore,
  withGroupOrder,
  withProjectOrder,
  withThreadOrder,
} from "./sidebarOrder.ts";
import {
  type AccentId,
  composeTheme,
  type CustomTheme,
  DEFAULT_ACCENT,
  formatThemeError,
  parseCustomTheme,
  type ThemeError,
  themeFileSeed,
} from "./theme.ts";
import type { TextRole, TextStyle } from "./typography.ts";
import {
  type Appearance,
  changeLayout,
  changePreference,
  changeSessionLayout,
  CONVERSATION_WIDTH_CLASSES,
  type ConversationWidth,
  formatUiStorageError,
  type Layout,
  type MessageBubbleStyle,
  parseUiState,
  parseUiStorage,
  reconcileSessionLayouts,
  resolveLayout,
  resolveSessionLayout,
  resolveUiPreferences,
  serializeUiState,
  type SessionLayout,
  type SessionLayouts,
  type SidebarAction,
  sidebarTransition,
  UI_STORAGE_KEY,
  type UiOverrides,
  type UiStorageError,
} from "./uiPreferences.ts";

export { type Appearance, type ConversationWidth, type Layout, SIDEBAR } from "./uiPreferences.ts";

export type MainView = { kind: "home" } | { kind: "thread"; threadId: string } | { kind: "archived" };
export type RightTab = "overview" | "delegations" | "changes";
export interface ListFolds {
  collapsedGroups: ReadonlySet<string>;
  expandedThreads: ReadonlySet<string>;
}

export const SIDEBAR_DRAWER_BELOW = 720;

export const mainView = signal<MainView>({ kind: "home" });
export const homeGreeting = signal(pickHomeGreeting());
const layoutChanges = signal<Partial<Layout>>({});
export const layout = computed(() => resolveLayout(layoutChanges()));
const sessionLayouts = signal<SessionLayouts>(new Map());
export const layoutForSession = (owner: string | null) => resolveSessionLayout(layout(), sessionLayouts(), owner);
export const folds = signal<ListFolds>({ collapsedGroups: new Set(), expandedThreads: new Set() });
export const hiddenProjects = signal<ReadonlySet<string>>(new Set());
/** A row to scroll to once it is listed (`header:<group key>`): a project revealed from ⌘K or re-adding. */
export const revealRow = signal<string | null>(null);
export const sidebarOrder = signal<SidebarOrder>(EMPTY_SIDEBAR_ORDER);
const overrides = signal<UiOverrides>({});
const preferences = computed(() => resolveUiPreferences(overrides()));
// Project and group navigation temporarily reveals a mode without replacing the user's choice.
const temporarySidebarMode = signal<SidebarMode | null>(null);
export const sidebarMode = computed(() => temporarySidebarMode() ?? preferences().sidebarMode);
/** Drawers are transient: closed whenever the window is wide enough to dock the panel. */
export const drawers = signal({ sidebar: false });
export const favoriteModels = signal<readonly FavoriteModel[]>([]);
export const hiddenModels = signal<readonly HiddenModel[]>([]);
export const modelPickerTab = signal<ModelPickerTab | null>(null);
export const providerEfforts = signal<ProviderEfforts>({});
// Only new @ tags consult this device preference. The main picker and existing tags never inherit it.
export const mentionEfforts = signal<Readonly<Record<string, Effort>>>({});
export function rememberMentionEffort(provider: ProviderId, model: string, effort: Effort | null) {
  const key = effortOverrideKey(provider, model);
  if ((mentionEfforts()[key] ?? null) === effort) return;
  const next = { ...mentionEfforts() };
  if (effort === null) delete next[key];
  else next[key] = effort;
  mentionEfforts.set(next);
  save();
}
export const appearance = computed(() => preferences().appearance);
export const appearanceCustomized = computed(() => overrides().appearance !== undefined);
/** Explicit language override (`"zh-CN"` | `"en"`), or `undefined` when following the system language. */
export const languageOverride = computed<AppLocale | undefined>(() => overrides().language);
export const languageChoice = computed<LanguagePreference>(() => overrides().language ?? "system");
/** Structured reason why `suco.ui` could not be read or parsed at launch; formatted lazily at display time. */
const uiStorageErrorState = signal<UiStorageError | null>(null);
/** Non-null when `suco.ui` could not be read or parsed at launch; preserves error and blocks silent overwrite. */
export const uiStorageError = computed<string | null>(() => {
  const err = uiStorageErrorState();
  return err ? formatUiStorageError(err) : null;
});

let onLocaleSync: (() => void) | null = null;
export function registerLocaleSync(fn: (() => void) | null): void {
  onLocaleSync = fn;
}

export function setLanguage(value: LanguagePreference): Promise<void> {
  overrides.set(changePreference(overrides(), { type: "language", value }));
  onLocaleSync?.();
  return saveNow();
}
export const composerSource = computed(() => preferences().composerSource);
export const typography = computed(() => preferences().typography);
export const typographyOverrides = computed(() => overrides().typography);
export const typographyCustomized = computed(
  () => typographyOverrides() !== undefined || overrides().fontAntialiased !== undefined,
);
export const fontAntialiased = computed(() => preferences().fontAntialiased);
/** Tailwind font-smoothing class applied to the root window, reading/code views, and portal overlays. */
export const fontSmoothingClass = () => (fontAntialiased() ? "antialiased" : "subpixel-antialiased");
export const conversationWidth = computed(() => preferences().conversationWidth);
export const conversationWidthClass = () => CONVERSATION_WIDTH_CLASSES[conversationWidth()];
export const conversationWidthChoice = computed(() => overrides().conversationWidth ?? "default");
export const sidebarDensityChoice = computed(() => overrides().density?.sidebar ?? "default");

export function setConversationWidth(value: ConversationWidth): Promise<void> {
  overrides.set(changePreference(overrides(), { type: "conversationWidth", value }));
  return saveNow();
}
export const messageBubbleStyle = computed(() => preferences().messageBubbleStyle);

export function setMessageBubbleStyle(value: MessageBubbleStyle): Promise<void> {
  overrides.set(changePreference(overrides(), { type: "messageBubbleStyle", value }));
  return saveNow();
}
export const density = computed(() => preferences().density);
export const surfaceDensity = (surface: DensitySurface) => resolveSurfaceDensity(density(), surface);
export function rowDensity<S extends DensitySurface>(surface: S): (typeof ROW_DENSITY)[S][Density] {
  return ROW_DENSITY[surface][surfaceDensity(surface)];
}

export function setSidebarDensity(value: Density): Promise<void> {
  overrides.set(changePreference(overrides(), { type: "density", surface: "sidebar", value }));
  return saveNow();
}

/** The accent color (settings › appearance); per device. */
export const accent = computed(() => preferences().accent);
export const accentCustomized = computed(() => overrides().accent !== undefined);
/** The user's theme variables as they wrote them (JSON) and as read; applied, per device. */
export const customTheme = signal<{ text: string; theme: CustomTheme }>({ text: "", theme: {} });
/** Structured reason why the saved theme could not be applied at launch; formatted reactively at display time. */
const savedThemeErrorState = signal<ThemeError | null>(null);
/** Why the saved theme could not be applied at launch (it is kept, unapplied, for the user to fix); `null`: it was. */
export const savedThemeError = computed<string | null>(() => {
  const err = savedThemeErrorState();
  return err ? formatThemeError(err) : null;
});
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
  if (!path) throw new Error(tr("errors.noDataDir"));
  try {
    await readFile(path, "utf8");
  } catch (error) {
    if (!isMissing(error)) throw error;
    const dir = parentDir(path);
    if (dir) await mkdir(dir, { recursive: true });
    await writeFile(path, themeFileSeed(customTheme().text));
  }
  return path;
}

/** Reads `${dataDir}/theme.json` without applying side effects so callers can guard against stale async completions. */
export async function readThemeFile(): Promise<
  { ok: true; text: string } | { ok: false; error: string; detail: ThemeError }
> {
  const path = themeFilePath();
  if (!path) {
    const detail: ThemeError = { kind: "noDataDir" };
    return { ok: false, error: formatThemeError(detail), detail };
  }
  let text = "";
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (!isMissing(error)) {
      const detail: ThemeError = {
        kind: "readFile",
        error: error instanceof Error ? error.message : String(error),
      };
      return { ok: false, error: formatThemeError(detail), detail };
    }
  }
  return { ok: true, text };
}

/** Load choices before applying the theme. A missing file leaves the selected palette intact. */
export async function loadUiState(onPreferencesLoaded?: () => void): Promise<void> {
  // Eagerly probe `suco.lastThread` regardless of `launchView` so higher-version or unreadable data is never overwritten (R1-7).
  const lastThreadProbe = lastThreadStore.init();
  let raw: string | null = null;
  let readError: string | null = null;
  try {
    raw = await Storage.getItem(UI_STORAGE_KEY);
  } catch (error) {
    readError = error instanceof Error ? error.message : String(error);
    console.log("[client] could not read saved UI preferences:", readError);
  }
  const result = readError !== null ? null : parseUiStorage(raw);
  if (readError !== null) {
    uiStorageErrorState.set({ kind: "readError", message: readError });
  } else if (result?.status === "error") {
    uiStorageErrorState.set(result.detail);
    console.log("[client] ignoring unreadable saved UI preferences:", result.error);
  } else {
    uiStorageErrorState.set(null);
  }
  const state = result ?? parseUiState(undefined);
  const { runtime } = state;
  layoutChanges.set(runtime.layout);
  sessionLayouts.set(runtime.sessionLayouts);
  folds.set({
    collapsedGroups: new Set(runtime.collapsedGroups),
    expandedThreads: new Set(runtime.expandedThreads),
  });
  hiddenProjects.set(new Set(runtime.hiddenProjects));
  sidebarOrder.set(runtime.sidebarOrder);
  startUiStateReconciler();
  favoriteModels.set(runtime.favoriteModels);
  hiddenModels.set(runtime.hiddenModels);
  modelPickerTab.set(runtime.modelPickerTab);
  providerEfforts.set(runtime.providerEfforts);
  mentionEfforts.set(runtime.mentionEfforts);
  overrides.set(state.overrides);
  onPreferencesLoaded?.();
  setColorScheme(state.preferences.appearance);
  const path = themeFilePath();
  let text = "";
  let fileReadError: ThemeError | null = null;
  if (path) {
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (!isMissing(error)) {
        fileReadError = {
          kind: "readFile",
          error: error instanceof Error ? error.message : String(error),
        };
        console.log("[client]", formatThemeError(fileReadError));
        savedThemeErrorState.set(fileReadError);
      }
    }
  } else {
    text = runtime.customTheme ?? "";
  }
  if (!fileReadError) loadTheme(accent(), text);
  await lastThreadProbe;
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
  const detail: ThemeError | null = parsed.ok
    ? (() => {
        const appliedErr = applyTheme(accentId, parsed.theme);
        return appliedErr !== null ? { kind: "raw", message: appliedErr } : null;
      })()
    : parsed.detail;
  if (detail === null) {
    savedThemeErrorState.set(null);
    customTheme.set({ text, theme: parsed.ok ? parsed.theme : {} });
    return;
  }
  console.log("[client] the saved theme does not apply:", formatThemeError(detail));
  savedThemeErrorState.set(detail);
  customTheme.set({ text, theme: {} });
  applyTheme(accentId, {});
}

export type AccentApplyResult = { ok: true; saved: Promise<void> } | { ok: false; error: string };

/** Changes the accent color, separating apply failure from persistence failure (so retries work cleanly). */
export function setAccent(id: AccentId): AccentApplyResult {
  const error = applyTheme(id, customTheme().theme);
  if (error !== null) return { ok: false, error };
  overrides.set(changePreference(overrides(), { type: "accent", value: id }));
  return { ok: true, saved: saveNow() };
}

export class AccentApplyError extends Error {}

export async function resetAccent(): Promise<void> {
  const error = applyTheme(DEFAULT_ACCENT, customTheme().theme);
  if (error !== null) throw new AccentApplyError(error);
  overrides.set(changePreference(overrides(), { type: "resetAccent" }));
  await saveNow();
}

export type ThemeApplyResult = { ok: true; saved: Promise<void> } | { ok: false; error: string; detail: ThemeError };

/**
 * Applies the theme variables the user wrote: refused with the reason when they do not read or NSH cannot apply
 * them (the theme shown stays); persisted to `${dataDir}/theme.json` (or `Storage` when `dataDir` is absent).
 */
export function applyCustomTheme(text: string, syncFile = true): ThemeApplyResult {
  const parsed = parseCustomTheme(text);
  if (!parsed.ok) return { ok: false, error: parsed.error, detail: parsed.detail };
  const error = applyTheme(accent(), parsed.theme);
  if (error !== null) return { ok: false, error, detail: { kind: "raw", message: error } };
  customTheme.set({ text, theme: parsed.theme });
  savedThemeErrorState.set(null);
  const saved = !syncFile ? Promise.resolve() : themeFilePath() ? writeThemeFile(text) : saveNow();
  return { ok: true, saved };
}

/** Clear the theme variables independently of the selected accent. */
export async function resetCustomTheme(): Promise<void> {
  const error = applyTheme(accent(), {});
  if (error !== null) throw new Error(error);
  customTheme.set({ text: "", theme: {} });
  savedThemeErrorState.set(null);
  if (themeFilePath()) await writeThemeFile("");
  else await saveNow();
}

export function setAppearance(value: Appearance): Promise<void> {
  setColorScheme(value);
  overrides.set(changePreference(overrides(), { type: "appearance", value }));
  return saveNow();
}

/** Return only the color scheme to the product default, leaving palette and theme.json alone. */
export function resetAppearancePreference(): Promise<void> {
  const next = changePreference(overrides(), { type: "resetAppearancePreference" });
  setColorScheme(resolveUiPreferences(next).appearance);
  overrides.set(next);
  return saveNow();
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

/** Writes what is remembered now, replacing a save still waiting; rejects when it cannot be written. */
function saveNow(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  const readError = uiStorageError();
  if (readError !== null) {
    return Promise.reject(new Error(readError));
  }
  const f = folds();
  const value = serializeUiState(overrides(), {
    layout: layoutChanges(),
    sessionLayouts: sessionLayouts(),
    collapsedGroups: [...f.collapsedGroups],
    expandedThreads: [...f.expandedThreads],
    hiddenProjects: [...hiddenProjects()],
    sidebarOrder: sidebarOrder(),
    favoriteModels: favoriteModels(),
    hiddenModels: hiddenModels(),
    modelPickerTab: modelPickerTab(),
    providerEfforts: providerEfforts(),
    mentionEfforts: mentionEfforts(),
    customTheme: themeFilePath() ? undefined : customTheme().text,
  });
  return Storage.setItem(UI_STORAGE_KEY, value);
}

function save() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveNow().catch((error: unknown) => {
      console.log("[client] could not save the layout:", error instanceof Error ? error.message : error);
    });
  }, 300);
}

/** A null value means the option explicitly labelled as the default. */
export function setTextStyle(role: TextRole, field: keyof TextStyle, value: number | null): Promise<void> {
  overrides.set(changePreference(overrides(), { type: "text", role, field, value }));
  return saveNow();
}

export function setFontAntialiased(value: boolean): Promise<void> {
  overrides.set(changePreference(overrides(), { type: "fontAntialiased", value }));
  return saveNow();
}

export function resetTypography(): Promise<void> {
  overrides.set(changePreference(overrides(), { type: "resetTypography" }));
  return saveNow();
}

export function setComposerSource(value: boolean): Promise<void> {
  overrides.set(changePreference(overrides(), { type: "composerSource", value }));
  return saveNow();
}

/** Stars or unstars a model of the model menu. */
export function toggleFavoriteModel(provider: ProviderId, model: string) {
  favoriteModels.set(toggleFavorite(favoriteModels(), provider, model));
  save();
}

/** Shows or hides a model in picker and mention candidate lists, saving immediately like other Settings toggles. */
export function setModelVisible(provider: ProviderId, model: string, visible: boolean): Promise<void> {
  const current = hiddenModels();
  const next = setModelHidden(current, provider, model, !visible);
  if (next === current) return Promise.resolve();
  hiddenModels.set(next);
  return saveNow();
}

/** Only explicit tab presses update this device preference, never a temporary provider fallback. */
export function rememberModelPickerTab(tab: ModelPickerTab) {
  if (modelPickerTab() === tab) return;
  modelPickerTab.set(tab);
  saveNow().catch((error: unknown) => {
    console.log("[client] could not save the model picker tab:", error);
  });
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

export function updateLayout(patch: Partial<Omit<Layout, keyof SessionLayout>>) {
  const next = changeLayout(layoutChanges(), patch);
  if (next === layoutChanges()) return;
  layoutChanges.set(next);
  save();
}

function setSessionLayouts(next: SessionLayouts) {
  if (next === untracked(sessionLayouts)) return;
  sessionLayouts.set(next);
  save();
}

export function updateSessionLayout(owner: string, choice: SessionLayout) {
  setSessionLayouts(changeSessionLayout(layout(), sessionLayouts(), owner, choice));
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

export function setSidebarMode(action: SidebarAction) {
  const next = sidebarTransition(overrides(), action);
  temporarySidebarMode.set(next.temporaryMode);
  if (next.overrides === overrides()) return;
  overrides.set(next.overrides);
  save();
}

/** Unfolds a group of the sidebar (a project found from ⌘K shows its conversations). */
export function expandGroup(key: string) {
  if (!folds().collapsedGroups.has(key)) return;
  folds.set({ ...folds(), collapsedGroups: toggled(folds().collapsedGroups, key) });
  save();
}

/** Hides an empty project from the sidebar (device-local); returns true when state changed. */
export function hideProject(projectId: string): boolean {
  const current = untracked(hiddenProjects);
  if (current.has(projectId)) return false;
  const next = new Set(current);
  next.add(projectId);
  hiddenProjects.set(next);
  save();
  return true;
}

/** Restores a hidden project to the sidebar (device-local); returns true when state changed. */
export function unhideProject(projectId: string): boolean {
  const current = untracked(hiddenProjects);
  if (!current.has(projectId)) return false;
  const next = new Set(current);
  next.delete(projectId);
  hiddenProjects.set(next);
  save();
  return true;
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

const lastThreadStore = createLastThreadStorageController(Storage);

export interface HomeNavigationHooks {
  onLeaveHome: () => void;
  onOpenBlankHome: (onHome: boolean, projectId?: string | null) => void;
  onOpenParkedDraft: (onHome: boolean, draftId: string) => boolean;
}

let homeNavigation: HomeNavigationHooks | null = null;
export function registerHomeNavigation(hooks: HomeNavigationHooks | null): void {
  homeNavigation = hooks;
}

export function openThread(threadId: string, opts: { leaveHome?: boolean } = {}) {
  const current = untracked(mainView);
  const changed = current.kind !== "thread" || current.threadId !== threadId;
  const open = untracked(drawers);
  if (!changed && !open.sidebar) return;
  batch(() => {
    if (changed) {
      if (current.kind === "home" && opts.leaveHome !== false) homeNavigation?.onLeaveHome();
      openConversation(threadId);
      mainView.set({ kind: "thread", threadId });
      void lastThreadStore.write(threadId);
    }
    if (open.sidebar) drawers.set({ ...open, sidebar: false });
  });
}

/** The conversation open when the app was last used ("open the last conversation at launch"). */
export function lastThread(): Promise<string | null> {
  return lastThreadStore.read();
}

/** The main window is open; closed, the app may stay in the menu bar. */
export const windowOpen = signal(true);

export function openArchived() {
  const current = untracked(mainView);
  batch(() => {
    if (current.kind === "home") homeNavigation?.onLeaveHome();
    mainView.set({ kind: "archived" });
    drawers.set({ ...untracked(drawers), sidebar: false });
  });
}

export function openHome() {
  openBlankHome();
}

export function openHomeInProject(projectId: string | null) {
  openBlankHome(projectId);
}

function openBlankHome(projectId?: string | null) {
  const onHome = untracked(mainView).kind === "home";
  batch(() => {
    homeNavigation?.onOpenBlankHome(onHome, projectId);
    homeGreeting.set(pickHomeGreeting());
    if (!onHome) mainView.set({ kind: "home" });
    drawers.set({ ...untracked(drawers), sidebar: false });
  });
}

export function openHomeDraft(draftId: string) {
  const onHome = untracked(mainView).kind === "home";
  batch(() => {
    if (homeNavigation && !homeNavigation.onOpenParkedDraft(onHome, draftId)) return;
    if (!onHome) mainView.set({ kind: "home" });
    drawers.set({ ...untracked(drawers), sidebar: false });
  });
}

/** Switches `mainView` to `"home"` directly without triggering park/new-blank transitions (used by eviction undo). */
export function showHomeView() {
  batch(() => {
    if (untracked(mainView).kind !== "home") mainView.set({ kind: "home" });
    drawers.set({ ...untracked(drawers), sidebar: false });
  });
}

/** Device-local `SidebarOrderStore` adapter backed by `suco.ui`. */
export const sidebarOrderStore: SidebarOrderStore = {
  read: () => untracked(sidebarOrder),
  reorderProjects(nextIds) {
    const current = untracked(sidebarOrder);
    const next = withProjectOrder(current, nextIds);
    if (next === current) return;
    sidebarOrder.set(next);
    save();
  },
  reorderGroups(nextIds) {
    const current = untracked(sidebarOrder);
    const next = withGroupOrder(current, nextIds);
    if (next === current) return;
    sidebarOrder.set(next);
    save();
  },
  reorderThreads(containerKey, nextIds) {
    const current = untracked(sidebarOrder);
    const next = withThreadOrder(current, containerKey, nextIds);
    if (next === current) return;
    sidebarOrder.set(next);
    save();
  },
};

let uiStateReconcilerStarted = false;
/** Prune persisted choices only once the snapshot is complete and preferences have loaded. */
function startUiStateReconciler() {
  if (uiStateReconcilerStarted) return;
  uiStateReconcilerStarted = true;
  let lastGen = -1;
  effect(() => {
    const sync = orchestrationSync();
    if (!sync.loaded || !sync.caughtUp || sync.generation === lastGen) return;
    lastGen = sync.generation;
    untracked(() => {
      const state = orchestration();
      setSessionLayouts(reconcileSessionLayouts(sessionLayouts(), (id) => state.threads.has(id)));
      const currentOrder = sidebarOrder();
      const nextOrder = reconcileSidebarOrder(currentOrder, state);
      if (nextOrder !== currentOrder) {
        sidebarOrder.set(nextOrder);
        save();
      }
    });
  });

  // Reconcile hidden empty projects only against settled post-batch state and active sidebarMode
  // (never during replay or intermediate events within a multi-event command batch).
  let lastHiddenGen = -1;
  let lastHiddenProjects: OrchestrationState["projects"] | null = null;
  let lastHiddenGroups: OrchestrationState["groups"] | null = null;
  let lastHiddenThreads: OrchestrationState["threads"] | null = null;
  let lastHiddenMode: SidebarMode | null = null;
  effect(() => {
    const sync = orchestrationSync();
    if (!sync.loaded || !sync.caughtUp) return;
    const state = orchestration();
    const mode = sidebarMode();
    if (
      sync.generation === lastHiddenGen &&
      state.projects === lastHiddenProjects &&
      state.groups === lastHiddenGroups &&
      state.threads === lastHiddenThreads &&
      mode === lastHiddenMode
    ) {
      return;
    }
    lastHiddenGen = sync.generation;
    lastHiddenProjects = state.projects;
    lastHiddenGroups = state.groups;
    lastHiddenThreads = state.threads;
    lastHiddenMode = mode;
    untracked(() => {
      const currentHidden = hiddenProjects();
      const nextHidden = reconcileHiddenProjects(currentHidden, state, mode);
      if (nextHidden !== currentHidden) {
        hiddenProjects.set(nextHidden);
        save();
      }
    });
  });
}

onOrchestrationEvent((event) => {
  if (!untracked(orchestrationSync).loaded) return;
  if (event.type === "thread.archived" && shouldLeaveOnArchived(untracked(mainView), event.payload.threadId)) {
    openHome();
  }
  if (event.type === "thread.deleted") {
    const layouts = untracked(sessionLayouts);
    if (layouts.has(event.payload.threadId)) {
      const next = new Map(layouts);
      next.delete(event.payload.threadId);
      setSessionLayouts(next);
    }
  }
  const state = untracked(orchestration);
  const currentOrder = untracked(sidebarOrder);
  const nextOrder = applySidebarOrderEvent(currentOrder, event, state);
  if (nextOrder !== currentOrder) {
    sidebarOrder.set(nextOrder);
    save();
  }
});

deviceCache.onClear(() => {
  mainView.set({ kind: "home" });
  homeGreeting.set(pickHomeGreeting());
  drawers.set({ sidebar: false });
});
