// Conversation actions: each is a command or request to the Host; failures show the Host's message.
import { randomUUID } from "crypto";
import { AlertDialog } from "nsh/base";
import type {
  ResourceRef,
  ClientCommand,
  ModelSelection,
  PermissionMode,
  ProviderId,
  ProviderSnapshot,
  QueueEntry,
  RuntimeAnswer,
} from "@suco/protocol";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { queueRestoreBatches } from "../../stores/conversation.ts";
import { requestTarget, type RuntimeRequestRecord, ACTIVE_TASK_STATUSES } from "@suco/protocol";
import { deviceCache, orchestration, providers } from "../../stores/host.ts";
import { enabledProviders, providerDirectGoalClear, providerDisplayName } from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";
import { rememberSentDoc } from "../../stores/sentDocs.ts";
import { openFrozenRestore } from "./rewindActions.ts";
import { canCreate, failureMessage } from "../worktrees/access.ts";
import { blockLabels, type createWorktreeIntent, isolatedBinding } from "../../stores/worktrees.ts";
import { openThread } from "../../stores/ui.ts";

async function run(command: ClientCommand, failure: string): Promise<boolean> {
  const current = deviceCache.capture();
  try {
    await connection.dispatch(command);
    return true;
  } catch (error) {
    if (
      current() &&
      error instanceof RequestError &&
      error.reason === "restore_frozen" &&
      "threadId" in command &&
      command.threadId
    ) {
      void openFrozenRestore(command.threadId);
      showToast(`${failure}：${error.message}`, { tone: "error" });
      return false;
    }
    showToast(`${failure}：${describeFailure(error)}`, { tone: "error" });
    return false;
  }
}

const newId = () => randomUUID();

/** What became of a command: done, refused (shown to the user), or unknown (no answer came, so it may be done). */
export type Outcome = "done" | "refused" | "unknown";

/**
 * A command whose outcome matters (a message rides on it): after a lost connection or no answer it goes again with
 * the same id, which the Host answers from what the first one did; still no answer, it is `unknown`.
 */
async function runSurely(command: ClientCommand, failure: string): Promise<Outcome> {
  const commandId = newId();
  const current = deviceCache.capture();
  for (let attempt = 1; ; attempt++) {
    try {
      await connection.dispatch(command, commandId);
      return "done";
    } catch (error) {
      const unknown = error instanceof RequestError && (error.code === "connection_lost" || error.code === "timeout");
      if (!current()) return "unknown";
      if (unknown && attempt < SURE_ATTEMPTS) continue;
      // An earlier attempt might have committed even if the current grant cannot see its receipt.
      if (
        attempt > 1 &&
        error instanceof RequestError &&
        (error.reason === "command_conflict" || error.code === "forbidden")
      )
        return "unknown";
      if (unknown) return "unknown";
      showToast(`${failure}：${describeFailure(error)}`, { tone: "error" });
      return "refused";
    }
  }
}
const SURE_ATTEMPTS = 3;

/** Checks a provider again (its status, models and commands); the new snapshot arrives on the providers stream. */
export async function refreshProvider(provider: ProviderId): Promise<void> {
  try {
    await connection.request("providers.refresh", { provider });
  } catch (error) {
    showToast(`命令列表加载失败：${describeFailure(error)}`, { tone: "error" });
  }
}

/** Files for the `@` menu: the thread's folder, or nothing yet for a conversation not created. */
/** `projectId`: where the home page's first message will go (no thread yet). */
export function searchFiles(threadId: string | null, projectId: string | null, query: string, limit: number) {
  return connection.request("files.search", { threadId, projectId: threadId ? null : projectId, query, limit });
}

/**
 * `references`: conversations picked with `@`, which the agent may then read. `doc`: the composer's
 * document, remembered once sent so ↑ brings its tags back (`stores/sentDocs.ts`). `steer`: into the running turn,
 * rather than after it.
 */
export async function sendMessage(
  threadId: string,
  text: string,
  resources: ResourceRef[] = [],
  references: string[] = [],
  doc?: unknown,
  steer = false,
  /** Another model that answers this message alone, the conversation's model unchanged. */
  modelOverride: ModelSelection | null = null,
): Promise<boolean> {
  const current = deviceCache.capture();
  const messageId = newId();
  const sent = await run(
    {
      type: "thread.sendMessage",
      threadId,
      messageId,
      text,
      resources,
      references,
      ...(steer ? { steer } : {}),
      ...(modelOverride ? { modelOverride } : {}),
    },
    "发送失败",
  );
  if (current() && sent && doc !== undefined) rememberSentDoc(messageId, doc, text, references);
  return sent;
}

