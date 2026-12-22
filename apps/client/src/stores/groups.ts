// Sidebar groups: what the name field accepts, as the Host checks it (`group.create`,
// `group.rename`), and what a group holds. Pure, for node:test.
import { GROUP_NAME_MAX_LENGTH } from "@suco/protocol/client";
import { tr } from "./i18n.ts";
import type { OrchestrationState } from "./orchestrationState.ts";

/** Why `name` cannot name a group, `null` when it can: the Host trims it and counts it as here. */
export function groupNameError(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return tr("threads.groupNameRequired");
  if (trimmed.length > GROUP_NAME_MAX_LENGTH) return tr("threads.groupNameTooLong", { max: GROUP_NAME_MAX_LENGTH });
  return null;
}

/** How wide a name may be in a native alert's title (a CJK character counts 2): one line with the rest of it. */
export const ALERT_NAME_WIDTH = 12;

/**
 * `name` cut to `width` (wide characters count 2, others 1) with "…" at its end, whole as it is when it fits: a native
 * alert's title wraps instead of cutting itself short.
 */
const charWidth = (c: string) => ((c.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1);

export function shortName(name: string, width = ALERT_NAME_WIDTH): string {
  const chars = [...name];
  if (chars.reduce((sum, c) => sum + charWidth(c), 0) <= width) return name;
  let used = 0;
  let end = 0;
  // Room for the "…" (as wide as a CJK character).
  while (end < chars.length && used + charWidth(chars[end]!) <= width - 2) used += charWidth(chars[end++]!);
  return `${chars.slice(0, end).join("")}…`;
}

/** The conversations in a group, archived ones too: what deleting it moves back under their projects. */
export function threadsInGroup(state: OrchestrationState, groupId: string): number {
  let count = 0;
  for (const thread of state.threads.values()) if (thread.groupId === groupId) count++;
  return count;
}
