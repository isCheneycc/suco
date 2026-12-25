import { threadReference, type SessionContext, type Thread } from "@suco/protocol";
import type { ReadModel } from "./readModel.ts";
import { CommandRejected } from "./types.ts";

/** Only submitted editor nodes authorize links. Ordinary text, including model output, never does. */
export function submittedLinks(
  read: ReadModel,
  ownerId: string,
  message: { text: string; sessionIds?: readonly string[]; references?: readonly string[] },
): { session?: SessionContext } {
  if (!message.sessionIds?.length) return {};
  const ids = [...new Set(message.sessionIds)];
  if (
    message.references?.length ||
    ids.some((id) => id === ownerId || !message.text.includes(threadReference(id)) || !read.thread(id))
  ) {
    throw new CommandRejected("session_unavailable", "Invalid or missing session link");
  }
  return { session: { kind: "links", ownerId, ids } };
}

export function hasFullSessionAccess(read: ReadModel, reader: Thread, target: Thread): boolean {
  return target.rootThreadId === reader.rootThreadId || read.referencedThread(reader.id, target.id);
}

/** Historical tree/reference grants include tools and artifacts. A pasted link only exposes chat. */
export function sessionAccess(read: ReadModel, reader: Thread, id: string) {
  const target = read.thread(id);
  if (!target) return null;
  if (hasFullSessionAccess(read, reader, target)) return { target, scope: "full" as const };
  if (!reader.contextClearPending && read.hasChatLink(reader.id, id)) return { target, scope: "chat" as const };
  return null;
}
