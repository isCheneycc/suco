import { signal } from "nsh";
import { Menu as DesktopMenu, type MenuItem } from "nsh/desktop";
import type { ResourceActionIcon, ResourceRef } from "@suco/protocol/client";
import { type IconButtonSize, IconMenuButton, type IconName, MenuRow } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";
import { canRetryResource, retryResource, actionsFor, executeResourceAction, type ResourceTarget } from "./executor.ts";
import { orchestration } from "../../stores/host.ts";
import { invalidateFileMenu } from "../workbench/fileMenu.ts";
import { rowTarget, type WorkspaceSource } from "./registry.ts";
import type { ResolvedResourceAction } from "./registry.ts";

export function resourceContextMenuItems(target: ResourceTarget): MenuItem[] {
  return [
    ...actionsFor(target).map((action) => ({
      label: action.label,
      disabled: !action.enabled,
      onSelect: () => void executeResourceAction(target, action.id),
    })),
    ...(canRetryResource(target) ? [{ label: t("common.retry"), onSelect: () => void retryResource(target) }] : []),
  ];
}

export function openResourceContextMenu(target: ResourceTarget, pagePosition: { x: number; y: number }): void {
  invalidateFileMenu();
  void DesktopMenu.popup(resourceContextMenuItems(target), pagePosition);
}

const icons = {
  folder: "finder",
  external: "openExternal",
  editor: "edit",
  copy: "copy",
  download: "download",
  preview: "search",
} satisfies Record<ResourceActionIcon, IconName>;

const actionSize = {
  message_file: "2xs",
  tool_file: "2xs",
  changes_list: "xs",
  image_preview: "md",
  tool_image: "md",
} satisfies Record<ResourceTarget["surface"], IconButtonSize>;

// Keep the JSX prop named `resource` (never `ref`): NSH compiles `ref={obj.prop}` as an element ref setter.
export function ResourceActionMenu(props: {
  resource: ResourceRef;
  surface: ResourceTarget["surface"];
  size?: IconButtonSize;
  deleted?: boolean;
  live?: ResourceTarget["live"];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const busy = signal(false);
  const preview = () => props.surface === "image_preview" || props.surface === "tool_image";
  const messageFile = () => props.surface === "message_file";
  const target = (): ResourceTarget => ({
    ref: props.resource,
    surface: props.surface,
    deleted: props.deleted,
    live: props.live,
  });
  const select = (action: ResolvedResourceAction) => {
    if (busy() || !action.enabled) return;
    busy.set(true);
    void executeResourceAction(target(), action.id).finally(() => busy.set(false));
  };
  return (
    <IconMenuButton
      label={t("resources.moreActions")}
      icon="more"
      tooltip
      busy={busy()}
      size={props.size ?? actionSize[props.surface]}
      align="end"
      placement={preview() ? "top" : "bottom"}
      open={props.open}
      onOpenChange={props.onOpenChange}
      class={
        preview()
          ? "text-white hover:bg-white/15 hover:text-white"
          : messageFile()
            ? "hover:bg-transparent selected:bg-transparent"
            : undefined
      }
      openClass={preview() ? "bg-white/15 text-white" : messageFile() ? "text-foreground" : undefined}
    >
      <Each of={actionsFor(target())} key={(action) => action.id}>
        {(action) => (
          <MenuRow
            label={action().label}
            icon={icons[action().icon]}
            disabled={busy() || !action().enabled}
            description={action().disabledReason}
            onSelect={() => select(action())}
          />
        )}
      </Each>
      <If when={canRetryResource(target())}>
        <MenuRow
          label={t("common.retry")}
          icon="refresh"
          keepOpen
          disabled={busy()}
          onSelect={() => {
            if (busy()) return;
            busy.set(true);
            void retryResource(target()).finally(() => busy.set(false));
          }}
        />
      </If>
    </IconMenuButton>
  );
}

export function WorkspaceActionMenu(props: {
  source: WorkspaceSource;
  path: string;
  deleted: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const resource = () => rowTarget(orchestration().workspaces, props.source, props.path);
  return (
    <If when={resource()}>
      {(ref) => (
        <ResourceActionMenu
          resource={ref()}
          surface={props.source.surface}
          deleted={props.deleted}
          open={props.open}
          onOpenChange={props.onOpenChange}
        />
      )}
    </If>
  );
}
