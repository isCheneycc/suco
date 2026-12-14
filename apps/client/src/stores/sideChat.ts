// Side chats ("旁聊", `/side` and `/btw`): the composer's command, the reply "带回主对话" takes and what the
// main conversation gets. Pure.
import type { Item } from "@suco/protocol";

/** `/side 问题` or `/btw 问题` (the whole message): the question, `""` for the command alone; `null`: not one. */
export function parseSideCommand(text: string): string | null {
  const match = /^\/(?:side|btw)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? (match[1] ?? "").trim() : null;
}

/** The side chat's latest reply with text (what the panel's "带回主对话" takes); `null`: none yet. */
export function latestReply(items: Iterable<Item>): string | null {
  let latest: { ordinal: number; text: string } | null = null;
  for (const item of items) {
    if (item.kind !== "assistant_message" || item.text.trim() === "") continue;
    if (!latest || item.ordinal > latest.ordinal) latest = { ordinal: item.ordinal, text: item.text };
  }
  return latest?.text ?? null;
}

/** What the main conversation gets for a side chat's reply: the user's own message, saying where it is from. */
export function bringBackText(reply: string): string {
  return `来自旁聊：\n\n${reply.trim()}`;
}
