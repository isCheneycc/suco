// Visual chrome for sidebar drag-and-drop: floating drag preview card and drop insertion line.
// Pure presentation components decoupled from order storage and drag state management.
import { Text, View } from "nsh";
import { Icon } from "../../components/index.ts";
import { RADIUS } from "../../components/surfaces.ts";
import { uiFont, uiText } from "../../platform/fonts.ts";
import { type SidebarRow, untitledSession } from "../../stores/sidebarModel.ts";
import type { DropSide } from "../../stores/sidebarOrder.ts";

/**
 * Compact floating preview anchored below-right of the pointer (NSH places `dragPreview`'s top-left corner
 * at the cursor; outer transparent padding offsets the card so it never obscures the cursor or insertion line).
 */
export function SidebarDragPreview(props: { row: () => SidebarRow }) {
  const info = () => {
    const row = props.row();
    switch (row.kind) {
      case "projectHeader":
        return {
          icon: "folder" as const,
          label: row.project.name,
          badgeIcon: null,
          badgeCount: row.threadCount,
        };
      case "groupHeader":
        return {
          icon: "list" as const,
          label: row.group.name,
          badgeIcon: null,
          badgeCount: row.threadCount,
        };
      case "thread":
        return {
          icon: null,
          label: row.thread.title || untitledSession(),
          badgeIcon: row.childCount > 0 ? ("subThread" as const) : null,
          badgeCount: row.childCount,
        };
      default:
        return { icon: null, label: "", badgeIcon: null, badgeCount: 0 };
    }
  };

  return (
    <View style={{ paddingTop: 10, paddingLeft: 12, pointerEvents: "none" }} class={uiFont()}>
      <View
        class={`min-w-[124px] max-w-[216px] flex-row items-center gap-1.5 border border-border bg-popover px-2.5 py-[7px] shadow-lg ${RADIUS.lg}`}
      >
        <If when={info().icon}>{(icon) => <Icon name={icon()} size={12} class="shrink-0 text-muted-foreground" />}</If>
        <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(13, 500, 18)} text-popover-foreground`}>{info().label}</Text>
        <If when={info().badgeCount > 0}>
          <View class="shrink-0 flex-row items-center gap-0.5 rounded-full bg-secondary px-1.5 py-px">
            <If when={info().badgeIcon}>
              {(icon) => <Icon name={icon()} size={12} class="shrink-0 text-muted-foreground" />}
            </If>
            <Text class={`${uiText(11, 400, 14)} tabular-nums text-muted-foreground`}>{String(info().badgeCount)}</Text>
          </View>
        </If>
      </View>
    </View>
  );
}

/** 2pt accent insertion line with a leading dot aligned to the seam between sidebar rows or sections. */
export function DropInsertionLine(props: {
  edge: DropSide;
  sectionEdge: boolean;
  first: boolean;
  headerSpace: number;
}) {
  const positionStyle = () => {
    if (props.edge === "after") return { bottom: -3 };
    if (props.sectionEdge) {
      return { top: props.first ? 0 : Math.round(props.headerSpace / 2) - 3 };
    }
    return { top: -3 };
  };

  return (
    <View
      class="absolute left-[10px] right-[10px] h-[6px] flex-row items-center"
      style={{ ...positionStyle(), zIndex: 30, pointerEvents: "none" }}
    >
      <View class="size-[6px] shrink-0 rounded-full bg-sidebar-primary" />
      <View class="-ml-px h-[2px] flex-1 rounded-full bg-sidebar-primary" />
    </View>
  );
}
