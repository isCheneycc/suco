// Side chats ("旁聊", `/side` and `/btw`): a read-only chat on the side of the conversation in the main view,
// in the side panel over the right panel (as the right drawer in a narrow window). It sees the conversation so far
// (the Host forks the provider's conversation), never writes into it, and is listed nowhere else: its reply can be
// brought back to the main conversation as the user's message, or the whole side chat turned into a child
// conversation in the sidebar.
import { randomUUID } from "crypto";
import type { ResourceRef } from "@suco/protocol";
import { AlertDialog } from "nsh/base";
import { untracked } from "nsh";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { bringBackText } from "../../stores/sideChat.ts";
import { mainView, sideView } from "../../stores/ui.ts";
import { sendMessage } from "../session/actions.ts";
import { activePane, focusPane } from "../session/panes.ts";
import { revealChildConversation } from "../threads/actions.ts";
import { closeSide } from "../../layouts/panels.ts";

/** How long a side chat the Host just made may take to show in the read model before the panel gives up on it. */
const SHOW_WAIT_MS = 3000;

/** Resolves once the thread shows in the read model (its event may come a moment after the answer), or not. */
async function shown(threadId: string): Promise<boolean> {
  for (let waited = 0; waited < SHOW_WAIT_MS; waited += 50) {
    if (orchestration().threads.has(threadId)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return orchestration().threads.has(threadId);
}

/** The side chat of `ownerThreadId` (opened from it), if the panel shows it. */
export function openSideChatOf(ownerThreadId: string): string | null {
  const view = sideView();
  if (view?.kind !== "side") return null;
  return orchestration().threads.get(view.threadId)?.parentThreadId === ownerThreadId ? view.threadId : null;
}

/**
 * Opens the side chat of `ownerThreadId` (the one it has, or a new one with `fresh`: "新旁聊") in the side panel, the
 * keys and the focus going to it; `question` (with `resources`) is sent there at once. Not when another
 * conversation took the main view meanwhile: the panel is that one's now. Resolves with whether it opened, and whether
 * the question went (`true` when there was none).
 */
export async function openSideChat(
  ownerThreadId: string,
  options: { fresh?: boolean; question?: string; resources?: ResourceRef[] } = {},
): Promise<{ opened: boolean; sent: boolean }> {
  // The panel belongs to the conversation in the main view (a delegation's child in the panel may open its own).
  const view = untracked(mainView);
  const panelOwner = view.kind === "thread" ? view.threadId : ownerThreadId;
  const failed = { opened: false, sent: false };
  let sideThreadId: string;
  try {
    if (options.fresh) {
      const threadId = openSideChatOf(ownerThreadId);
      if (!threadId) return failed;
      const { expectedVersion } = await connection.request("thread.side.preview", { threadId });
      const choice = await AlertDialog.show({
        title: "新旁聊",
        description: "当前旁聊及其消息将从所有设备删除，无法恢复。",
        actions: [
          { id: "new", label: "删除并新建", role: "destructive" },
          { id: "cancel", label: "取消", role: "cancel" },
        ],
        closeOnEscape: true,
      });
      if (choice.action !== "new" || openSideChatOf(ownerThreadId) !== threadId) return failed;
      await connection.dispatch({ type: "side.destroy", threadId, expectedVersion });
    }
    ({ sideThreadId } = await connection.request("thread.side.open", {
      commandId: randomUUID(),
      threadId: ownerThreadId,
    }));
  } catch (error) {
    showToast(`打开旁聊失败：${describeFailure(error)}`, { tone: "error" });
    return failed;
  }
  if (!(await shown(sideThreadId))) {
    showToast("打开旁聊失败", { tone: "error" });
    return failed;
  }
  const now = untracked(mainView);
  if ((now.kind === "thread" ? now.threadId : null) !== (view.kind === "thread" ? view.threadId : null)) {
    return failed;
  }
  sideView.set({ kind: "side", threadId: sideThreadId, ownerThreadId: panelOwner });
  activePane.set("side");
  setTimeout(() => {
    if (untracked(sideView)?.threadId === sideThreadId) focusPane("side");
  }, 0);
  const question = options.question?.trim() ?? "";
  const resources = options.resources ?? [];
  if (question === "" && resources.length === 0) return { opened: true, sent: true };
  return { opened: true, sent: await sendMessage(sideThreadId, question, resources) };
}

/** "带回主对话": the reply goes to the side chat's conversation as the user's message. */
export async function bringBackToMain(sideThreadId: string, reply: string): Promise<void> {
  const side = orchestration().threads.get(sideThreadId);
  const owner = side?.parentThreadId ?? null;
  if (owner === null || !orchestration().threads.has(owner) || reply.trim() === "") {
    showToast("带回主对话失败", { tone: "error" });
    return;
  }
  try {
    await connection.dispatch({
      type: "thread.sendMessage",
      threadId: owner,
      messageId: randomUUID(),
      text: bringBackText(reply),
      resources: [],
      references: [],
    });
    showToast("已带回主对话");
  } catch (error) {
    showToast(`带回主对话失败：${describeFailure(error)}`, { tone: "error" });
  }
}

/**
 * "转为子会话": the side chat becomes a child conversation under its owner in the sidebar (with the owner's record up to
 * where it branched, and its own); the panel closes and the child opens.
 */
export async function promoteSideChat(sideThreadId: string): Promise<boolean> {
  const owner = orchestration().threads.get(sideThreadId)?.parentThreadId ?? null;
  let threadId: string;
  try {
    ({ threadId } = await connection.request("thread.side.promote", { commandId: randomUUID(), sideThreadId }));
  } catch (error) {
    showToast(`转为子会话失败：${describeFailure(error)}`, { tone: "error" });
    return false;
  }
  if (untracked(sideView)?.threadId === sideThreadId) closeSide();
  if (owner !== null && (await shown(threadId))) revealChildConversation(owner, threadId);
  showToast("已转为侧边栏子会话");
  return true;
}
