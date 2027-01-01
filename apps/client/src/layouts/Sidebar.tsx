// The sidebar: collapse, update (when available), new conversation and quota in the top bar, then a slim
// list header (view switcher once a group exists, otherwise "Projects", plus "Add Project…") above the list.
import { uiIconSize, uiLabelText, uiText } from "../platform/fonts.ts";
import { t } from "../platform/i18n.ts";
import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { ErrorState, Hint, Icon, IconButton } from "../components/index.ts";
import { openAddProject } from "../features/projects/actions.ts";
import { QuotaButton } from "../features/quota/QuotaButton.tsx";
import { withShortcut } from "../platform/shortcuts.ts";
import { controlsInset } from "../platform/windowControls.ts";
import { ProviderUpdateButton } from "../features/updates/ProviderUpdateButton.tsx";
import { UpdateButton } from "../features/updates/UpdateButton.tsx";
import { HomeDraftList } from "../features/threads/HomeDraftList.tsx";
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

/** Slim header above the session list: view switcher once a group exists (otherwise "Projects") and "Add Project…". */
function ListHeader() {
  return (
    <View class="shrink-0 flex-row items-center justify-between gap-2 pl-2.5 pr-3 pt-1 pb-0.5">
      <If
        when={orchestration().groups.size > 0}
        else={
          <Text class={`min-w-0 shrink line-clamp-1 px-2 ${uiText("xs")} text-faint`}>{t("sidebar.projects")}</Text>
        }
      >
        <View class="min-w-0 flex-row items-center gap-1">
          <Each of={MODES}>
            {(mode) => (
              <Button
                accessibilityLabel={mode().label()}
                selected={sidebarMode() === mode().id}
                onPress={() => setSidebarMode(mode().id)}
                class="group min-h-6 min-w-0 shrink items-center justify-center rounded-md corner-squircle px-2 hover:bg-sidebar-accent selected:bg-sidebar-accent"
              >
                <Text
                  class={`line-clamp-1 ${uiText("xs")} text-faint group-hover:text-muted-foreground group-selected:text-sidebar-foreground`}
                >
                  {mode().label()}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      </If>
      <IconButton
        icon="folderPlus"
        size="xs"
        iconSize={16}
        label={t("common.addProject")}
        tooltip
        tooltipPlacement="bottom"
        tooltipAlign="end"
        onPress={() => openAddProject()}
        class="hover:bg-sidebar-accent hover:text-sidebar-foreground"
      />
    </View>
  );
}

const connectionError = () => {
  const s = connection.status();
  return describeConnectionError(s.error, s.errorDetail);
};

export function Sidebar(props: { active?: boolean; onCollapse: () => void; collapseLabel: string }) {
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
        <HomeDraftList />
        <ListHeader />
        <If when={!empty()} else={<Hint text={t("sidebar.emptySessions")} class="px-4 py-3" />}>
          <ThreadList active={props.active} />
        </If>
        <If when={archivedCount() > 0}>
          <View class="border-t border-border px-2" style={{ paddingVertical: 8 - rowDensity("sidebar").inset }}>
            <Button
              accessibilityLabel={t("sidebar.archived")}
              selected={mainView().kind === "archived"}
              onPress={openArchived}
              style={rowDensity("sidebar").style}
              class="group flex-row items-center gap-2 rounded-lg corner-squircle px-2.5 hover:bg-sidebar-accent selected:bg-sidebar-accent"
            >
              <Icon
                name="archive"
                size={uiIconSize(16)}
                class="shrink-0 text-faint group-hover:text-muted-foreground group-selected:text-muted-foreground"
              />
              <Text
                class={`flex-1 ${uiLabelText()} text-muted-foreground group-hover:text-sidebar-foreground group-selected:text-sidebar-foreground`}
              >
                {t("sidebar.archived")}
              </Text>
              <Text class={`${uiText("xs")} text-faint`}>{archivedCount()}</Text>
            </Button>
          </View>
        </If>
      </If>
    </View>
  );
}
