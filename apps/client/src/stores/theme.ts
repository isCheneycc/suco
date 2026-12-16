// The theme the user picks (settings › appearance): an accent color, and theme variables
// of their own written as JSON in place of custom CSS. NSH's `setTheme` takes a whole theme and replaces the one the
// app was built with (nsh.json `"theme"`), so the app's theme is made here in full: the built one, the accent's colors
// over it, the user's variables over both. Pure (no NSH imports) so node:test covers it; `ui.ts` keeps and applies it.
import { tr } from "./i18n.ts";

/** A theme as NSH takes it (nsh.json `"theme"`, `setTheme`). */
export interface ThemeVars {
  cssVars: {
    theme?: Record<string, string | number>;
    light?: Record<string, string | number>;
    dark?: Record<string, string | number>;
  };
}

type Scheme = "light" | "dark";
type Scope = "theme" | Scheme;
const SCOPES: readonly Scope[] = ["theme", "light", "dark"];

export type AccentId = "orange" | "blue" | "teal" | "purple" | "lime" | "red";

/** An accent: its color in each appearance and the text on it (at least 4.5:1 against it). */
export interface Accent {
  id: AccentId;
  label: string;
  light: { color: string; on: string; action?: string };
  dark: { color: string; on: string };
}

/** Accents in settings order. Chart indices stay stable when swatches move. */
export const ACCENTS: readonly Accent[] = [
  {
    id: "orange",
    get label() {
      return tr("appearance.accent.orange");
    },
    light: { color: "#e76b35", on: "#1c1c1c", action: "#c64e17" },
    dark: { color: "#ff9361", on: "#1c1c1c" },
  },
  {
    id: "teal",
    get label() {
      return tr("appearance.accent.teal");
    },
    light: { color: "#297a78", on: "#ffffff" },
    dark: { color: "#59b5ac", on: "#1c1c1c" },
  },
  {
    id: "blue",
    get label() {
      return tr("appearance.accent.blue");
    },
    light: { color: "#0271e3", on: "#ffffff" },
    dark: { color: "#2997ff", on: "#1c1c1c" },
  },
  {
    id: "purple",
    get label() {
      return tr("appearance.accent.purple");
    },
    light: { color: "#7864b5", on: "#ffffff" },
    dark: { color: "#ab97e8", on: "#1c1c1c" },
  },
  {
    id: "lime",
    get label() {
      return tr("appearance.accent.lime");
    },
    light: { color: "#637e69", on: "#000000", action: "#607b66" },
    dark: { color: "#a4c1a7", on: "#1c1c1c" },
  },
  {
    id: "red",
    get label() {
      return tr("appearance.accent.red");
    },
    light: { color: "#b96355", on: "#000000", action: "#b35b4e" },
    dark: { color: "#e19484", on: "#1c1c1c" },
  },
];

export const DEFAULT_ACCENT: AccentId = "orange";

const LEGACY_ACCENTS: Record<string, AccentId> = {
  terracotta: "orange",
  plum: "purple",
  amber: "lime",
};

/** A saved accent (including legacy ids from earlier builds), ignoring unknown values. */
export const parseAccentOverride = (value: unknown): AccentId | undefined => {
  if (typeof value !== "string") return undefined;
  const id = Object.hasOwn(LEGACY_ACCENTS, value) ? LEGACY_ACCENTS[value]! : value;
  return ACCENTS.find((a) => a.id === id)?.id;
};

export const parseAccent = (value: unknown): AccentId => parseAccentOverride(value) ?? DEFAULT_ACCENT;

// Only filled actions need the deeper light-mode shades. Keep swatches, rings and indicators intact.
function schemeVars(s: Accent["light"], scheme: Scheme) {
  const action = s.action ?? s.color;
  // Built-in colors are six-digit hex. Shade toward black in light mode and white in dark mode.
  const hover = action.replace(/[a-f0-9]{2}/gi, (channel) =>
    Math.round(parseInt(channel, 16) * 0.9 + (scheme === "dark" ? 25.5 : 0))
      .toString(16)
      .padStart(2, "0"),
  );
  return {
    action,
    "action-hover": hover,
    "action-foreground": scheme === "light" ? "#ffffff" : s.on,
    primary: s.color,
    "primary-foreground": s.on,
    ring: s.color,
    "sidebar-primary": s.color,
    "sidebar-primary-foreground": s.on,
    "sidebar-ring": s.color,
  };
}

