// Side chats ("旁聊", `/side` and `/btw`): a read-only chat on the side of the conversation in the main view,
// in the side panel over the right panel (as the right drawer in a narrow window). It sees the conversation so far
// (the Host forks the provider's conversation), never writes into it, and is listed nowhere else: its reply can be
// brought back to its owner conversation as the user's message, or the whole side chat turned into a child
// conversation in the sidebar.
import { randomUUID } from "crypto";
import type { MessageSkillMention, ProviderId, ResourceRef } from "@suco/protocol/client";
import { untracked } from "nsh";
import { AlertDialog } from "nsh/base";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { bringBackText, resolveSideTarget, sideAutoSendPlan, sidePostConfirmDecision } from "../../stores/sideChat.ts";
import { matchesSide } from "../../stores/workbench.ts";
import { shownTab } from "../../stores/workbenchState.ts";
import { mainView } from "../../stores/ui.ts";
import { sendMessage } from "../session/actions.ts";
import { transferComposerDraft } from "../../stores/composerPort.ts";
import { hasUploadingAttachments } from "../session/ComposerAttachments.tsx";
import { PERMISSION_HINTS, PERMISSION_LABELS } from "../session/Pickers.tsx";
import { revealChildConversation } from "../threads/actions.ts";
import { closeWorkbenchTab, showWorkbenchTab } from "../../layouts/panels.ts";
import { t } from "../../platform/i18n.ts";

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

async function sideSkillsResolved(
  provider: ProviderId,
  sideThreadId: string,
  skills: readonly MessageSkillMention[],
): Promise<{ ok: true } | { ok: false; error?: string }> {
  if (skills.length === 0) return { ok: true };
  try {
    const res = await connection.request("skills.resolveDraft", {
      provider,
      threadId: sideThreadId,
      mentions: skills.map((s) => ({
        name: s.name,
        ...(s.identity ? { identity: s.identity } : {}),
        ...(s.source ? { source: s.source } : {}),
      })),
    });
    return res.results.every((r) => r.status === "resolved") ? { ok: true } : { ok: false };
  } catch (error: unknown) {
    // Only the explicit `project_required` fallback (e.g. scratch Codex side chat) defers to Host turn resolution;
    // all other failures surface their sanitized diagnostic and block auto-sending.
    if (error instanceof RequestError && error.reason === "project_required") {
      return { ok: true };
    }
    return { ok: false, error: describeFailure(error) };
  }
}

/**
 * Opens the side chat of `ownerThreadId` in the side panel, the keys and the focus going to it; `question`
 * (with `resources`) is sent there at once. Side chats cannot open nested side chats. Not when another
 * conversation took the main view meanwhile: the panel is that one's now. Resolves with whether it opened, and whether
 * the question went (`true` when there was none).
 */
