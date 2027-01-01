// suco.ui stores explicit choices and device state (with `schemaVersion: 1`). Resolved values are for rendering only.
import { Effort, parseEffortOverrideKey } from "@suco/protocol/client";
import { CLIENT_STORAGE, parseStorageEnvelope, serializeVersionedPayload } from "./clientStorage.ts";
import type { Density, DensitySettings, DensitySurface } from "./density.ts";
import { type FavoriteModel, parseFavorites } from "./favoriteModels.ts";
import { type HiddenModel, parseHiddenModels } from "./hiddenModels.ts";
import { tr } from "./i18n.ts";
import { type AppLocale, DEFAULT_LANGUAGE, type LanguagePreference, parseLanguageOverride } from "./locale.ts";
import { type ModelPickerTab, parseModelPickerTab } from "./modelPickerTab.ts";
import { parseProviderEfforts, type ProviderEfforts } from "./providerEfforts.ts";
import type { SidebarMode } from "./sidebarModel.ts";
import { parseSidebarOrder, serializeSidebarOrder, type SidebarOrder } from "./sidebarOrder.ts";
import { type AccentId, DEFAULT_ACCENT, parseAccentOverride } from "./theme.ts";
import {
  DEFAULT_TYPOGRAPHY,
  parseTypographyOverrides,
  resolveTypography,
  type TextRole,
  type TextStyle,
  type Typography,
  type TypographyOverrides,
} from "./typography.ts";
import { WORKBENCH } from "./workbenchLayout.ts";

export const UI_STORAGE_KEY = CLIENT_STORAGE.ui.key;
export type Appearance = "system" | "light" | "dark";
export type ConversationWidth = "default" | "medium" | "wide" | "full";
export type MessageBubbleStyle = "imessage" | "ink";
export const CONVERSATION_WIDTH_MAX_PX: Record<ConversationWidth, number> = {
  default: 760,
  medium: 880,
  wide: 1080,
  full: Infinity,
};
export const CONVERSATION_WIDTH_CLASSES: Record<ConversationWidth, string> = {
  default: `max-w-[${CONVERSATION_WIDTH_MAX_PX.default}px]`,
  medium: `max-w-[${CONVERSATION_WIDTH_MAX_PX.medium}px]`,
  wide: `max-w-[${CONVERSATION_WIDTH_MAX_PX.wide}px]`,
  full: "max-w-full",
};

export interface Layout {
  sidebarOpen: boolean;
  rightOpen: boolean;
  sidebarWidth: number;
  rightWidth: number;
}

/** Only these layout choices can override the device layout for a main session. */
export type SessionLayout = Pick<Layout, "rightWidth">;
export type SessionLayouts = ReadonlyMap<string, SessionLayout>;

export const SIDEBAR = { size: 260, min: 240, max: 400 } as const;
export const DEFAULT_LAYOUT: Layout = {
  sidebarOpen: true,
  rightOpen: true,
  sidebarWidth: SIDEBAR.size,
  rightWidth: WORKBENCH.size,
};

export interface UiPreferences {
  language: LanguagePreference;
  appearance: Appearance;
  accent: AccentId;
  conversationWidth: ConversationWidth;
  messageBubbleStyle: MessageBubbleStyle;
  density: DensitySettings;
  typography: Typography;
  fontAntialiased: boolean;
  composerSource: boolean;
  sidebarMode: SidebarMode;
}

export const DEFAULT_APPEARANCE: Appearance = "system";
export const DEFAULT_CONVERSATION_WIDTH: ConversationWidth = "default";
export const DEFAULT_MESSAGE_BUBBLE_STYLE: MessageBubbleStyle = "imessage";
export const DEFAULT_DENSITY: DensitySettings = { sidebar: "default" };
export const DEFAULT_FONT_ANTIALIASED = true;
export const DEFAULT_COMPOSER_SOURCE = false;
export const DEFAULT_SIDEBAR_MODE: SidebarMode = "grouped";
export const UI_DEFAULTS: UiPreferences = {
  language: DEFAULT_LANGUAGE,
  appearance: DEFAULT_APPEARANCE,
  accent: DEFAULT_ACCENT,
  conversationWidth: DEFAULT_CONVERSATION_WIDTH,
  messageBubbleStyle: DEFAULT_MESSAGE_BUBBLE_STYLE,
  density: DEFAULT_DENSITY,
  typography: DEFAULT_TYPOGRAPHY,
  fontAntialiased: DEFAULT_FONT_ANTIALIASED,
  composerSource: DEFAULT_COMPOSER_SOURCE,
  sidebarMode: DEFAULT_SIDEBAR_MODE,
};

