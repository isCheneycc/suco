// The theme the user picks (settings › appearance): an accent color of five, and theme variables
// of their own written as JSON in place of custom CSS. NSH's `setTheme` takes a whole theme and replaces the one the
// app was built with (nsh.json `"theme"`), so the app's theme is made here in full: the built one, the accent's colors
// over it, the user's variables over both. Pure (no NSH imports) so node:test covers it; `ui.ts` keeps and applies it.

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

/** The theme the app is built with: nsh.json's `"theme"`, which `theme.test.ts` checks this against. */
export const BUILT_THEME = {
  cssVars: {
    theme: { radius: "0.5rem" },
    light: {
      background: "#fdfdfc",
      foreground: "#1c1c1c",
      card: "#ffffff",
      "card-foreground": "#1c1c1c",
      popover: "#ffffff",
      "popover-foreground": "#1c1c1c",
      primary: "#e27341",
      "primary-foreground": "#ffffff",
      secondary: "#f3f3f2",
      "secondary-foreground": "#1c1c1c",
      muted: "#f3f3f2",
      "muted-foreground": "#6a6a6a",
      accent: "#efefee",
      "accent-foreground": "#1c1c1c",
      destructive: "#b8432f",
      border: "#ebebea",
      input: "#ebebea",
      ring: "#e27341",
      "chart-1": "#e27341",
      "chart-2": "#0271e3",
      "chart-3": "#396569",
      "chart-4": "#63429b",
      "chart-5": "#789818",
      sidebar: "#f7f7f6",
      "sidebar-foreground": "#1c1c1c",
      "sidebar-primary": "#e27341",
      "sidebar-primary-foreground": "#ffffff",
      "sidebar-accent": "#efefee",
      "sidebar-accent-foreground": "#1c1c1c",
      "sidebar-border": "#ebebea",
      "sidebar-ring": "#e27341",
      faint: "#9d9d9d",
      success: "#2f7d4f",
      warning: "#b2701a",
      link: "#0b63ce",
      file: "#216663",
    },
    dark: {
      background: "#1e1e1e",
      foreground: "#dcdcdc",
      card: "#262626",
      "card-foreground": "#dcdcdc",
      popover: "#262626",
      "popover-foreground": "#dcdcdc",
      primary: "#eb8252",
      "primary-foreground": "#1c1c1c",
      secondary: "#2a2a2a",
      "secondary-foreground": "#dcdcdc",
      muted: "#2a2a2a",
      "muted-foreground": "#a3a3a3",
      accent: "#2e2e2e",
      "accent-foreground": "#dcdcdc",
      destructive: "#ec7f6a",
      border: "#353535",
      input: "#353535",
      ring: "#eb8252",
      "chart-1": "#eb8252",
      "chart-2": "#2997ff",
      "chart-3": "#5fa3a8",
      "chart-4": "#a783e6",
      "chart-5": "#cae571",
      sidebar: "#181818",
      "sidebar-foreground": "#dcdcdc",
      "sidebar-primary": "#eb8252",
      "sidebar-primary-foreground": "#1c1c1c",
      "sidebar-accent": "#2e2e2e",
      "sidebar-accent-foreground": "#dcdcdc",
      "sidebar-border": "#353535",
      "sidebar-ring": "#eb8252",
      faint: "#747474",
      success: "#6cc08e",
      warning: "#e3a54f",
      link: "#58a6ff",
      file: "#7cc4b7",
    },
  },
} satisfies ThemeVars;

export type AccentId = "orange" | "blue" | "teal" | "purple" | "lime";

/** An accent: its color in each appearance and the text on it (at least 4.5:1 against it, except the default orange in light mode). */
export interface Accent {
  id: AccentId;
  label: string;
  light: { color: string; on: string };
  dark: { color: string; on: string };
}

/** The five accents, the built one first; matched by the theme's chart colors. */
export const ACCENTS: readonly Accent[] = [
  {
    id: "orange",
    label: "橙色",
    light: { color: "#e27341", on: "#ffffff" },
    dark: { color: "#eb8252", on: "#1c1c1c" },
  },
  {
    id: "blue",
    label: "蓝色",
    light: { color: "#0271e3", on: "#ffffff" },
    dark: { color: "#2997ff", on: "#1c1c1c" },
  },
  {
    id: "teal",
    label: "青色",
    light: { color: "#396569", on: "#ffffff" },
    dark: { color: "#5fa3a8", on: "#1c1c1c" },
  },
  {
    id: "purple",
    label: "紫色",
    light: { color: "#63429b", on: "#ffffff" },
    dark: { color: "#a783e6", on: "#1c1c1c" },
  },
  {
    id: "lime",
    label: "绿色",
    light: { color: "#789818", on: "#1c1c1c" },
    dark: { color: "#cae571", on: "#1c1c1c" },
  },
];

export const DEFAULT_ACCENT: AccentId = "orange";

const LEGACY_ACCENTS: Record<string, AccentId> = {
  terracotta: "orange",
  plum: "purple",
  amber: "lime",
};

/** A saved accent (including legacy ids from earlier builds), or the default for one this version does not know. */
export const parseAccent = (value: unknown): AccentId => {
  if (typeof value !== "string") return DEFAULT_ACCENT;
  const id = Object.hasOwn(LEGACY_ACCENTS, value) ? LEGACY_ACCENTS[value]! : value;
  return ACCENTS.find((a) => a.id === id)?.id ?? DEFAULT_ACCENT;
};

