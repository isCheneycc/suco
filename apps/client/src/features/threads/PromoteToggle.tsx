// "提到侧边栏" / "移出侧边栏" as one icon button, wherever a delegation shows: the delegations Tab, its block
// in the conversation, its own top bar. Nothing for a thread that is not there (not made yet, or deleted), the user's
// own, or archived and not brought in.
import type { JSX } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { IconButton } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";
import { orchestration } from "../../stores/host.ts";
import { isDelegated } from "../../stores/sidebarModel.ts";
import { setPromoted } from "./actions.ts";

/** Whether `thread` can be brought into or removed from the sidebar (delegated, and either promoted or unarchived). */
export function canPromoteThread(thread: Thread | undefined): thread is Thread {
  return Boolean(thread && isDelegated(thread) && (thread.promotedAt !== null || thread.archivedAt === null));
}

export function PromoteToggle(props: {
  threadId: string;
  size?: "sm" | "md";
  tooltipPlacement?: "top" | "bottom" | "left" | "right";
  tooltipAlign?: "start" | "center" | "end";
  class?: string;
}): JSX.Element {
  const thread = () => {
    const item = orchestration().threads.get(props.threadId);
    return canPromoteThread(item) ? item : undefined;
  };
  return (
    <If when={thread()}>
      {(item) => (
        <IconButton
          icon={item().promotedAt !== null ? "sidebarOut" : "sidebarIn"}
          label={item().promotedAt !== null ? t("sidebar.removeFromSidebar") : t("sidebar.promoteToSidebar")}
          size={props.size}
          tooltip
          tooltipPlacement={props.tooltipPlacement}
          tooltipAlign={props.tooltipAlign}
          onPress={() => void setPromoted(item(), item().promotedAt === null)}
          class={props.class}
        />
      )}
    </If>
  );
}