/** The variables an accent sets in each appearance: the primary color, focus rings, the sidebar's. */
export function accentVars(id: AccentId = DEFAULT_ACCENT) {
  const accent = ACCENTS.find((a) => a.id === id) ?? ACCENTS.find((a) => a.id === DEFAULT_ACCENT)!;
  return { light: schemeVars(accent.light, "light"), dark: schemeVars(accent.dark, "dark") };
}

/** The theme the app is built with: nsh.json's `"theme"`, which `theme.test.ts` checks this against. */
const builtAccent = accentVars();
export const BUILT_THEME = {
  cssVars: {
    theme: { radius: "0.5rem" },
    light: {
      ...builtAccent.light,
      background: "#fdfdfc",
      foreground: "#1c1c1c",
      card: "#ffffff",
      "card-foreground": "#1c1c1c",
      popover: "#ffffff",
      "popover-foreground": "#1c1c1c",
      secondary: "#f3f3f2",
      "secondary-foreground": "#1c1c1c",
      muted: "#f3f3f2",
      "muted-foreground": "#6a6a6a",
      accent: "#efefee",
      "accent-foreground": "#1c1c1c",
      destructive: "#b8432f",
      "destructive-foreground": "#ffffff",
      "skill-chip": "#e7e7e6",
      "skill-chip-selected": "#dadad8",
      border: "#ebebea",
      input: "#ebebea",
      "chart-1": "#e76b35",
      "chart-2": "#0271e3",
      "chart-3": "#297a78",
      "chart-4": "#7864b5",
      "chart-5": "#637e69",
      "chart-6": "#b96355",
      sidebar: "#f7f7f6",
      "sidebar-foreground": "#1c1c1c",
      "sidebar-accent": "#efefee",
      "sidebar-accent-foreground": "#1c1c1c",
      "sidebar-border": "#ebebea",
      faint: "#9d9d9d",
      success: "#2f7d4f",
      warning: "#b2701a",
      link: "#0b63ce",
      file: "#216663",
    },
    dark: {
      ...builtAccent.dark,
      background: "#1e1e1e",
      foreground: "#dcdcdc",
      card: "#262626",
      "card-foreground": "#dcdcdc",
      popover: "#262626",
      "popover-foreground": "#dcdcdc",
      secondary: "#2a2a2a",
      "secondary-foreground": "#dcdcdc",
      muted: "#2a2a2a",
      "muted-foreground": "#a3a3a3",
      accent: "#2e2e2e",
      "accent-foreground": "#dcdcdc",
      destructive: "#ec7f6a",
      "destructive-foreground": "#1c1c1c",
      "skill-chip": "#3b3b3b",
      "skill-chip-selected": "#4a4a4a",
      border: "#353535",
      input: "#353535",
      "chart-1": "#ff9361",
      "chart-2": "#2997ff",
      "chart-3": "#59b5ac",
      "chart-4": "#ab97e8",
      "chart-5": "#a4c1a7",
      "chart-6": "#e19484",
      sidebar: "#181818",
      "sidebar-foreground": "#dcdcdc",
      "sidebar-accent": "#2e2e2e",
      "sidebar-accent-foreground": "#dcdcdc",
      "sidebar-border": "#353535",
      faint: "#747474",
      success: "#6cc08e",
      warning: "#e3a54f",
      link: "#58a6ff",
      file: "#7cc4b7",
    },
  },
} satisfies ThemeVars;

/** The user's theme variables: per scope, as nsh.json's `cssVars` writes them. */
export type CustomTheme = Partial<Record<Scope, Record<string, string | number>>>;

/**
 * The variables a custom theme may set, where the built theme has them: a name it does not have is a typo, not a new
 * token, and a color under `theme` would lose to the built colors of each appearance.
 */
/** Theme font & font-size variables supported in `theme.json`, applied alongside NSH `cssVars`. */
const FONT_FAMILY_VARS = new Set(["font-ui", "font-sans", "font-mono"]);
const FONT_SIZE_VARS = new Set(["font-size-ui", "font-size-reply", "font-size-composer", "font-size-code"]);
const NSH_THEME_VARS = new Set(Object.keys(BUILT_THEME.cssVars.theme));

const KNOWN: Record<Scope, ReadonlySet<string>> = {
  theme: new Set([...NSH_THEME_VARS, ...FONT_FAMILY_VARS, ...FONT_SIZE_VARS]),
  light: new Set(Object.keys(BUILT_THEME.cssVars.light)),
  dark: new Set(Object.keys(BUILT_THEME.cssVars.dark)),
};

