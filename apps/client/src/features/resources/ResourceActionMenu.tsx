import { signal } from "nsh";
import type { ResourceActionIcon } from "@suco/protocol";
import { IconButton, type IconName, MenuRow, PopupMenu } from "../../components/index.ts";
import { actionsFor, executeResourceAction, type ResourceTarget } from "./executor.ts";
import { orchestration } from "../../stores/host.ts";
import { rowTarget, type WorkspaceSource } from "./registry.ts";
import type { ResolvedResourceAction } from "./registry.ts";

const icons = {
  folder: "folder",
  external: "externalLink",
  editor: "edit",
  copy: "copy",
  download: "arrowDown",
  preview: "search",
} satisfies Record<ResourceActionIcon, IconName>;

export function ResourceActionMenu(props: ResourceTarget) {
  const busy = signal(false);
  const preview = props.surface === "image_preview" || props.surface === "tool_image";
  const target = (): ResourceTarget => ({ ref: props.ref, surface: props.surface, deleted: props.deleted });
  const select = (id: ResolvedResourceAction["id"]) => {
    if (busy()) return;
    busy.set(true);
    void executeResourceAction(target(), id).finally(() => busy.set(false));
  };
  return (
    <PopupMenu
      label="更多操作"
      align="end"
      placement={preview ? "top" : "bottom"}
      trigger={
        <IconButton
          label="更多操作"
          tooltip
          icon={busy() ? "inProgress" : "more"}
          disabled={busy()}
          size={preview ? "md" : "sm"}
          class={preview ? "text-white hover:bg-white/15" : undefined}
        />
      }
    >
      <Each of={actionsFor(target())} key={(action) => action.id}>
        {(action) => (
          <MenuRow
            label={action().label}
            icon={icons[action().icon]}
            disabled={!action().enabled}
            description={action().disabledReason}
            onSelect={() => select(action().id)}
          />
        )}
      </Each>
    </PopupMenu>
  );
}

export function WorkspaceActionMenu(props: { source: WorkspaceSource; path: string; deleted: boolean }) {
  const resource = () => rowTarget(orchestration().workspaces, props.source, props.path);
  return (
    <If when={resource()}>
      {(ref) => <ResourceActionMenu ref={ref()} surface={props.source.surface} deleted={props.deleted} />}
    </If>
  );
}