export interface UiOverrides extends Partial<Omit<UiPreferences, "language" | "density" | "typography">> {
  language?: AppLocale;
  density?: Partial<Record<DensitySurface, Density>>;
  typography?: TypographyOverrides;
}

export interface UiRuntime {
  layout: Partial<Layout>;
  sessionLayouts: SessionLayouts;
  collapsedGroups: readonly string[];
  expandedThreads: readonly string[];
  hiddenProjects: readonly string[];
  sidebarOrder: SidebarOrder;
  favoriteModels: readonly FavoriteModel[];
  hiddenModels: readonly HiddenModel[];
  modelPickerTab: ModelPickerTab | null;
  providerEfforts: ProviderEfforts;
  mentionEfforts: Readonly<Record<string, Effort>>;
  /** Only for environments without a data directory. Otherwise theme.json is independent. */
  customTheme?: string;
}

export function resolveUiPreferences(overrides: UiOverrides, defaults = UI_DEFAULTS): UiPreferences {
  return {
    ...defaults,
    ...overrides,
    density: overrides.density ? { ...defaults.density, ...overrides.density } : defaults.density,
    typography: resolveTypography(overrides.typography, defaults.typography),
  };
}

type PreferenceChange =
  | { type: "language"; value: LanguagePreference }
  | { type: "appearance"; value: Appearance }
  | { type: "accent"; value: AccentId }
  | { type: "conversationWidth"; value: ConversationWidth }
  | { type: "messageBubbleStyle"; value: MessageBubbleStyle }
  | { type: "density"; surface: DensitySurface; value: Density }
  | { type: "text"; role: TextRole; field: keyof TextStyle; value: number | null }
  | { type: "fontAntialiased" | "composerSource"; value: boolean }
  | { type: "sidebarMode"; value: SidebarMode }
  | { type: "resetAppearancePreference" | "resetAccent" | "resetTypography" };

/** Only an explicit default action removes a choice. Never compare stored values to today's defaults. */
export function changePreference(current: UiOverrides, change: PreferenceChange): UiOverrides {
  const next = { ...current };
  switch (change.type) {
    case "language":
      if (change.value === "system") delete next.language;
      else next.language = change.value;
      break;
    case "resetAppearancePreference":
      delete next.appearance;
      break;
    case "resetAccent":
      delete next.accent;
      break;
    case "resetTypography":
      delete next.typography;
      delete next.fontAntialiased;
      break;
    case "conversationWidth":
      if (change.value === "default") delete next.conversationWidth;
      else next.conversationWidth = change.value;
      break;
    case "density": {
      const density = { ...current.density };
      if (change.value === "default") delete density[change.surface];
      else density[change.surface] = change.value;
      if (Object.keys(density).length) next.density = density;
      else delete next.density;
      break;
    }
    case "text": {
      const typography = { ...current.typography };
      const style = { ...typography[change.role] };
      if (change.value === null) delete style[change.field];
      else style[change.field] = change.value;
      if (Object.keys(style).length) typography[change.role] = style;
      else delete typography[change.role];
      if (Object.keys(typography).length) next.typography = typography;
      else delete next.typography;
      break;
    }
    default:
      return { ...current, [change.type]: change.value };
  }
  return next;
}

export type SidebarAction = SidebarMode | "revealProject" | "newGroup";

