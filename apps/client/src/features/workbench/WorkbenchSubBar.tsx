// Shared secondary toolbar directly below `WorkbenchTabBar` across workbench tabs (Changes, File, Media,
// Child Session, Side Chat): uniform 36pt height (`h-9`), 12pt horizontal inset (`px-3`), subtle recessed
// surface (Scheme 2), soft hairline bottom divider, and `xs` (12pt) icon rhythm distinct from the 48pt tab bar.
import { type JSX, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { SURFACE } from "../../components/index.ts";
import { uiEmphasis, uiText } from "../../platform/fonts.ts";

export interface SegmentedItem<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly badge?: number | string;
  readonly badgeTone?: "neutral" | "warning";
  readonly accessibilityLabel?: string;
}

/** Unified 36pt sub-header bar for right-workbench tabs. */
export function WorkbenchSubBar(props: { class?: string; children: JSX.Element }) {
  return (
    <View
      class={`h-9 shrink-0 flex-row items-center gap-2 border-b border-border/60 bg-secondary/55 px-3 dark:bg-sidebar/55 ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

/**
 * Compact 24pt segmented switch shared by `WorkbenchSubBar` consumers and `DelegationsPanel`.
 * Uses semantic `control-track` / `control-active` elevation tokens and concentric corners (`6pt = 2pt + 4pt`).
 */
export function WorkbenchSegmentedControl<T extends string>(props: {
  items: readonly SegmentedItem<T>[];
  value: T;
  accessibilityLabel?: string;
  onChange: (id: T) => void;
}) {
  return (
    <View class={SURFACE.segmentCompactTrack} role="radiogroup" accessibilityLabel={props.accessibilityLabel}>
      <Each of={props.items} key={(item) => item.id}>
        {(item) => (
          <BaseButton
            accessibilityLabel={
              item().accessibilityLabel ??
              (item().badge !== undefined ? `${item().label} ${item().badge}` : item().label)
            }
            selected={props.value === item().id}
            onPress={() => props.onChange(item().id)}
            class={`group h-5 flex-row items-center justify-center gap-1 ${SURFACE.segmentCompactItem} px-2 selected:bg-control-active selected:shadow-sm`}
          >
            <Text
              class={`${uiText(11.5)} text-muted-foreground group-hover:text-foreground group-selected:${uiEmphasis()} group-selected:text-foreground`}
            >
              {item().label}
            </Text>
            <If when={item().badge !== undefined}>
              <View
                class={`min-w-[15px] items-center justify-center rounded-full px-1 ${
                  item().badgeTone === "warning" ? "bg-warning/20" : "bg-foreground/10"
                }`}
              >
                <Text class={`${uiText(10.5, 600, 14)} tabular-nums text-foreground`}>{String(item().badge)}</Text>
              </View>
            </If>
          </BaseButton>
        )}
      </Each>
    </View>
  );
}
