// Unified inline Skill chip shared by Composer (`TagChip`) and sent bubbles (`MessagePiece`).
// Design: A-edition citrus-slice icon (12pt, tinted by theme accent) + skill name (14pt UI font, weight 500,
// regular foreground) on a low-contrast neutral fill (`bg-skill-chip`), 22pt height, 5pt radius, 6pt horizontal
// padding, 4pt icon-label gap, no border or shadow. Long names cap cleanly at 200pt with trailing ellipsis;
// hover always reveals the full name (plus non-duplicate description below when present).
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
  /** Stronger neutral fill when selected inside the composer editor. */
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
      class={`h-[22px] max-w-[200px] min-w-0 flex-row items-center gap-1 rounded-[5px] px-[6px] ${
        props.selected ? "bg-skill-chip-selected" : "bg-skill-chip"
      }`}
      // TextView's middle uses half the x-height. Lift the chip to the body line's optical center.
      style={{ verticalAlign: "middle", translate: props.inMessage ? [0, -1.5] : undefined }}
    >
      <Icon name="skill" size={12} class="shrink-0 text-primary" />
      <Text
        style={props.inMessage ? { userSelect: "none" } : undefined}
        class={`line-clamp-1 min-w-0 shrink ${uiFont()} text-[14px] font-medium leading-[18px] text-foreground`}
      >
        {props.name}
      </Text>
    </View>
  );
}
