// Client NSH adapter translating Stage 2.1 L2 `UiStyleOverride` / `UiColorSpec` into safe `ViewStyle` / `TextStyle`.
// Pure color/dimension/gradient validation lives in `stores/uiBlockRuntime.ts`; this module binds NSH `token()`.
import { type TextStyle, token, type Tokens, type ViewStyle } from "nsh";
import {
  UI_COLOR_TOKEN_KEYS,
  type UiColorSpec,
  type UiDocumentRenderSnapshot,
  type UiStyleOverride,
} from "@suco/shared";
import {
  type ResolvedUiStyleProps,
  resolveUiColorForClient,
  resolveUiStyleProps,
} from "../../../stores/uiBlockRuntime.ts";

type ColorTokenKey = {
  [K in keyof Tokens]: Tokens[K] extends string ? K : never;
}[keyof Tokens];

/** Resolves a whitelisted Suco design theme color token reactively via NSH `token()`. */
export function resolveUiThemeToken(key: string): string | undefined {
  if (!UI_COLOR_TOKEN_KEYS.has(key)) return undefined;
  const val = token(key as ColorTokenKey);
  return typeof val === "string" ? val : undefined;
}

/** Resolves a static/template/expression `UiColorSpec` into a concrete NSH CSS color (or `linear-gradient(...)`). */
export function resolveUiColor(
  spec: UiColorSpec | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "templates" | "exprValues">,
  allowGradient = false,
): string | undefined {
  return resolveUiColorForClient(spec, snapshot, resolveUiThemeToken, allowGradient);
}

/** Resolves a `UiStyleOverride` into strictly validated NSH-compatible view & text styles. */
export function resolveUiStyle(
  style: UiStyleOverride | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "templates" | "exprValues">,
): ResolvedUiStyleProps {
  return resolveUiStyleProps(style, snapshot, resolveUiThemeToken);
}

/** Extracts an NSH `ViewStyle` object when any view-level L2 override is active, else `undefined`. */
export function toNshViewStyle(resolved: ResolvedUiStyleProps): ViewStyle | undefined {
  return resolved.hasViewStyle ? (resolved.view as ViewStyle) : undefined;
}

/** Extracts an NSH `TextStyle` object when a text-color L2 override is active, else `undefined`. */
export function toNshTextStyle(resolved: ResolvedUiStyleProps): TextStyle | undefined {
  return resolved.hasTextStyle ? (resolved.text as TextStyle) : undefined;
}

/** Merges an optional base `ViewStyle` with an optional L2 override `ViewStyle` (override wins). */
export function mergeNshViewStyle(base: ViewStyle | undefined, override: ViewStyle | undefined): ViewStyle | undefined {
  if (!base) return override;
  if (!override) return base;
  return { ...base, ...override };
}
