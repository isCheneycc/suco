// Shared collapsible drawer primitives rendered inside the attached ComposerDock shell
// (used by solo StashDock, solo ChecklistDock, and Option A's coexisting shared header row).
import { type JSX, Scroll, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "../../../components/index.ts";
import { dockDrawerMaxHeight } from "../../../stores/composerDock.ts";
import type { Pane } from "../panes.ts";

/** Single subtle surface tint over the attached shell's `bg-card` (avoids double-stacked gray backgrounds). */
export const DOCK_DRAWER_SURFACE = "bg-secondary/30 dark:bg-secondary/45";

/** Upward chevron when collapsed ("pull up"), downward when expanded ("push down"). */
export function DrawerChevron(props: { open: boolean }) {
  return (
    <View
      class="shrink-0 transition-transform duration-150 ease-out-strong motion-reduce:transition-none"
      style={{ transform: [{ rotate: props.open ? "0deg" : "180deg" }] }}
    >
      <Icon name="chevronDown" size={12} class="text-muted-foreground group-hover:text-foreground" />
    </View>
  );
}

/** Responsive max height for an expanded ComposerDock drawer list in `pane`. */
export function dockDrawerListMaxHeight(pane: Pane): number {
  return dockDrawerMaxHeight(pane, windowSize().height);
}

/** Shared outer surface wrapper for a drawer section inside the attached ComposerDock shell. */
export function DockDrawerSection(props: { hasBelow?: boolean; children: JSX.Element }) {
  return (
    <View class={`${DOCK_DRAWER_SURFACE} ${props.hasBelow ? "border-b border-border/70" : ""}`}>{props.children}</View>
  );
}

/** Collapsible section inside ComposerDock's attached top shell (solo mode: natural height up to max cap). */
export function DockDrawer(props: {
  pane: Pane;
  open: boolean;
  hasBelow?: boolean;
  headerAccessibilityLabel: string;
  onToggle: () => void;
  header: () => JSX.Element;
  children: () => JSX.Element;
}) {
  return (
    <DockDrawerSection hasBelow={props.hasBelow}>
      <BaseButton
        accessibilityLabel={props.headerAccessibilityLabel}
        expanded={props.open}
        onPress={props.onToggle}
        class="group min-h-8 w-full flex-row items-center gap-2 px-3 hover:bg-accent/55 dark:hover:bg-accent/65"
      >
        {props.header()}
        <DrawerChevron open={props.open} />
      </BaseButton>
      <If when={props.open}>
        <View class="border-t border-border/60">
          <Scroll style={{ maxHeight: dockDrawerListMaxHeight(props.pane) }} contentClass="px-1.5 py-1.5">
            {props.children()}
          </Scroll>
        </View>
      </If>
    </DockDrawerSection>
  );
}
