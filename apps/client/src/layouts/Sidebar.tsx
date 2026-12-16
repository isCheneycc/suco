// The sidebar: collapse, update (when available), new conversation and quota in the top bar, then the
// session list with its view (in the user's groups, or by project) to pick once there is a group.
import { uiText } from "../platform/fonts.ts";
import { t } from "../platform/i18n.ts";
import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { ErrorState, Hint, Icon, IconButton } from "../components/index.ts";
import { QuotaButton } from "../features/quota/QuotaButton.tsx";
import { withShortcut } from "../platform/shortcuts.ts";
import { controlsInset } from "../platform/windowControls.ts";
import { ProviderUpdateButton } from "../features/updates/ProviderUpdateButton.tsx";
import { UpdateButton } from "../features/updates/UpdateButton.tsx";
import { ThreadList } from "../features/threads/ThreadList.tsx";
import { describeConnectionError } from "../services/connectionErrors.ts";
import { connection } from "../services/host.ts";
import { orchestration, orchestrationSync } from "../stores/host.ts";
import { archivedEntries, type SidebarMode } from "../stores/sidebarModel.ts";
import { layout, mainView, openArchived, openHome, rowDensity, setSidebarMode, sidebarMode } from "../stores/ui.ts";

/** Below this width, traffic lights leave too little room for five 32pt buttons; narrow each hit box to 28pt. */
const COMPACT_BAR_BELOW = 256;
const compactBar = () => controlsInset() > 0 && layout().sidebarWidth < COMPACT_BAR_BELOW;

/** What the archive view lists. */
const archivedCount = () => archivedEntries(orchestration()).length;

const empty = () =>
  orchestration().threads.size === 0 && orchestration().projects.size === 0 && orchestration().groups.size === 0;

const MODES: readonly { id: SidebarMode; label: () => string }[] = [
  { id: "grouped", label: () => t("sidebar.byGroup") },
  { id: "byProject", label: () => t("sidebar.byProject") },
];

/** The list's view, shown while there is a group to list: without one both views are the same. */
function ModeSwitch() {
  return (
    <View class="flex-row items-center gap-1 px-4 pt-2">
      <Each of={MODES}>
        {(mode) => (
          <Button
            accessibilityLabel={mode().label()}
            selected={sidebarMode() === mode().id}
            onPress={() => setSidebarMode(mode().id)}
            class="group min-h-6 items-center justify-center rounded-md px-2 hover:bg-sidebar-accent selected:bg-sidebar-accent"
          >
            <Text
              class={`${uiText("xs")} text-faint group-hover:text-muted-foreground group-selected:text-sidebar-foreground`}
            >
              {mode().label()}
            </Text>
          </Button>
        )}
      </Each>
    </View>
  );
}

const connectionError = () => {
  const s = connection.status();
  return describeConnectionError(s.error, s.errorDetail);
};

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
            label={withShortcut(t("session.new"), "newChat")}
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
          <If when={connectionError()} else={<Hint text={t("sidebar.loadingSessions")} class="px-4 py-3" />}>
            {(error) => <ErrorState title={t("sidebar.loadFailed")} error={error()} />}
          </If>
        }
      >
        <If when={!empty()} else={<Hint text={t("sidebar.emptySessions")} class="px-4 py-3" />}>
          <If when={orchestration().groups.size > 0}>
            <ModeSwitch />
          </If>
          <ThreadList />
        </If>
        <If when={archivedCount() > 0}>
          <View class="border-t border-border px-2" style={{ paddingVertical: 8 - rowDensity("sidebar").inset }}>
            <Button
              accessibilityLabel={t("sidebar.archived")}
              selected={mainView().kind === "archived"}
              onPress={openArchived}
              style={rowDensity("sidebar").style}
              class="group flex-row items-center gap-2.5 rounded-lg px-2.5 hover:bg-sidebar-accent selected:bg-sidebar-accent"
            >
              <Icon name="archive" class="text-muted-foreground" />
              <Text class={`flex-1 ${uiText("sm")} text-muted-foreground`}>{t("sidebar.archived")}</Text>
              <Text class={`${uiText("xs")} text-faint`}>{archivedCount()}</Text>
            </Button>
          </View>
        </If>
      </If>
    </View>
  );
}