const LENGTH_RE = /^(?:0|(?:(?:\d+(?:\.\d+)?)|\.\d+)(?:px|rem|em|pt))$/;
const FONT_SIZE_RE = /^((?:\d+(?:\.\d+)?)|\.\d+)(?:px|pt)$/;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const FUNC_COLOR_RE = /^(rgba?|hsla?|oklch|oklab)\(([^()]+)\)$/i;
const NUM_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const PCT_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%$/;
const ANGLE_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|rad|grad|turn)?$/i;
const BAD_FONT_CHARS_RE = /[\r\n\0[\]{};]/;
const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 28;
const RADIUS_MAX = 1000;

const isNum = (s: string) => NUM_RE.test(s);
const isPct = (s: string) => PCT_RE.test(s);
const isNumOrPct = (s: string) => isNum(s) || isPct(s);
const isAngle = (s: string) => ANGLE_RE.test(s);

/** Validates CSS color values accepted in `theme.json` (`transparent`, `#hex`, `rgb/rgba`, `hsl/hsla`, `oklch`, `oklab`). */
function isValidCssColor(trimmed: string): boolean {
  if (trimmed === "transparent" || HEX_COLOR_RE.test(trimmed)) return true;
  const match = FUNC_COLOR_RE.exec(trimmed);
  if (!match) return false;
  const fn = match[1]!.toLowerCase();
  const body = match[2]!.trim();
  if (body === "") return false;
  const hasComma = body.includes(",");
  const hasSlash = body.includes("/");
  if (hasComma && hasSlash) return false;
  if (hasComma) {
    if (fn === "oklch" || fn === "oklab") return false;
    const parts = body.split(",").map((p) => p.trim());
    if (parts.length !== 3 && parts.length !== 4) return false;
    if (parts.length === 4 && !isNumOrPct(parts[3]!)) return false;
    if (fn === "rgb" || fn === "rgba") {
      return (
        (isNum(parts[0]!) && isNum(parts[1]!) && isNum(parts[2]!)) ||
        (isPct(parts[0]!) && isPct(parts[1]!) && isPct(parts[2]!))
      );
    }
    return isAngle(parts[0]!) && isPct(parts[1]!) && isPct(parts[2]!);
  }
  const slashParts = body.split("/");
  if (slashParts.length > 2) return false;
  const channels = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
  if (channels.length !== 3) return false;
  if (slashParts.length === 2) {
    const alpha = slashParts[1]!.trim();
    if (!isNumOrPct(alpha)) return false;
  }
  if (fn === "rgb" || fn === "rgba") {
    // CSS Color 4 §5.1 space-separated syntax allows each channel to be a number or percentage independently.
    return isNumOrPct(channels[0]!) && isNumOrPct(channels[1]!) && isNumOrPct(channels[2]!);
  }
  if (fn === "hsl" || fn === "hsla") {
    return isAngle(channels[0]!) && isNumOrPct(channels[1]!) && isNumOrPct(channels[2]!);
  }
  if (fn === "oklch") {
    return isNumOrPct(channels[0]!) && isNumOrPct(channels[1]!) && isAngle(channels[2]!);
  }
  return isNumOrPct(channels[0]!) && isNumOrPct(channels[1]!) && isNumOrPct(channels[2]!);
}

// UI labels share space with controls in narrow panels. Keep theme overrides within the same bounds as Settings.
const fontSizeBounds = (name: string) =>
  name === "font-size-ui" ? ([12, 16] as const) : ([FONT_SIZE_MIN, FONT_SIZE_MAX] as const);

function parseFontSize(name: string, value: string | number): number | null {
  const [min, max] = fontSizeBounds(name);
  const size = typeof value === "number" ? value : Number(FONT_SIZE_RE.exec(value.trim())?.[1]);
  return Number.isFinite(size) && size >= min && size <= max ? Math.round(size) : null;
}

export type ThemeError =
  | { kind: "tooLong"; max: number }
  | { kind: "invalidJson"; error: string }
  | { kind: "expectedObject" }
  | { kind: "unknownScope"; scope: string }
  | { kind: "scopeNotObject"; scope: string }
  | { kind: "unknownVar"; scope: string; name: string }
  | { kind: "radiusRange"; max: number }
  | { kind: "radiusInvalid" }
  | { kind: "fontInvalid"; name: string }
  | { kind: "fontSizeRange"; name: string; min: number; max: number }
  | { kind: "colorEmpty"; scope: string; name: string }
  | { kind: "colorInvalid"; scope: string; name: string; value: string }
  | { kind: "noDataDir" }
  | { kind: "readFile"; error: string }
  | { kind: "raw"; message: string };