export async function openSideChat(
  ownerThreadId: string,
  options: { question?: string; resources?: ResourceRef[]; skills?: readonly MessageSkillMention[] } = {},
): Promise<{ opened: false; sent: false } | { opened: true; sent: boolean; sideThreadId: string }> {
  // The panel belongs to the conversation in the main view (a delegation's child in the panel may open its own).
  const failed = { opened: false, sent: false } as const;
  if (untracked(orchestration).threads.get(ownerThreadId)?.origin === "side") return failed;
  const view = untracked(mainView);
  let sideThreadId: string;
  try {
    ({ sideThreadId } = await connection.request("thread.side.open", {
      commandId: randomUUID(),
      threadId: ownerThreadId,
    }));
  } catch (error) {
    showToast(t("side.openFailedWithError", { error: describeFailure(error) }), { tone: "error" });
    return failed;
  }
  if (!(await shown(sideThreadId))) {
    showToast(t("side.openFailed"), { tone: "error" });
    return failed;
  }
  const initialMainThreadId = view.kind === "thread" ? view.threadId : null;
  const now = untracked(mainView);
  if ((now.kind === "thread" ? now.threadId : null) !== initialMainThreadId) {
    return failed;
  }
  const state = untracked(orchestration);
  const sideThread = state.threads.get(sideThreadId);
  if (!matchesSide(ownerThreadId, sideThreadId, sideThread) || !sideThread) return failed;
  showWorkbenchTab({ kind: "side", sourceThreadId: ownerThreadId, targetThreadId: sideThreadId });
  const question = options.question?.trim() ?? "";
  const resources = options.resources ?? [];
  const skills = options.skills ?? [];
  const initialSkillCheck = await sideSkillsResolved(sideThread.model.provider, sideThreadId, skills);
  if (!initialSkillCheck.ok) {
    showToast(
      initialSkillCheck.error
        ? t("composer.skillLoadFailed", { error: initialSkillCheck.error })
        : t("composer.skillSendBlocked"),
      { tone: "error" },
    );
    return { opened: true, sent: false, sideThreadId };
  }
  // Re-verify ownership, view, model, and permission mode after the async skill resolution.
  const postInitialView = untracked(mainView);
  const postInitialState = untracked(orchestration);
  const latestSide = postInitialState.threads.get(sideThreadId);
  if (
    (postInitialView.kind === "thread" ? postInitialView.threadId : null) !== initialMainThreadId ||
    !matchesSide(ownerThreadId, sideThreadId, latestSide) ||
    !latestSide ||
    latestSide.model.provider !== sideThread.model.provider
  ) {
    return { opened: true, sent: false, sideThreadId };
  }
  const plan = sideAutoSendPlan(question, resources.length, latestSide.permissionMode);
  if (plan.kind === "none") return { opened: true, sent: true, sideThreadId };
  if (plan.kind === "send") {
    return {
      opened: true,
      sideThreadId,
      sent: await sendMessage(
        sideThreadId,
        question,
        resources,
        [],
        undefined,
        false,
        null,
        plan.expectedPermissionMode,
        skills,
      ),
    };
  }
  const initialMode = plan.permissionMode;
  const target = resolveSideTarget(state, sideThreadId, initialMainThreadId).label;
  const { action } = await AlertDialog.show({
    title: t("side.confirmWritableTitle", { mode: PERMISSION_LABELS[initialMode] }),
    description: t("side.confirmWritableDesc", {
      target,
      mode: PERMISSION_LABELS[initialMode],
      hint: PERMISSION_HINTS[initialMode],
    }),
    actions: [
      { id: "send", label: t("side.confirmWritableSend") },
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
    ],
    closeOnEscape: true,
  });
  if (action !== "send") return { opened: true, sent: false, sideThreadId };
  const afterView = untracked(mainView);
  const currentSide = untracked(orchestration).threads.get(sideThreadId);
  const decision = sidePostConfirmDecision({
    initialMainThreadId,
    currentMainThreadId: afterView.kind === "thread" ? afterView.threadId : null,
    sideMatchesOwner: matchesSide(ownerThreadId, sideThreadId, currentSide),
    initialMode,
    currentMode: currentSide?.permissionMode ?? null,
  });
  if (decision.kind === "aborted_permission_changed") {
    showToast(t("side.permissionChangedAbort", { mode: PERMISSION_LABELS[decision.currentMode] }), { tone: "error" });
    return { opened: true, sent: false, sideThreadId };
  }
  if (decision.kind !== "send") return { opened: true, sent: false, sideThreadId };
  if (currentSide) {
    const confirmSkillCheck = await sideSkillsResolved(currentSide.model.provider, sideThreadId, skills);
    if (!confirmSkillCheck.ok) {
      showToast(
        confirmSkillCheck.error
          ? t("composer.skillLoadFailed", { error: confirmSkillCheck.error })
          : t("composer.skillSendBlocked"),
        { tone: "error" },
      );
      return { opened: true, sent: false, sideThreadId };
    }
    const postCheckView = untracked(mainView);
    const postCheckSide = untracked(orchestration).threads.get(sideThreadId);
    const postDecision = sidePostConfirmDecision({
      initialMainThreadId,
      currentMainThreadId: postCheckView.kind === "thread" ? postCheckView.threadId : null,
      sideMatchesOwner: matchesSide(ownerThreadId, sideThreadId, postCheckSide),
      initialMode,
      currentMode: postCheckSide?.permissionMode ?? null,
    });
    if (postDecision.kind === "aborted_permission_changed") {
      showToast(t("side.permissionChangedAbort", { mode: PERMISSION_LABELS[postDecision.currentMode] }), {
        tone: "error",
      });
      return { opened: true, sent: false, sideThreadId };
    }
    if (postDecision.kind !== "send" || postCheckSide?.model.provider !== currentSide.model.provider) {
      return { opened: true, sent: false, sideThreadId };
    }
  }
  return {
    opened: true,
    sideThreadId,
    sent: await sendMessage(
      sideThreadId,
      question,
      resources,
      [],
      undefined,
      false,
      null,
      decision.expectedPermissionMode,
      skills,
    ),
  };
}