/** The model a new conversation starts with: the default model of the first ready enabled provider. */
export function defaultModel(
  snapshots: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
): ModelSelection | null {
  for (const snapshot of enabledProviders(snapshots, disabledProviders)) {
    if (snapshot.status.state !== "ready" || !snapshot.models?.length) continue;
    const model = snapshot.models.find((m) => m.isDefault) ?? snapshot.models[0]!;
    return { provider: snapshot.provider, model: model.id, effort: null, speed: null, ultracode: false };
  }
  return null;
}

function isolationFailed(why: string) {
  showToast(`无法创建独立 Worktree：${why}`, { tone: "error" });
  return null;
}

/**
 * The first message of a new conversation (home): creates the thread, opens it, then sends. `onCreated` runs
 * before the thread opens (the draft moves over, so a failed send leaves it there to edit). Resolves with the new
 * thread's id once the message was accepted, `null` otherwise.
 */
export async function startConversation(
  text: string,
  resources: ResourceRef[],
  model: ModelSelection,
  permissionMode: PermissionMode,
  onCreated: (threadId: string) => void,
  references: string[] = [],
  projectId: string | null = null,
  doc?: unknown,
  /** Another model that answers the first message alone (a single `@` locked to reply in place). */
  modelOverride: ModelSelection | null = null,
  isolation: ReturnType<typeof createWorktreeIntent> | null = null,
): Promise<string | null> {
  const current = deviceCache.capture();
  let binding: { workspaceId: string } | undefined;
  if (isolation) {
    if (!projectId || isolation.projectId !== projectId) return isolationFailed(blockLabels.invalid_workspace);
    if (!canCreate()) return isolationFailed("没有创建会话或发送消息的权限");
    try {
      const { workspace } = await connection.request("worktree.create", isolation.begin(newId));
      isolation.finish("success");
      if (!current()) return null;
      if (!canCreate()) return isolationFailed("没有创建会话或发送消息的权限");
      binding = isolatedBinding(workspace, projectId, connection.environmentId);
    } catch (error) {
      if (error instanceof RequestError) isolation.finish(error.code);
      return current() ? isolationFailed(failureMessage(error)) : null;
    }
  }
  const threadId = newId();
  const created = await run(
    {
      type: "thread.create",
      threadId,
      projectId,
      title: "",
      model,
      permissionMode,
      ...binding,
    },
    "新建会话失败",
  );
  if (!created || !current()) return null;
  onCreated(threadId);
  openThread(threadId);
  return (await sendMessage(threadId, text, resources, references, doc, false, modelOverride)) ? threadId : null;
}

/** `/clear`: the next message starts a new provider conversation. */
export const clearContext = (threadId: string) => run({ type: "thread.clearContext", threadId }, "清空上下文失败");

export async function interruptTurn(threadId: string): Promise<boolean> {
  const state = orchestration();
  const turn = state.activeTurns.get(threadId);
  if (turn) return run({ type: "turn.interrupt", threadId, turnId: turn.id }, "停止失败");
  const tasks = [...state.tasks.values()]
    .filter((t) => t.requesterThreadId === threadId && ACTIVE_TASK_STATUSES.includes(t.status))
    .map((t) => ({ taskId: t.id, generation: t.generation }));
  return tasks.length > 0 && run({ type: "tasks.interrupt", threadId, tasks }, "停止失败");
}

/** Esc in the side panel stops just the selected turn. */
export async function interruptTurnOnly(threadId: string) {
  const turn = orchestration().activeTurns.get(threadId);
  return turn !== undefined && run({ type: "turn.interrupt", threadId, turnId: turn.id, withTasks: false }, "停止失败");
}

/**
 * Reads the conversation's active goal from the Host (`thread.goal.get`). On failure toasts the raw
 * error and returns `null` (`ok: false`) so failures are never masked as "no goal".
 */
export async function readGoal(
  threadId: string,
): Promise<{ ok: true; goal: import("@suco/protocol").ThreadGoal | null } | { ok: false }> {
  try {
    const res = await connection.request("thread.goal.get", { threadId });
    return { ok: true, goal: res.goal };
  } catch (error) {
    showToast(`读取目标失败：${describeFailure(error)}`, { tone: "error" });
    return { ok: false };
  }
}

/**
 * Ends the conversation's goal. Providers declaring `directGoalClear` clear it directly via RPC
 * (`thread.goal.clear`); others stop any running turn and send `/goal clear` as a message.
 */
