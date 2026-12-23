// One value picked from a list (a setting): `nsh/base`'s Select, which has no look of its own, with Suco's
// trigger, popup and rows.
import { uiEmphasis, uiFont, uiText } from "../platform/fonts.ts";
import { t } from "../platform/i18n.ts";
import { signal, Text, View } from "nsh";
import { Select } from "nsh/base";
import { dismissOnNewModal } from "../platform/modals.ts";
import { rowDensity } from "../stores/ui.ts";
import { Icon } from "./Icon.tsx";
import { POPUP_FADE_ENDING, POPUP_FADE_STARTING, POPUP_MOTION } from "./motion.ts";
import { RADIUS, SURFACE } from "./surfaces.ts";

const menu = () => rowDensity("menu");

export function Choice(props: {
  /** What the choice is about, for screen readers. */
  label: string;
  items: readonly { value: string; title: string; disabled?: boolean }[];
  value: string | null;
  onChange: (value: string) => void;
  /** Given, a chosen value can be cleared (a button after the trigger): an optional choice back to none. */
  onClear?: () => void;
  /** Shown while nothing is chosen. */
  placeholder?: string;
  disabled?: boolean;
  flat?: boolean;
  class?: string;
  /** Override the popup list height when a short, fixed set of options should fit in full. */
  listClass?: string;
}) {
  const localOpen = signal(false);
  dismissOnNewModal(localOpen, () => localOpen.set(false));
  const title = () => props.items.find((i) => i.value === props.value)?.title ?? props.placeholder ?? "";
  return (
    <Select
      accessibilityLabel={props.label}
      open={localOpen()}
      onOpenChange={({ open }) => localOpen.set(open)}
      items={[...props.items]}
      value={props.value}
      disabled={props.disabled}
      onChange={({ value }) => {
        if (value === null) props.onClear?.();
        else if (value !== props.value) props.onChange(value);
      }}
      cleanable={props.onClear !== undefined}
      clearButtonAccessibilityLabel={t("common.clear")}
      clearButtonClass={`absolute right-7 top-0 h-8 w-6 cursor-pointer items-center justify-center ${RADIUS.md} hover:bg-accent disabled:cursor-default disabled:opacity-40`}
      clearButton={<Icon name="close" size={12} class="text-muted-foreground" />}
      cover={false}
      placement="bottom"
      align="start"
      offset={6}
      margin={8}
      popupClass={`${SURFACE.menuPopup} px-1 py-[${4 - menu().inset}px] ${POPUP_MOTION} ${uiFont()}`}
      // Opens below its trigger (flipping above where there is no room), fading cleanly without direction mismatch.
      popupStartingClass={POPUP_FADE_STARTING}
      popupEndingClass={POPUP_FADE_ENDING}
      listClass={props.listClass ?? "max-h-40"}
      itemStyle={{ minHeight: menu().choiceHeight, marginVertical: menu().inset }}
      itemClass={`group cursor-pointer flex-row items-center ${SURFACE.menuItem} px-2.5 focus:bg-accent disabled:cursor-default disabled:opacity-50`}
      // One line a row, a long title cut short (a project's name): a row is as tall as the others.
      renderItem={(item) => (
        <Text class={`line-clamp-1 min-w-0 ${uiText("sm")} text-popover-foreground group-selected:${uiEmphasis()}`}>
          {item.title}
        </Text>
      )}
      class={props.class}
      trigger={
        // At most 256 pt wide: a long title (a project's name) is cut short instead of pushing its row's label out.
        <View
          class={`group min-h-8 min-w-36 max-w-64 cursor-pointer flex-row items-center gap-2 transition-colors duration-150 ${props.flat ? "border-b border-input" : `${RADIUS.md} border border-input bg-card pl-2.5 hover:border-foreground/25`} hover:bg-accent disabled:cursor-default disabled:opacity-40 ${props.onClear && props.value !== null ? "pr-14" : "pr-2"}`}
        >
          <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("sm")} text-foreground`}>{title()}</Text>
          <Icon name="chevronDown" size={12} class="text-muted-foreground" />
        </View>
      }
    />
  );
}
