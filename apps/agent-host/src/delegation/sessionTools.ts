import { createHash } from "node:crypto";
import { z } from "zod";
import {
  type ArtifactRef,
  Id,
  MESSAGE_MAX_ATTACHMENTS,
  type Thread,
  type PermissionMode,
  type ProviderId,
  text,
} from "@suco/protocol";
import { checkProviderPermission, describeUnsupportedPermission } from "../harnesses/permissionSupport.ts";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import { deliveryParties } from "../orchestration/communicationDecider.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { ReadModel } from "../orchestration/readModel.ts";
import { sessionAccess } from "../orchestration/sessionAccess.ts";
import { mergeVerifiedDeliveryArtifacts, resolveDeliveryAttachments } from "../resources/delivery.ts";
import { CHUNK_UNITS, chunkCount, chunkOf, handoffRecords, renderRecord } from "../sessions/handoff.ts";

export class ToolError extends Error {}
export const ReadArgs = z.strictObject({
  threadId: z.string().min(1).optional(),
  ids: z
    .array(z.string().regex(/^[re]\d+$/))
    .max(100)
    .optional(),
  limit: z.number().int().min(1).max(100).optional(),
  before: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  chunk: z.number().int().min(0).max(1_000_000).optional(),
});

export const SendArgs = z.strictObject({
  threadId: Id.optional(),
  replyTo: Id.optional(),
  message: text().min(1).max(20000),
  mode: z.enum(["auto", "hold"]).default("auto"),
  attachments: z.array(z.string().min(1).max(8192)).max(MESSAGE_MAX_ATTACHMENTS).optional(),
});

function accessible(read: ReadModel, thread: Thread, id: string) {
  const grant = sessionAccess(read, thread, id);
  if (!grant) throw new ToolError("No such session in this task tree or referenced by the user here");
  return grant;
}

export function sessionInfo(read: ReadModel, thread: Thread, id: string) {
  const { target } = accessible(read, thread, id);
  return {
    threadId: id,
    title: target.title,
    project: target.projectId ? read.project(target.projectId)?.name : null,
    status:
      target.archivedAt !== null
        ? "archived"
        : (read.activeTurn(id)?.status ?? (read.queue(id).length ? "queued" : "idle")),
  };
}

export function assertToolAdmission(providers: ProviderRegistry, provider: ProviderId, identity?: number) {
  if (!providers.adapter(provider)) throw new ToolError(`${provider} is not configured`);
  try {
    providers.assertAdmission(provider, identity);
  } catch (error) {
    throw new ToolError(error instanceof Error ? error.message : String(error));
  }
}

export function assertToolPermissionSupported(
  providers: ProviderRegistry,
  provider: ProviderId,
  requested: PermissionMode,
): void {
  const check = checkProviderPermission(providers, provider, requested);
  if (check.kind === "unknown_provider") throw new ToolError(`${provider} is not configured`);
  if (check.kind === "unsupported") {
    throw new ToolError(describeUnsupportedPermission(provider, requested, check));
  }
}

export function sendToSession(
  host: Orchestrator,
  providers: ProviderRegistry,
  thread: Thread,
  args: z.infer<typeof SendArgs>,
) {
  const read = host.readModel;
  const turn = read.activeTurn(thread.id);
  if (!turn || !args.message.trim() || !!args.threadId === !!args.replyTo)
    throw new ToolError("Send non-empty text with exactly one of threadId or replyTo in a running turn");
  const input = read.turnInput(turn.id);
  const targetId =
    args.threadId ??
    (input?.kind === "user_message" && input.id === args.replyTo && input.session?.kind === "incoming"
      ? input.session.fromId
      : undefined);
  if (!targetId) throw new ToolError("Reply only to the current incoming message");
  const key = createHash("sha256")
    .update(JSON.stringify([turn.id, targetId]))
    .digest("hex");
  const messageId = "mail-" + key;
  const commandId = "suco:mcp:" + messageId;
  // Validate attachments and derive delivered artifact revisions up front so invalid attachments
  // fail immediately even on an idempotent retry, and replays verify exact attachment parity.
  const attachments = args.attachments?.length
    ? resolveDeliveryAttachments(host.resources, thread.id, args.attachments)
    : undefined;
  const delivered = mergeVerifiedDeliveryArtifacts(host.resources, thread.id, args.message, attachments);
  if (!host.receipt(commandId)) {
    const route = { threadId: thread.id, turnId: turn.id, targetId, replyTo: args.replyTo };
    const { target } = deliveryParties(read, route);
    const { provider, speed } = target.model;
    assertToolAdmission(providers, provider);
    assertToolPermissionSupported(providers, provider, target.permissionMode);
    const tier = speed
      ? providers
          .snapshot(provider)
          ?.models?.find((m) => m.id === target.model.model)
          ?.speeds?.find((t) => t.id === speed)
      : undefined;
    host.dispatch({
      commandId,
      command: {
        type: "thread.deliver",
        ...route,
        messageId,
        text: args.message,
        hold: args.mode === "hold" || (!!speed && (!tier || tier.extraBilling)),
        ...(attachments?.length ? { attachments } : {}),
      },
    });
  }
  const entry = read.queueEntry(messageId);
  const item = read.item(messageId);
  const sent = entry ?? (item?.kind === "user_message" ? item : undefined);
  if (!sent) throw new ToolError("Message withdrawn; it was not sent again");
  const requestedRevisionIds = delivered.map((ref) => ref.revisionId).toSorted();
  const sentRevisionIds = sent.resources
    .filter((ref): ref is ArtifactRef => ref.kind === "artifact_revision")
    .map((ref) => ref.revisionId)
    .toSorted();
  if (
    sent.text !== args.message ||
    requestedRevisionIds.length !== sentRevisionIds.length ||
    requestedRevisionIds.some((id, index) => id !== sentRevisionIds[index])
  ) {
    throw new ToolError("A different message or attachment set was already sent to this session in this turn");
  }
  const status = entry
    ? entry.pausedAt === null
      ? "queued"
      : "held"
    : item
      ? read.turn(item.turnId)?.status
      : undefined;
  return {
    messageId,
    threadId: targetId,
    title: read.thread(targetId)?.title,
    status,
    reason: entry?.pauseReason ?? null,
  };
}

