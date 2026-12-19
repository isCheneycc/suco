// Unified inline Skill chip shared by Composer (`TagChip`) and sent bubbles (`MessagePiece`).
// Design: A-edition citrus-slice icon (12pt, tinted by theme accent) + skill name (14pt UI font, weight 500,
// theme accent `text-primary`) with transparent background, tight horizontal padding (`px-[2px]`), 22pt height,
// 4pt icon-label gap, no border or shadow; composer selection applies a subtle `bg-primary/15` highlight.
// Long names cap cleanly at 200pt with trailing ellipsis; hover always reveals the full name (plus non-duplicate
// description below when present).
import { Text, View } from "nsh";
import { uiFont } from "../platform/fonts.ts";
import { t } from "../platform/i18n.ts";
import { Icon } from "./Icon.tsx";
import { TooltipText } from "./Tooltip.tsx";

export function skillChipTooltip(name: string, description?: string): string {
  const fullName = name.trim();
  const desc = description?.trim() ?? "";
  if (!fullName) return desc;
  if (!desc || desc === fullName) return fullName;
  return `${fullName}\n${desc}`;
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
  /** Use TextView alignment and let the message handle selection of the entire chip. */
  inMessage?: boolean;
}) {
  const tip = () => skillChipTooltip(props.name, props.description);
  return (
    <View
      copyText={props.copyText}
      accessibilityLabel={t("message.skillA11y", { name: props.name })}
      tooltip={tip() ? <TooltipText text={tip()} /> : undefined}
      class={`${props.inMessage ? "h-[22px] " : ""}max-w-[200px] min-w-0 flex-row items-center gap-1 rounded-[4px] px-[2px] ${
        props.selected ? "bg-primary/15" : ""
      }`}
      // In TextView bubbles (`inMessage`), middle-align + -1.5pt lift centers the 22pt chip on the 26pt line.
      // In RichEditor (`!inMessage`), default baseline alignment + natural 18pt height matches the 21pt composer
      // line strut so confirming a skill tag never expands line height or shifts the baseline/caret.
      style={props.inMessage ? { verticalAlign: "middle", translate: [0, -1.5] } : undefined}
    >
      <Icon name="skill" size={12} class="shrink-0 text-primary" />
      <Text
        style={props.inMessage ? { userSelect: "none" } : undefined}
        class={`line-clamp-1 min-w-0 shrink ${uiFont()} text-[14px] font-medium leading-[18px] text-primary`}
      >
        {props.name}
      </Text>
    </View>
  );
}
