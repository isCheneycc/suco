// Where a new conversation runs: a project, or none (Suco's scratch folder). On the home page's composer.
import { uiText } from "../../platform/fonts.ts";
import { Scroll, signal, Text, View } from "nsh";
import { Icon, PanelDivider, PanelRow, PopupPanel } from "../../components/index.ts";
import { orchestration } from "../../stores/host.ts";
import { homeProject, homeProjectId, openAddProject } from "./actions.ts";

const projects = () => [...orchestration().projects.values()].toSorted((a, b) => a.name.localeCompare(b.name));
const chosen = () => {
  const id = homeProjectId();
  return id === null ? null : (orchestration().projects.get(id) ?? null);
};

export function ProjectPicker(props: { placement?: "top" | "bottom" }) {
  const open = signal(false);
  return (
    <PopupPanel
      label="新对话的项目"
      placement={props.placement ?? "bottom"}
      open={open()}
      onOpenChange={(next) => open.set(next)}
      preferredHeight={300}
      trigger={(bind) => (
        <View
          ref={(node) => bind(node)}
          class={`min-h-7 max-w-48 min-w-0 shrink flex-row items-center gap-1 rounded-md px-2 hover:bg-accent ${open() ? "bg-accent" : ""}`}
        >
          <Icon name="folder" size={12} class="text-muted-foreground" />
          <Text class={`line-clamp-1 min-w-0 shrink ${uiText("xs")} text-muted-foreground`}>
            {chosen()?.name ?? "无项目"}
          </Text>
          <Icon name="chevronDown" size={12} class="text-faint" />
        </View>
      )}
    >
      <Scroll class="max-h-60 shrink">
        <Each of={projects()}>
          {(p) => (
            <PanelRow
              label={p().name}
              radio
              checked={chosen()?.id === p().id}
              onSelect={() => {
                homeProject.set(p().id);
                open.set(false);
              }}
            />
          )}
        </Each>
        <PanelRow
          label="无项目"
          radio
          checked={chosen() === null}
          onSelect={() => {
            homeProject.set(null);
            open.set(false);
          }}
        />
      </Scroll>
      <PanelDivider />
      <PanelRow
        label="添加项目…"
        icon="plus"
        onSelect={() => {
          open.set(false);
          openAddProject((projectId) => homeProject.set(projectId));
        }}
      />
    </PopupPanel>
  );
}
