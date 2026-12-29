// Unified inline Skill chip shared by Composer (`TagChip`) and sent bubbles (`MessagePiece`).
// Design: A-edition citrus-slice icon (tinted by theme accent) + skill name (medium weight, theme accent
// `text-primary`) with transparent background, tight horizontal padding (`px-[2px]`), 4pt icon-label gap, no border
// or shadow; composer selection applies a subtle `bg-primary/15` highlight. Sizing and tight leading derive from the
// enclosing text host (`composer` / `message` / `reply`) so baseline alignment never expands host line height.
// Long names cap cleanly at 200pt with trailing ellipsis; hover always reveals the full name (plus non-duplicate
// description below when present).
import { Text, View } from "nsh";
import { inlineMetrics, inlineTextClass, readingFont } from "../platform/fonts.ts";
import { t } from "../platform/i18n.ts";
import type { InlineBlockKind, InlineHost } from "../stores/typography.ts";
import { Icon } from "./Icon.tsx";
import { TooltipText } from "./Tooltip.tsx";

export const SKILL_DESCRIPTION_MAX_LINES = 4;

export function skillChipTooltipParts(
  name: string,
  description?: string,
): { text: string; detail?: string; maxLines?: number; detailMaxLines?: number } | null {
  const fullName = name.trim();
  const desc = description?.trim() ?? "";
  if (!fullName) return desc ? { text: desc, maxLines: SKILL_DESCRIPTION_MAX_LINES } : null;
  if (!desc || desc === fullName) return { text: fullName };
  return { text: fullName, detail: desc, detailMaxLines: SKILL_DESCRIPTION_MAX_LINES };
}

export function SkillChip(props: {
  /** Canonical skill name (without `$`, `/` prefix or file path). */
  name: string;
  /** Optional skill description shown on hover. */
  description?: string;
  /** Subtle theme-tinted highlight when selected inside the composer editor. */
  selected?: boolean;
  /** Raw text copied when selected inside a `TextView` bubble (preserves original `$name` / `/name` / `@path`). */
  copyText?: string;
  /** Use TextView selection semantics (legacy boolean alias for `host="message"`). */
  inMessage?: boolean;
  /** Enclosing text host determining inline scale and line-height budget. */
  host?: InlineHost;
  /** Enclosing TextView block (`body`, `h1`–`h6`, `table`, `th`) when embedded inside headings or tables. */
  block?: InlineBlockKind;
}) {
  const host = (): InlineHost => props.host ?? (props.inMessage ? "message" : "composer");
  const inTextView = () => host() !== "composer";
  const metrics = () => inlineMetrics(host(), props.block);
  const tooltip = () => {
    const parts = skillChipTooltipParts(props.name, props.description);
    return parts ? (
      <TooltipText
        text={parts.text}
        detail={parts.detail}
        maxLines={parts.maxLines}
        detailMaxLines={parts.detailMaxLines}
      />
    ) : undefined;
  };
  return (
    <View
      copyText={props.copyText}
      accessibilityLabel={t("message.skillA11y", { name: props.name })}
      tooltip={tooltip()}
      class={`max-w-[200px] min-w-0 flex-row items-center gap-1 rounded-sm px-[2px] ${
        props.selected ? "bg-primary/15" : ""
      }`}
    >
      <Icon name="skill" size={metrics().compactIconSize} class="shrink-0 text-primary" />
      <Text
        style={inTextView() ? { userSelect: "none" } : undefined}
        class={`line-clamp-1 min-w-0 shrink ${readingFont()} ${inlineTextClass(metrics().compact)} text-primary`}
      >
        {props.name}
      </Text>
    </View>
  );
}
