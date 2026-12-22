import { z } from "zod";
import { MessageBody, MessageResources } from "./conversation.ts";
import { Id, Timestamp } from "./ids.ts";
import { utf8ByteLength } from "./runtime.ts";
import { isWellFormedText, text } from "./text.ts";

/** Maximum serialized UTF-8 byte length of one stashed composer document JSON (`doc`). */
export const STASH_DOC_MAX_BYTES = 512 * 1024;
export const STASH_SOURCE_TITLE_MAX_LENGTH = 200;
export const STASH_WORKSPACE_KEY_MAX_LENGTH = 512;

const MAX_DOC_DEPTH = 64;

export interface StashDocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: StashDocNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

function wellFormedJsonValue(value: unknown, depth = 0): boolean {
  if (depth > MAX_DOC_DEPTH) return false;
  if (typeof value === "string") return isWellFormedText(value);
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return typeof value !== "number" || Number.isFinite(value);
  }
  if (Array.isArray(value)) return value.every((item) => wellFormedJsonValue(item, depth + 1));
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!isWellFormedText(k) || !wellFormedJsonValue(v, depth + 1)) return false;
    }
    return true;
  }
  return false;
}

export function isValidStashDocNode(value: unknown, depth = 0): value is StashDocNode {
  if (depth > MAX_DOC_DEPTH || typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const node = value as Record<string, unknown>;
  if (typeof node.type !== "string" || node.type === "" || !isWellFormedText(node.type)) return false;
  if (node.text !== undefined && (typeof node.text !== "string" || !isWellFormedText(node.text))) return false;
  if (node.attrs !== undefined) {
    if (typeof node.attrs !== "object" || node.attrs === null || Array.isArray(node.attrs)) return false;
    if (!wellFormedJsonValue(node.attrs, depth + 1)) return false;
  }
  if (node.content !== undefined) {
    if (!Array.isArray(node.content)) return false;
    for (const child of node.content) {
      if (!isValidStashDocNode(child, depth + 1)) return false;
    }
  }
  if (node.marks !== undefined) {
    if (!Array.isArray(node.marks)) return false;
    for (const mark of node.marks) {
      if (typeof mark !== "object" || mark === null || Array.isArray(mark)) return false;
      const m = mark as Record<string, unknown>;
      if (typeof m.type !== "string" || m.type === "" || !isWellFormedText(m.type)) return false;
      if (m.attrs !== undefined) {
        if (typeof m.attrs !== "object" || m.attrs === null || Array.isArray(m.attrs)) return false;
        if (!wellFormedJsonValue(m.attrs, depth + 1)) return false;
      }
    }
  }
  return true;
}

/** Whether a stashed editor document holds any visible text or inline tag. */
export function stashDocHasVisibleContent(node: StashDocNode): boolean {
  if (node.type === "tag") return typeof node.attrs?.text === "string" && node.attrs.text.trim() !== "";
  if (node.type === "text") return (node.text ?? "").trim() !== "";
  return (node.content ?? []).some(stashDocHasVisibleContent);
}

/** Serialized UTF-8 byte length of a stashed composer document. */
export function stashDocByteLength(doc: { source: boolean; json: unknown }): number {
  return utf8ByteLength(JSON.stringify(doc));
}

export const StashSource = z.strictObject({
  kind: z.enum(["thread", "side", "home"]),
  threadId: Id.nullable(),
  projectId: Id.nullable(),
  /** Snapshot of the source conversation or project title at stash time (empty for untitled/home). */
  title: text().max(STASH_SOURCE_TITLE_MAX_LENGTH),
  /** Workspace scope key where inline skill tags were authored, used to verify weak skills across workspaces. */
  workspaceKey: text().max(STASH_WORKSPACE_KEY_MAX_LENGTH).nullable().optional(),
});
export type StashSource = z.infer<typeof StashSource>;

export const StashDoc = z
  .strictObject({
    source: z.boolean(),
    json: z.custom<StashDocNode>(
      (value) => isValidStashDocNode(value) && value.type === "doc",
      "must be a valid composer document root",
    ),
  })
  .refine(
    (doc) => stashDocByteLength(doc) <= STASH_DOC_MAX_BYTES,
    `stash document exceeds ${STASH_DOC_MAX_BYTES} bytes`,
  );
export type StashDoc = z.infer<typeof StashDoc>;

/** One stashed composer snapshot shared across sessions, side chats, and Home in the same environment. */
export const ComposerStash = z.strictObject({
  id: Id,
  doc: StashDoc,
  text: MessageBody,
  resources: MessageResources,
  source: StashSource,
  createdAt: Timestamp,
});
export type ComposerStash = z.infer<typeof ComposerStash>;