/** One appearance's variables for an accent's color and the text on it. */
const schemeVars = (s: { color: string; on: string }) => ({
  primary: s.color,
  "primary-foreground": s.on,
  ring: s.color,
  "sidebar-primary": s.color,
  "sidebar-primary-foreground": s.on,
  "sidebar-ring": s.color,
});

/** The variables an accent sets in each appearance: the primary color, focus rings, the sidebar's. */
export function accentVars(id: AccentId): Record<Scheme, Record<string, string>> {
  const accent = ACCENTS.find((a) => a.id === id) ?? ACCENTS[0]!;
  return { light: schemeVars(accent.light), dark: schemeVars(accent.dark) };
}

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

function validateVar(scope: Scope, name: string, value: unknown): string | null {
  if (scope === "theme") {
    if (name === "radius") {
      if (typeof value === "number") {
        return Number.isFinite(value) && value >= 0 && value <= RADIUS_MAX
          ? null
          : `"theme.radius" 应为 0 到 ${RADIUS_MAX} 的数字或有效长度（如 "0.75rem"、"8px"）`;
      }
      if (typeof value === "string" && LENGTH_RE.test(value.trim())) return null;
      return '"theme.radius" 应为有效长度（如 "0.75rem"、"8px"）或非负数字';
    }
    if (FONT_FAMILY_VARS.has(name)) {
      if (typeof value === "string" && value.trim() !== "" && value.length <= 200 && !BAD_FONT_CHARS_RE.test(value)) {
        return null;
      }
      return `"theme.${name}" 应为有效的字体名称`;
    }
    if (FONT_SIZE_VARS.has(name)) {
      if ((typeof value === "string" || typeof value === "number") && parseFontSize(name, value) !== null) return null;
      const [min, max] = fontSizeBounds(name);
      return `"theme.${name}" 应为 ${min} 到 ${max} 的数字或 px/pt 字号`;
    }
  }
  if (typeof value !== "string" || value.trim() === "") {
    return `"${scope}.${name}" 应为非空颜色字符串（如 "#3f6fcf"）`;
  }
  if (isValidCssColor(value.trim())) return null;
  return `"${scope}.${name}" 不是有效的颜色值 "${value}"`;
}

/** Total characters a custom theme's JSON may have: room for every variable many times over. */
export const CUSTOM_THEME_MAX_LENGTH = 20_000;

export type CustomThemeResult = { ok: true; theme: CustomTheme } | { ok: false; error: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Reads a custom theme file (`theme.json`): `{ "theme": { "radius": "0.75rem", "font-sans": "Inter" }, "light": { ... },
 * "dark": { ... } }`, or the same inside `cssVars`. Validates structure, variable names, lengths, fonts, font sizes,
 * and CSS color syntax before NSH applies the theme.
 */
export function parseCustomTheme(text: string): CustomThemeResult {
  if (text.length > CUSTOM_THEME_MAX_LENGTH) {
    return { ok: false, error: `超过 ${CUSTOM_THEME_MAX_LENGTH} 个字符` };
  }
  if (text.trim() === "") return { ok: true, theme: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `不是有效的 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
  if (isRecord(raw) && Object.keys(raw).length === 1 && "cssVars" in raw) raw = raw.cssVars;
  if (!isRecord(raw)) return { ok: false, error: "应为对象，键为 theme、light 或 dark" };
  const theme: CustomTheme = {};
  for (const [scope, vars] of Object.entries(raw)) {
    if (!SCOPES.includes(scope as Scope))
      return { ok: false, error: `不认识的键 "${scope}"，只能是 theme、light 或 dark` };
    if (!isRecord(vars)) return { ok: false, error: `"${scope}" 应为对象` };
    const out: Record<string, string | number> = {};
    for (const [name, value] of Object.entries(vars)) {
      if (!KNOWN[scope as Scope].has(name)) return { ok: false, error: `"${scope}" 里没有变量 "${name}"` };
      const problem = validateVar(scope as Scope, name, value);
      if (problem !== null) return { ok: false, error: problem };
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
export function composeTheme(accent: AccentId, custom: CustomTheme): ThemeVars | null {
  const nshTheme: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(custom.theme ?? {})) {
    if (NSH_THEME_VARS.has(k)) nshTheme[k] = v;
  }
  const hasLight = Object.keys(custom.light ?? {}).length > 0;
  const hasDark = Object.keys(custom.dark ?? {}).length > 0;
  const hasTheme = Object.keys(nshTheme).length > 0;
  if (accent === DEFAULT_ACCENT && !hasTheme && !hasLight && !hasDark) return null;
  const vars = accentVars(accent);
  const built = BUILT_THEME.cssVars;
  return {
    cssVars: {
      theme: { ...built.theme, ...nshTheme },
      light: { ...built.light, ...vars.light, ...custom.light },
      dark: { ...built.dark, ...vars.dark, ...custom.dark },
    },
  };
}

/** An example for the editor's placeholder and starter `theme.json`. */
export const CUSTOM_THEME_EXAMPLE =
  '{\n  "theme": {\n    "radius": "0.75rem",\n    "font-size-reply": 16\n  },\n  "light": { "background": "#fbfaf7" },\n  "dark": { "background": "#191919" }\n}';