export async function endGoal(threadId: string, provider: ProviderId, running: boolean): Promise<boolean> {
  if (providerDirectGoalClear(provider, providers())) {
    try {
      await connection.request("thread.goal.clear", { threadId });
      return true;
    } catch (error) {
      showToast(`结束目标失败：${describeFailure(error)}`, { tone: "error" });
      return false;
    }
  }
  if (running && !(await interruptTurn(threadId))) return false;
  return sendMessage(threadId, "/goal clear");
}

export const respond = (record: RuntimeRequestRecord, answer: RuntimeAnswer) =>
  run(
    { type: "request.respond", threadId: record.threadId, requestId: record.id, ...requestTarget(record), answer },
    "回复失败",
  );

/** Pauses the Host's non-blocking auto-resolve countdown on first user interaction (idempotent, silent on race). */
export async function pauseAutoResolve(threadId: string, requestId: string): Promise<boolean> {
  try {
    const result = await connection.request("request.pauseAutoResolve", { threadId, requestId });
    return result.paused;
  } catch {
    return false;
  }
}

export const removeQueued = (threadId: string, messageId: string) =>
  run({ type: "queue.remove", threadId, messageId }, "删除失败");
export const sendQueuedNow = (threadId: string, messageId: string) =>
  run({ type: "queue.sendNow", threadId, messageId }, "立即发送失败");
export const resumeQueue = (threadId: string) => run({ type: "queue.resume", threadId }, "继续失败");
/**
 * Undoes withdrawing or clearing queued messages: back where they were, held ones held (`queue.restore`). An undo
 * too large for one command goes after the others instead, so that its commands cannot decide apart.
 */
export async function restoreQueued(
  threadId: string,
  entries: readonly QueueEntry[],
  atEnd = queueRestoreBatches(entries).length > 1,
): Promise<void> {
  const current = deviceCache.capture();
  const batches = queueRestoreBatches(entries);
  for (const [i, batch] of batches.entries()) {
    if (!current()) return;
    try {
      await connection.dispatch({ type: "queue.restore", threadId, entries: batch, ...(atEnd ? { atEnd } : {}) });
    } catch (error) {
      if (!current()) return;
      // What did not come back can still, placed as decided (what did is left as it is).
      const rest = new Set(batches.slice(i).flatMap((b) => b.map((e) => e.messageId)));
      const left = entries.filter((e) => rest.has(e.id));
      showToast(`撤销失败：${describeFailure(error)}`, {
        tone: "error",
        action: { label: "重试", run: () => void restoreQueued(threadId, left, atEnd) },
      });
      return;
    }
  }
}

/** Takes a queued message off the queue to edit it: whether it left matters, or the message could be lost. */
export const takeQueued = (threadId: string, messageId: string) =>
  runSurely({ type: "queue.remove", threadId, messageId }, "删除失败");

export const setModel = (threadId: string, model: ModelSelection) =>
  run({ type: "thread.setModel", threadId, model }, "切换模型失败");
export const setPermissionMode = (threadId: string, permissionMode: PermissionMode) =>
  run({ type: "thread.setPermissionMode", threadId, permissionMode }, "切换权限失败");

/**
 * "Force stop": stops the turn without waiting for the provider. When that needs the shared provider
 * restarted and other sessions run on it, the user confirms first; the count the Host reports is what they agree
 * to, so a run that grew in between asks again.
 */
export async function forceStop(threadId: string, turnId: string): Promise<void> {
  let confirmed: number | null = null;
  for (;;) {
    let result;
    try {
      result = await connection.request("turn.forceStop", {
        commandId: randomUUID(),
        threadId,
        turnId,
        restartInterrupting: confirmed,
      });
    } catch (error) {
      showToast(`强制停止失败：${describeFailure(error)}`, { tone: "error" });
      return;
    }
    if (result.outcome === "stopped") return;
    if (result.outcome === "failed") {
      showToast("强制停止失败，会话仍在运行，可以再试一次", { tone: "error" });
      return;
    }
    const name = providerDisplayName(result.provider, providers());
    const { action } = await AlertDialog.show({
      title: "强制停止",
      description: `强制停止需要重启 ${name} 进程，会中断另外 ${result.othersRunning} 个运行中的 ${name} 会话。`,
      actions: [
        { id: "restart", label: "重启并停止", role: "destructive" },
        { id: "cancel", label: "取消", role: "cancel" },
      ],
      closeOnEscape: true,
    });
    if (action !== "restart") return;
    confirmed = result.othersRunning;
  }
}

/** Every provider snapshot by id. */
export function providerOf(provider: ProviderId): ProviderSnapshot | undefined {
  return providers()?.find((p) => p.provider === provider);
}

/** Stops a delegated task with everything below it. */
export function cancelTask(taskId: string, generation: number): Promise<boolean> {
  return run({ type: "task.cancel", taskId, generation }, "停止任务失败");
}