/** Translates a structured theme error into the active UI language at display time. */
export function formatThemeError(detail: ThemeError): string {
  switch (detail.kind) {
    case "tooLong":
      return tr("appearance.themeError.tooLong", { max: detail.max });
    case "invalidJson":
      return tr("appearance.themeError.invalidJson", { error: detail.error });
    case "expectedObject":
      return tr("appearance.themeError.expectedObject");
    case "unknownScope":
      return tr("appearance.themeError.unknownScope", { scope: detail.scope });
    case "scopeNotObject":
      return tr("appearance.themeError.scopeNotObject", { scope: detail.scope });
    case "unknownVar":
      return tr("appearance.themeError.unknownVar", { scope: detail.scope, name: detail.name });
    case "radiusRange":
      return tr("appearance.themeError.radiusRange", { max: detail.max });
    case "radiusInvalid":
      return tr("appearance.themeError.radiusInvalid");
    case "fontInvalid":
      return tr("appearance.themeError.fontInvalid", { name: detail.name });
    case "fontSizeRange":
      return tr("appearance.themeError.fontSizeRange", { name: detail.name, min: detail.min, max: detail.max });
    case "colorEmpty":
      return tr("appearance.themeError.colorEmpty", { scope: detail.scope, name: detail.name });
    case "colorInvalid":
      return tr("appearance.themeError.colorInvalid", { scope: detail.scope, name: detail.name, value: detail.value });
    case "noDataDir":
      return tr("errors.noDataDir");
    case "readFile":
      return tr("errors.readThemeFileFailed", { error: detail.error });
    case "raw":
      return detail.message;
  }
}

function validateVar(scope: Scope, name: string, value: unknown): ThemeError | null {
  if (scope === "theme") {
    if (name === "radius") {
      if (typeof value === "number") {
        return Number.isFinite(value) && value >= 0 && value <= RADIUS_MAX
          ? null
          : { kind: "radiusRange", max: RADIUS_MAX };
      }
      if (typeof value === "string" && LENGTH_RE.test(value.trim())) return null;
      return { kind: "radiusInvalid" };
    }
    if (FONT_FAMILY_VARS.has(name)) {
      if (typeof value === "string" && value.trim() !== "" && value.length <= 200 && !BAD_FONT_CHARS_RE.test(value)) {
        return null;
      }
      return { kind: "fontInvalid", name };
    }
    if (FONT_SIZE_VARS.has(name)) {
      if ((typeof value === "string" || typeof value === "number") && parseFontSize(name, value) !== null) return null;
      const [min, max] = fontSizeBounds(name);
      return { kind: "fontSizeRange", name, min, max };
    }
  }
  if (typeof value !== "string" || value.trim() === "") {
    return { kind: "colorEmpty", scope, name };
  }
  if (isValidCssColor(value.trim())) return null;
  return { kind: "colorInvalid", scope, name, value };
}

/** Total characters a custom theme's JSON may have: room for every variable many times over. */
export const CUSTOM_THEME_MAX_LENGTH = 20_000;

export type CustomThemeResult = { ok: true; theme: CustomTheme } | { ok: false; error: string; detail: ThemeError };

