// The sidebar: collapse, update (when available), new conversation and quota in the top bar, then the
// session list with its view (in the user's groups, or by project) to pick once there is a group.
import { uiText } from "../platform/fonts.ts";
import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { ErrorState, Hint, Icon, IconButton } from "../components/index.ts";
import { QuotaButton } from "../features/quota/QuotaButton.tsx";
import { withShortcut } from "../platform/shortcuts.ts";
import { controlsInset } from "../platform/windowControls.ts";
import { ProviderUpdateButton } from "../features/updates/ProviderUpdateButton.tsx";
import { UpdateButton } from "../features/updates/UpdateButton.tsx";
import { ThreadList } from "../features/threads/ThreadList.tsx";
import { connection } from "../services/host.ts";
import { orchestration, orchestrationSync } from "../stores/host.ts";
import { archivedEntries, type SidebarMode } from "../stores/sidebarModel.ts";
import { layout, mainView, openArchived, openHome, setSidebarMode, sidebarMode } from "../stores/ui.ts";

/** Below this width, traffic lights leave too little room for five 32pt buttons; narrow each hit box to 28pt. */
const COMPACT_BAR_BELOW = 256;
const compactBar = () => controlsInset() > 0 && layout().sidebarWidth < COMPACT_BAR_BELOW;

/** What the archive view lists. */
const archivedCount = () => archivedEntries(orchestration()).length;

const empty = () =>
  orchestration().threads.size === 0 && orchestration().projects.size === 0 && orchestration().groups.size === 0;

const MODES: readonly { id: SidebarMode; label: string }[] = [
  { id: "grouped", label: "按分组" },
  { id: "byProject", label: "按项目" },
];

/** The list's view, shown while there is a group to list: without one both views are the same. */
function ModeSwitch() {
  return (
    <View class="flex-row items-center gap-1 px-4 pt-2">
      <Each of={MODES}>
        {(mode) => (
          <Button
            accessibilityLabel={mode().label}
            selected={sidebarMode() === mode().id}
            onPress={() => setSidebarMode(mode().id)}
            class="group min-h-6 items-center justify-center rounded-md px-2 hover:bg-sidebar-accent selected:bg-sidebar-accent"
          >
            <Text
              class={`${uiText("xs")} text-faint group-hover:text-muted-foreground group-selected:text-sidebar-foreground`}
            >
              {mode().label}
            </Text>
          </Button>
        )}
      </Each>
    </View>
  );
}

export function Sidebar(props: { onCollapse: () => void; collapseLabel: string }) {
  return (
    <View class="flex-1 bg-sidebar">
      {/* The window's top bar: the sidebar's toggle after the traffic lights (at its left edge in full screen, where
          they are hidden: no empty room there), a newer version's button after it (only here), then new conversation
          and quota at its right, quota last. */}
      <View
        desktop={{ windowDrag: true }}
        class="h-12 flex-row items-center justify-between pr-2"
        style={{ paddingLeft: controlsInset() || 12 }}
      >
        <View class="flex-row shrink-0 items-center gap-0.5">
          <IconButton
            icon="sidebar"
            label={props.collapseLabel}
            compact={compactBar()}
            tooltip
            tooltipPlacement="bottom"
            tooltipAlign="start"
            onPress={props.onCollapse}
            class="shrink-0"
          />
          <UpdateButton compact={compactBar()} />
          <ProviderUpdateButton compact={compactBar()} />
        </View>
        <View class="flex-row shrink-0 items-center gap-0.5">
          <IconButton
            icon="edit"
            label={withShortcut("新对话", "newChat")}
            compact={compactBar()}
            tooltip
            tooltipPlacement="bottom"
            tooltipAlign="end"
            onPress={openHome}
            class="shrink-0"
          />
          <QuotaButton tooltipAlign="end" compact={compactBar()} />
        </View>
      </View>
      <If
        when={orchestrationSync().loaded}
        else={
          <If when={connection.status().error} else={<Hint text="正在加载会话…" class="px-4 py-3" />}>
            {(error) => <ErrorState title="会话列表加载失败" error={error()} />}
          </If>
        }
      >
        <If when={!empty()} else={<Hint text="还没有会话" class="px-4 py-3" />}>
          <If when={orchestration().groups.size > 0}>
            <ModeSwitch />
          </If>
          <ThreadList />
        </If>
        <If when={archivedCount() > 0}>
          <View class="border-t border-border px-2 py-2">
            <Button
              accessibilityLabel="已归档"
              selected={mainView().kind === "archived"}
              onPress={openArchived}
              class="group min-h-8 flex-row items-center gap-2.5 rounded-lg px-2.5 hover:bg-sidebar-accent selected:bg-sidebar-accent"
            >
              <Icon name="archive" class="text-muted-foreground" />
              <Text class={`flex-1 ${uiText("sm")} text-muted-foreground`}>已归档</Text>
              <Text class={`${uiText("xs")} text-faint`}>{archivedCount()}</Text>
            </Button>
          </View>
        </If>
      </If>
    </View>
  );
}