export function sidebarTransition(overrides: UiOverrides, action: SidebarAction) {
  if (action === "newGroup") return { overrides, temporaryMode: "grouped" as const };
  if (action === "revealProject") return { overrides, temporaryMode: "byProject" as const };
  const next =
    overrides.sidebarMode === action ? overrides : changePreference(overrides, { type: "sidebarMode", value: action });
  return { overrides: next, temporaryMode: null };
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function parseOverrides(saved: Record<string, unknown>): UiOverrides {
  const result: UiOverrides = {};
  const { appearance, conversationWidth, messageBubbleStyle, sidebarMode, fontAntialiased, composerSource } = saved;
  const language = parseLanguageOverride(saved.language);
  if (language) result.language = language;
  if (appearance === "light" || appearance === "dark" || appearance === "system") result.appearance = appearance;
  const accent = parseAccentOverride(saved.accent);
  if (accent) result.accent = accent;
  if (conversationWidth === "medium" || conversationWidth === "wide" || conversationWidth === "full") {
    result.conversationWidth = conversationWidth;
  }
  if (messageBubbleStyle === "imessage" || messageBubbleStyle === "ink") {
    result.messageBubbleStyle = messageBubbleStyle;
  }
  if (sidebarMode === "grouped" || sidebarMode === "byProject") result.sidebarMode = sidebarMode;
  if (typeof fontAntialiased === "boolean") result.fontAntialiased = fontAntialiased;
  if (typeof composerSource === "boolean") result.composerSource = composerSource;
  const typography = parseTypographyOverrides(saved.typography);
  if (Object.keys(typography).length) result.typography = typography;
  const density = record(saved.density);
  for (const surface of ["sidebar", "menu", "tree", "list"] as const) {
    if (density[surface] === "compact") (result.density ??= {})[surface] = "compact";
  }
  return result;
}

function rightPanelWidth(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(WORKBENCH.min, value) : undefined;
}

function parseLayout(value: unknown): Partial<Layout> {
  const saved = record(value);
  const layout: Partial<Layout> = {};
  if (typeof saved.sidebarOpen === "boolean") layout.sidebarOpen = saved.sidebarOpen;
  if (typeof saved.rightOpen === "boolean") layout.rightOpen = saved.rightOpen;
  if (typeof saved.sidebarWidth === "number" && Number.isFinite(saved.sidebarWidth)) {
    layout.sidebarWidth = Math.min(SIDEBAR.max, Math.max(SIDEBAR.min, saved.sidebarWidth));
  }
  // Older builds stored a separate workbench width. Prefer the overview drag when both exist.
  const rightWidth = rightPanelWidth(saved.rightWidth) ?? rightPanelWidth(saved.sideWidth);
  if (rightWidth !== undefined) layout.rightWidth = rightWidth;
  return layout;
}

function parseSessionLayouts(value: unknown): SessionLayouts {
  const layouts = new Map<string, SessionLayout>();
  for (const [id, entry] of Object.entries(record(value))) {
    const rightWidth = rightPanelWidth(record(entry).rightWidth);
    if (id && rightWidth !== undefined) layouts.set(id, { rightWidth });
  }
  return layouts;
}

export function resolveSessionLayout(device: Layout, layouts: SessionLayouts, owner: string | null): Layout {
  const local = owner === null ? undefined : layouts.get(owner);
  return local ? { ...device, ...local } : device;
}

export function changeSessionLayout(
  device: Layout,
  layouts: SessionLayouts,
  owner: string,
  choice: SessionLayout,
): SessionLayouts {
  const rightWidth = rightPanelWidth(choice.rightWidth);
  if (rightWidth === undefined || rightWidth === resolveSessionLayout(device, layouts, owner).rightWidth)
    return layouts;
  const next = new Map(layouts);
  if (rightWidth === device.rightWidth) next.delete(owner);
  else next.set(owner, { rightWidth });
  return next;
}

export function reconcileSessionLayouts(layouts: SessionLayouts, exists: (id: string) => boolean): SessionLayouts {
  let next: Map<string, SessionLayout> | undefined;
  for (const id of layouts.keys()) {
    if (!exists(id)) (next ??= new Map(layouts)).delete(id);
  }
  return next ?? layouts;
}

export function resolveLayout(changes: Partial<Layout>, defaults = DEFAULT_LAYOUT): Layout {
  return { ...defaults, ...changes };
}

/** Ignore resize notifications for unchanged dimensions, including in a mixed patch. */
export function changeLayout(
  current: Partial<Layout>,
  patch: Partial<Layout>,
  defaults = DEFAULT_LAYOUT,
): Partial<Layout> {
  const resolved = resolveLayout(current, defaults);
  const changed = parseLayout(patch);
  for (const key of Object.keys(changed) as (keyof Layout)[]) {
    if (changed[key] === resolved[key]) delete changed[key];
  }
  return Object.keys(changed).length ? { ...current, ...changed } : current;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

function uniqueNonEmptyStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item === "" || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function parseMentionEfforts(value: unknown) {
  const choices: Record<string, Effort> = {};
  for (const [key, raw] of Object.entries(record(value))) {
    const effort = Effort.safeParse(raw);
    if (parseEffortOverrideKey(key)?.model && effort.success) choices[key] = effort.data;
  }
  return choices;
}

export function parseUiState(value: unknown, defaults = UI_DEFAULTS) {
  const saved = record(value);
  const overrides = parseOverrides(saved);
  const runtime: UiRuntime = {
    layout: parseLayout(saved.layout),
    sessionLayouts: parseSessionLayouts(saved.sessionLayouts),
    collapsedGroups: strings(saved.collapsedGroups),
    expandedThreads: strings(saved.expandedThreads),
    hiddenProjects: uniqueNonEmptyStrings(saved.hiddenProjects),
    sidebarOrder: parseSidebarOrder(saved.sidebarOrder),
    favoriteModels: parseFavorites(saved.favoriteModels),
    hiddenModels: parseHiddenModels(saved.hiddenModels),
    modelPickerTab: parseModelPickerTab(saved.modelPickerTab),
    mentionEfforts: parseMentionEfforts(saved.mentionEfforts),
    providerEfforts: parseProviderEfforts(saved.providerEfforts),
  };
  if (typeof saved.customTheme === "string" && saved.customTheme) runtime.customTheme = saved.customTheme;
  return { overrides, preferences: resolveUiPreferences(overrides, defaults), runtime };
}

export type ParsedUiState = ReturnType<typeof parseUiState>;

export type UiStorageError =
  | { kind: "expectedObject" }
  | { kind: "invalidSchemaVersion" }
  | { kind: "unsupportedVersion"; found: number; supported: number }
  | { kind: "parseError"; message: string }
  | { kind: "readError"; message: string };

/** Formats a stored UI preferences read/parse failure in the active UI language, preserving raw parser/I/O diagnostics. */
export function formatUiStorageError(error: UiStorageError): string {
  switch (error.kind) {
    case "expectedObject":
      return tr("settings.storageExpectedObject");
    case "invalidSchemaVersion":
      return tr("settings.storageInvalidVersion");
    case "unsupportedVersion":
      return tr("settings.storageUnsupportedVersion", { found: error.found, supported: error.supported });
    case "parseError":
    case "readError":
      return error.message;
  }
}

export type UiStorageResult =
  | ({ status: "missing" } & ParsedUiState)
  | ({ status: "ok" } & ParsedUiState)
  | ({ status: "error"; error: string; detail: UiStorageError } & ParsedUiState);

/**
 * Distinguishes absent storage (`null`), valid schema-versioned JSON object, unsupported schema version,
 * and corrupt/unreadable payloads so callers surface read errors instead of overwriting preferences with defaults.
 */
export function parseUiStorage(raw: string | null, defaults = UI_DEFAULTS): UiStorageResult {
  const envelope = parseStorageEnvelope(raw, CLIENT_STORAGE.ui.version);
  if (envelope.status === "missing") return { status: "missing", ...parseUiState(undefined, defaults) };
  if (envelope.status === "ok") return { status: "ok", ...parseUiState(envelope.payload, defaults) };
  let detail: UiStorageError;
  if (envelope.status === "unsupported_version") {
    detail = { kind: "unsupportedVersion", found: envelope.found, supported: envelope.supported };
  } else if (envelope.reason === "json_parse") {
    detail = { kind: "parseError", message: envelope.message ?? "Invalid JSON" };
  } else if (envelope.reason === "invalid_version") {
    detail = { kind: "invalidSchemaVersion" };
  } else {
    detail = { kind: "expectedObject" };
  }
  return { status: "error", error: formatUiStorageError(detail), detail, ...parseUiState(undefined, defaults) };
}

export function serializeUiState(overrides: UiOverrides, runtime: UiRuntime): string {
  const {
    layout,
    collapsedGroups,
    expandedThreads,
    hiddenProjects,
    sidebarOrder,
    favoriteModels,
    hiddenModels,
    providerEfforts,
    customTheme,
  } = runtime;
  return serializeVersionedPayload(CLIENT_STORAGE.ui.version, {
    ...overrides,
    layout: Object.keys(layout).length ? layout : undefined,
    sessionLayouts: runtime.sessionLayouts.size ? Object.fromEntries(runtime.sessionLayouts) : undefined,
    collapsedGroups: collapsedGroups.length ? collapsedGroups : undefined,
    expandedThreads: expandedThreads.length ? expandedThreads : undefined,
    hiddenProjects: hiddenProjects.length ? hiddenProjects : undefined,
    sidebarOrder: serializeSidebarOrder(sidebarOrder),
    favoriteModels: favoriteModels.length ? favoriteModels : undefined,
    hiddenModels: hiddenModels.length ? hiddenModels : undefined,
    modelPickerTab: runtime.modelPickerTab ?? undefined,
    mentionEfforts: Object.keys(runtime.mentionEfforts).length ? runtime.mentionEfforts : undefined,
    providerEfforts: Object.keys(providerEfforts).length ? providerEfforts : undefined,
    customTheme: customTheme || undefined,
  });
}