export function readConversation(
  host: Orchestrator,
  thread: Thread,
  args: z.infer<typeof ReadArgs>,
  cwd: (target: Thread) => string,
) {
  const read = host.readModel;
  const { target, scope } = accessible(read, thread, args.threadId ?? thread.id);
  const example = '{"ids":["r161"],"chunk":3}';
  if (args.before !== undefined && args.ids) throw new ToolError("Use before without ids");
  if (args.chunk !== undefined) {
    if (args.limit !== undefined)
      throw new ToolError(`chunk reads one record by id; leave out limit. Example: ${example}`);
    if (args.ids?.length !== 1)
      throw new ToolError(`chunk needs exactly one id in ids (got ${args.ids?.length ?? 0}). Example: ${example}`);
  }
  const before = args.before ?? Number.MAX_SAFE_INTEGER;
  const limit = args.limit ?? 20;
  const source =
    scope === "chat"
      ? read.chatRecords(target.id, args.ids, limit, before)
      : args.ids
        ? read.recordsByRef(target.id, args.ids)
        : read.recordPage(target.id, before, limit);
  host.resources.validate(source.items);
  const records = handoffRecords(source, cwd(target), {
    ...(target.id === thread.id ? {} : { threadId: target.id }),
    formatRef: (ref) => host.resources.formatShortRef(ref),
  });
  if (args.chunk === undefined) {
    const found = new Set(records.map((r) => r.id));
    const missing = (args.ids ?? []).filter((id) => !found.has(id));
    return {
      threadId: target.id,
      title: target.title,
      records: records.map(renderRecord),
      ...("nextBefore" in source && source.nextBefore !== undefined ? { nextBefore: source.nextBefore } : {}),
      ...(missing.length
        ? {
            missing: missing.map((id) => ({
              id,
              reason: "no such record (a reasoning step, or not of this conversation)",
            })),
          }
        : {}),
    };
  }
  const chunk = args.chunk;
  const id = args.ids?.[0];
  const record = records.find((r) => r.id === id);
  if (!record)
    throw new ToolError(
      `no record ${id} in this conversation: ids come from a handoff package or an earlier thread_read. Example: ${example}`,
    );
  const block = chunkOf(record.text, chunk);
  if (!block) {
    const count = chunkCount(record.text);
    throw new ToolError(
      `${id} has ${count} chunk(s) of ${CHUNK_UNITS} UTF-16 units (0–${count - 1}, ${record.text.length} units): chunk ${chunk} is past its end. Example: {"ids": ["${id}"], "chunk": ${count - 1}}`,
    );
  }
  const user = record.authorRole !== "assistant" && record.model === null;
  return {
    threadId: target.id,
    id: record.id,
    kind: record.kind,
    authorRole: record.authorRole,
    // The user's (and Suco's) words never carry the model of the turn they started.
    ...(user ? {} : { provider: record.provider, model: record.model }),
    content: record.content,
    unit: "utf16",
    start: block.start,
    endExclusive: block.endExclusive,
    totalLength: block.totalLength,
    nextChunk: block.nextChunk,
    text: block.text,
  };
}