const failTheme = (detail: ThemeError): CustomThemeResult => ({
  ok: false,
  error: formatThemeError(detail),
  detail,
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Reads a custom theme file (`theme.json`): `{ "theme": { "radius": "0.75rem", "font-sans": "Inter" }, "light": { ... },
 * "dark": { ... } }`, or the same inside `cssVars`. Validates structure, variable names, lengths, fonts, font sizes,
 * and CSS color syntax before NSH applies the theme.
 */
export function parseCustomTheme(text: string): CustomThemeResult {
  if (text.length > CUSTOM_THEME_MAX_LENGTH) {
    return failTheme({ kind: "tooLong", max: CUSTOM_THEME_MAX_LENGTH });
  }
  if (text.trim() === "") return { ok: true, theme: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return failTheme({
      kind: "invalidJson",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (isRecord(raw) && Object.keys(raw).length === 1 && "cssVars" in raw) raw = raw.cssVars;
  if (!isRecord(raw)) return failTheme({ kind: "expectedObject" });
  const theme: CustomTheme = {};
  for (const [scope, vars] of Object.entries(raw)) {
    if (!SCOPES.includes(scope as Scope)) return failTheme({ kind: "unknownScope", scope });
    if (!isRecord(vars)) return failTheme({ kind: "scopeNotObject", scope });
    const out: Record<string, string | number> = {};
    for (const [name, value] of Object.entries(vars)) {
      if (!KNOWN[scope as Scope].has(name)) return failTheme({ kind: "unknownVar", scope, name });
      const problem = validateVar(scope as Scope, name, value);
      if (problem !== null) return failTheme(problem);
      out[name] = typeof value === "string" ? value.trim() : (value as number);
    }
    theme[scope as Scope] = out;
  }
  return { ok: true, theme };
}

/** Font & font-size overrides extracted from a parsed `theme.json`. */
export interface ThemeTypographyOverrides {
  uiFont: string | null;
  uiSize: number | null;
  sansFont: string | null;
  monoFont: string | null;
  replySize: number | null;
  composerSize: number | null;
  codeSize: number | null;
}

export function extractThemeTypography(custom: CustomTheme): ThemeTypographyOverrides {
  const t = custom.theme ?? {};
  const str = (k: string) => (typeof t[k] === "string" && t[k].trim() !== "" ? t[k].trim() : null);
  const sz = (k: string) => (t[k] !== undefined ? parseFontSize(k, t[k]!) : null);
  return {
    uiFont: str("font-ui"),
    uiSize: sz("font-size-ui"),
    sansFont: str("font-sans"),
    monoFont: str("font-mono"),
    replySize: sz("font-size-reply"),
    composerSize: sz("font-size-composer"),
    codeSize: sz("font-size-code"),
  };
}

/**
 * The app's whole NSH theme: the built one, the accent's colors over it, the user's NSH variables over both (each scope
 * merged on its own, so the variables nobody set keep the built values). Font / font-size tokens live in
 * `extractThemeTypography`. `null`: the built theme as it is.
 */
export function composeTheme(
  accent: AccentId | undefined,
  custom: CustomTheme,
  defaultAccent: AccentId = DEFAULT_ACCENT,
): ThemeVars | null {
  const selected = accent ?? defaultAccent;
  const nshTheme: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(custom.theme ?? {})) {
    if (NSH_THEME_VARS.has(k)) nshTheme[k] = v;
  }
  const hasLight = Object.keys(custom.light ?? {}).length > 0;
  const hasDark = Object.keys(custom.dark ?? {}).length > 0;
  const hasTheme = Object.keys(nshTheme).length > 0;
  // null restores the palette compiled into NSH, which can differ from an injected default.
  if (selected === defaultAccent && selected === DEFAULT_ACCENT && !hasTheme && !hasLight && !hasDark) return null;
  const vars = accentVars(selected);
  const built = BUILT_THEME.cssVars;
  const colors = (scheme: Scheme) => {
    const overrides = custom[scheme];
    const palette = vars[scheme];
    // A theme overriding only one primary variable relies on the palette's other half.
    const legacy =
      overrides?.action === undefined &&
      (overrides?.primary !== undefined || overrides?.["primary-foreground"] !== undefined);
    const fill = overrides?.action ?? (legacy ? (overrides?.primary ?? palette.primary) : palette.action);
    return {
      ...built[scheme],
      ...palette,
      action: fill,
      "action-hover":
        legacy || overrides?.action !== undefined
          ? `color-mix(in srgb, ${fill} 90%, transparent)`
          : palette["action-hover"],
      "action-foreground":
        overrides?.["primary-foreground"] ?? (legacy ? palette["primary-foreground"] : palette["action-foreground"]),
      ...overrides,
    };
  };
  return {
    cssVars: {
      theme: { ...built.theme, ...nshTheme },
      light: colors("light"),
      dark: colors("dark"),
    },
  };
}

/** Opening the file for the first time must not introduce any overrides. */
export function themeFileSeed(current: string): string {
  return current.trim() ? current : "{}\n";
}

/** Example for the editor placeholder only. */
export const CUSTOM_THEME_EXAMPLE =
  '{\n  "theme": {\n    "radius": "0.75rem",\n    "font-size-reply": 16\n  },\n  "light": { "background": "#fbfaf7" },\n  "dark": { "background": "#191919" }\n}';