/** "带回主对话" / "带回 %{target}": verifies the side chat's receiver and sends the reply there as a user message. */
export async function bringBackToMain(sideThreadId: string, reply: string, expectedOwnerId?: string): Promise<void> {
  const state = untracked(orchestration);
  const view = untracked(mainView);
  const mainThreadId = view.kind === "thread" ? view.threadId : null;
  const target = resolveSideTarget(state, sideThreadId, mainThreadId);
  if (reply.trim() === "" || target.unavailableReason === "missing") {
    showToast(t("side.bringBackFailed"), { tone: "error" });
    return;
  }
  if (expectedOwnerId !== undefined && target.ownerId !== expectedOwnerId) {
    showToast(target.isMain ? t("side.bringBackFailed") : t("side.bringBackFailedTarget", { target: target.label }), {
      tone: "error",
    });
    return;
  }
  if (target.unavailableReason === "archived") {
    showToast(t("side.bringBackTargetArchived", { target: target.label }), { tone: "error" });
    return;
  }
  try {
    await connection.dispatch({
      type: "thread.sendMessage",
      threadId: target.ownerId!,
      messageId: randomUUID(),
      text: bringBackText(reply),
      resources: [],
      references: [],
      skills: [],
    });
    showToast(target.isMain ? t("side.bringBackSuccess") : t("side.bringBackSuccessTarget", { target: target.label }));
  } catch (error) {
    const err = describeFailure(error);
    showToast(
      target.isMain
        ? t("side.bringBackFailedWithError", { error: err })
        : t("side.bringBackFailedTargetWithError", { target: target.label, error: err }),
      { tone: "error" },
    );
  }
}

/**
 * "转为子会话": the side chat becomes a child conversation under its owner in the sidebar (with the owner's record up to
 * where it branched, and its own); unsent draft and attachments move over safely before the panel closes and opens the child.
 */
export async function promoteSideChat(sideThreadId: string): Promise<boolean> {
  if (hasUploadingAttachments(sideThreadId)) {
    showToast(t("side.convertBlockedUploading"), { tone: "error" });
    return false;
  }
  const owner = untracked(orchestration).threads.get(sideThreadId)?.parentThreadId ?? null;
  let threadId: string;
  try {
    ({ threadId } = await connection.request("thread.side.promote", { commandId: randomUUID(), sideThreadId }));
  } catch (error) {
    showToast(t("side.promoteFailedWithError", { error: describeFailure(error) }), { tone: "error" });
    return false;
  }
  await transferComposerDraft(sideThreadId, threadId);
  const tab = untracked(shownTab);
  if (tab?.kind === "side" && tab.targetThreadId === sideThreadId) closeWorkbenchTab(tab.id);
  if (owner !== null && (await shown(threadId))) revealChildConversation(owner, threadId);
  showToast(t("side.promoteSuccess"));
  return true;
}
