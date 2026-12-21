// Where a new conversation runs: a project, or none (Suco's scratch folder). On the home page's composer.
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { Scroll, signal, Text, View } from "nsh";
import { Icon, PanelDivider, PanelRow, PopupPanel } from "../../components/index.ts";
import { orchestration } from "../../stores/host.ts";
import { homeProjectId, openAddProject, setHomeProject } from "./actions.ts";

const projects = () => [...orchestration().projects.values()].toSorted((a, b) => a.name.localeCompare(b.name));
const chosen = () => {
  const id = homeProjectId();
  return id === null ? null : (orchestration().projects.get(id) ?? null);
};

export function ProjectPicker(props: { placement?: "top" | "bottom"; busy?: boolean }) {
  const open = signal(false);
  return (
    <PopupPanel
      label={t("projects.pickerLabel")}
      placement={props.placement ?? "bottom"}
      open={open()}
      onOpenChange={(next) => open.set(next && !props.busy)}
      preferredHeight={300}
      trigger={(bind) => (
        <View
          ref={(node) => bind(node)}
          class={`min-h-7 max-w-40 min-w-0 shrink flex-row items-center gap-1 rounded-md corner-squircle px-2 hover:bg-accent ${open() ? "bg-accent" : ""}`}
        >
          <Icon name="folder" size={12} class="shrink-0 text-muted-foreground" />
          <Text class={`line-clamp-1 min-w-0 shrink ${uiText("xs")} text-muted-foreground`}>
            {chosen()?.name ?? t("common.noProject")}
          </Text>
          <Icon name="chevronDown" size={12} class="shrink-0 text-faint" />
        </View>
      )}
    >
      <Scroll class="max-h-60 shrink">
        <Each of={projects()}>
          {(p) => (
            <PanelRow
              label={p().name}
              disabled={props.busy}
              radio
              checked={chosen()?.id === p().id}
              onSelect={() => {
                setHomeProject(p().id);
                open.set(false);
              }}
            />
          )}
        </Each>
        <PanelRow
          label={t("common.noProject")}
          disabled={props.busy}
          radio
          checked={chosen() === null}
          onSelect={() => {
            setHomeProject(null);
            open.set(false);
          }}
        />
      </Scroll>
      <PanelDivider />
      <PanelRow
        label={t("common.addProject")}
        disabled={props.busy}
        icon="plus"
        onSelect={() => {
          open.set(false);
          openAddProject((projectId) => setHomeProject(projectId));
        }}
      />
    </PopupPanel>
  );
}
