import type { Command, QueueEntry } from "@suco/protocol";
import { atLeastAsStrict } from "../harnesses/permissions.ts";
import { requireLiveThread, startNext } from "./conversationDecider.ts";
import type { ReadModel } from "./readModel.ts";
import type { DecideContext } from "./decider.ts";
import { queueAdded, queueNow } from "./staged.ts";
import { turnPermission } from "./turnPermissions.ts";
import { CommandRejected, type EventDraft } from "./types.ts";

type Delivery = Extract<Command, { type: "thread.deliver" }>;

/** Check eligibility before inspecting provider state, and again at the write boundary. */
export function deliveryParties(
  read: ReadModel,
  command: Pick<Delivery, "threadId" | "turnId" | "targetId" | "replyTo">,
) {
  const sender = requireLiveThread(read, command.threadId);
  const turn = read.activeTurn(sender.id);
  if (
    !turn ||
    turn.id !== command.turnId ||
    turn.status !== "running" ||
    turn.interruptRequestedAt !== null ||
    sender.origin === "side"
  )
    throw new CommandRejected("turn_stale", "Sending requires a running conversation");
  const input = read.turnInput(turn.id);
  const direct =
    command.replyTo === undefined &&
    turn.requestedBy === "user" &&
    turn.guest?.invitedBy !== "agent" &&
    read.hasChatLink(sender.id, command.targetId, turn.id);
  const reply =
    input?.kind === "user_message" &&
    input.session?.kind === "incoming" &&
    input.session.replyTo === undefined &&
    command.replyTo === input.id &&
    input.session.fromId === command.targetId;
  if ((!direct && !reply) || sender.id === command.targetId)
    throw new CommandRejected(
      "session_unavailable",
      "Select a recipient in this request or reply once to the current incoming message",
    );
  const target = requireLiveThread(read, command.targetId);
  if (target.origin === "side") throw new CommandRejected("session_unavailable", "Cannot deliver to a side chat");
  return { sender, turn, target };
}

/** One outgoing message per selected target per user turn. An incoming turn can only answer its original sender once. */
export function deliver(command: Delivery, ctx: DecideContext): EventDraft[] {
  const { readModel: read, now } = ctx;
  const { sender, turn, target } = deliveryParties(read, command);
  if (read.messageIdTaken(command.messageId)) throw new CommandRejected("message_exists", "Already sent");
  const queue = queueNow(ctx, target.id);
  const stopped = read.activeTurn(target.id)?.interruptRequestedAt != null;
  const paused = queue.find((e) => e.pauseReason === "stopped" || e.pauseReason === "host_restarted");
  const needsApproval = !atLeastAsStrict(target.permissionMode, turnPermission(read, sender.permissionMode, turn));
  const providerChanged = ctx.providerIdentityChangedSince?.(target.model.provider, turn.createdAt) === true;
  const pauseReason =
    command.hold || needsApproval
      ? "awaiting_release"
      : stopped
        ? "stopped"
        : (paused?.pauseReason ?? (providerChanged ? "provider_changed" : null));
  const entry: QueueEntry = {
    id: command.messageId,
    threadId: target.id,
    text: command.text,
    resources: ctx.deliveryArtifacts ?? [],
    ...(ctx.inlineAssets?.inlineAssets?.length ? { inlineAssets: [...ctx.inlineAssets.inlineAssets] } : {}),
    ...(ctx.inlineAssets?.failedAssets?.length ? { failedAssets: [...ctx.inlineAssets.failedAssets] } : {}),
    ...(ctx.inlineAssets?.assetBindingTruncated ? { assetBindingTruncated: true as const } : {}),
    position: (queue.at(-1)?.position ?? 0) + 1,
    steering: false,
    preparing: false,
    pausedAt: pauseReason ? now : null,
    pauseReason,
    origin: "agent",
    taskId: null,
    generation: null,
    references: [],
    guest: null,
    createdAt: now,
    expectedPermissionMode: target.permissionMode,
    session: {
      kind: "incoming",
      fromId: sender.id,
      fromTitle: sender.title,
      fromTurnId: turn.id,
      ...(command.replyTo ? { replyTo: command.replyTo } : {}),
    },
  };
  const added = queueAdded(ctx, entry);
  return pauseReason ? [added] : [added, ...startNext(ctx, target, queueNow(ctx, target.id))];
}
