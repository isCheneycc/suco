// Shared initial visible message projection and SQLite function registration for message search (⌘K & ⌘F).
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  type ContentBlockEnvelope,
  displayReferences,
  isContentBlockEnvelope,
  MessageResources,
  resourceName,
  SessionContext,
  shownText,
  toWellFormedText,
} from "@suco/protocol";
import { projectAssistantSearchText } from "@suco/shared";
import { projectOpenUiInitialVisibleText } from "../ui/openuiProjector.ts";

export const ASSISTANT_SEARCH_TEXT_SQL_FN = "suco_assistant_search_text";

const SHOWN_USER_ORIGINS = new Set(["user", "agent"]);

/**
 * What a matched item shows, as the conversation shows it; `null` for one it does not show: Suco's own notes (a
 * delegated task finished, a wake-up) and the note an agent leaves a model it invites to reply.
 * Assistant messages project `openui` fences via `projectOpenUiInitialVisibleText` and legacy `suco-ui` fences /
 * structured `blocks` to their read-only summaries or static root flowchart text via `projectAssistantSearchText`;
 * user messages keep raw code text verbatim.
 */
export function shownMessageText(kind: string, content: unknown): string | null {
  if (typeof content !== "object" || content === null) return null;
  const c = content as Record<string, unknown>;
  if (kind === "assistant_message") {
    const rawText = typeof c.text === "string" ? c.text : "";
    const normalizedText = c.partialSnapshot === true ? toWellFormedText(rawText) : rawText;
    const blocks = Array.isArray(c.blocks)
      ? (c.blocks.filter((entry) => isContentBlockEnvelope(entry)) as ContentBlockEnvelope[])
      : undefined;
    if (normalizedText === "" && (!blocks || blocks.length === 0)) return null;
    return projectAssistantSearchText(shownText(normalizedText, []), blocks, {
      projectOpenUi: (code) => projectOpenUiInitialVisibleText(code),
    });
  }
  if (kind !== "user_message") return null;
  if (typeof c.text !== "string") return null;
  const origin = c.origin ?? "user";
  if (typeof origin !== "string" || !SHOWN_USER_ORIGINS.has(origin)) return null;
  const guest = c.guest as { invitedBy?: unknown } | undefined;
  if (guest?.invitedBy === "agent") return null;
  const references = displayReferences({
    references: Array.isArray(c.references) ? c.references.filter((r) => typeof r === "string") : [],
    session: c.session == null ? undefined : SessionContext.parse(c.session),
  });
  const rawResources = c.resources;
  if (!Array.isArray(rawResources) || rawResources.length === 0) {
    return shownText(c.text, references);
  }
  const names = MessageResources.parse(rawResources).map(resourceName);
  return [shownText(c.text, references), ...names].join(" ");
}

/** Deterministic, throw-safe JSON->visible-text projection for assistant `suco-ui` / `blocks` search indexing. */
export function assistantSearchTextFromJson(rawContent: SQLInputValue): string {
  if (typeof rawContent !== "string") return "";
  try {
    return shownMessageText("assistant_message", JSON.parse(rawContent)) ?? "";
  } catch {
    return "";
  }
}

/** Registers deterministic search projection SQLite functions required by `items` FTS triggers and migrations. */
export function registerSearchFunctions(db: DatabaseSync): void {
  db.function(ASSISTANT_SEARCH_TEXT_SQL_FN, { deterministic: true, directOnly: false }, assistantSearchTextFromJson);
}
