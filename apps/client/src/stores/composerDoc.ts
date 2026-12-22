// Shared pure composer document operations: view conversion (formatted <-> source), merging/appending,
// and inline tag sanitization/workspace-provenance preservation across stashes and drafts.
// Pure (no NSH imports) so node:test covers every mode conversion and cross-workspace tag invariant.
import {
  type DocNode,
  formattedDoc,
  hasVisibleContent,
  holes,
  type MarkdownCodec,
  sourceDoc,
  TAG_NODE,
  textHoles,
} from "./composerText.ts";

/** A composer's document and which editor mode wrote it (`source`: Markdown source vs formatted rich text). */
export interface ComposerDoc {
  source: boolean;
  json: DocNode;
}

export const isComposerDoc = (value: unknown): value is ComposerDoc =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as ComposerDoc).source === "boolean" &&
  typeof (value as ComposerDoc).json === "object" &&
  (value as ComposerDoc).json !== null;

/** Converts `doc` into the representation expected by a composer currently showing `source` mode. */
export function inView(doc: ComposerDoc, source: boolean, codec: MarkdownCodec): DocNode {
  if (doc.source === source) return doc.json;
  return source ? sourceDoc(holes(doc.json, codec)) : formattedDoc(holes(doc.json), codec);
}

/** Converts plain Markdown `text` into the representation expected by a composer showing `source` mode. */
export function textInView(text: string, source: boolean, codec: MarkdownCodec): DocNode {
  return source ? sourceDoc(textHoles(text)) : formattedDoc(textHoles(text), codec);
}

/**
 * Appends `incoming` (converted to `targetSource` mode if needed) to the end of `target`:
 * - Pure-attachment / empty `incoming`: preserves `target` untouched.
 * - Empty `target`: returns converted `incoming` directly without a blank leading paragraph.
 * - Both non-empty: appends `incoming`'s top-level blocks after `target`'s blocks.
 */
export function appendComposerDoc(
  target: DocNode | null,
  incoming: ComposerDoc,
  targetSource: boolean,
  codec: MarkdownCodec,
): DocNode {
  const converted = inView(incoming, targetSource, codec);
  if (!hasVisibleContent(converted)) {
    return target ?? { type: "doc", content: [{ type: "paragraph" }] };
  }
  if (!target || !hasVisibleContent(target)) {
    return converted;
  }
  return {
    type: "doc",
    content: [...(target.content ?? []), ...(converted.content ?? [])],
  };
}

function mapTagAttrs(doc: DocNode, transform: (attrs: Record<string, unknown>) => Record<string, unknown>): DocNode {
  if (doc.type === TAG_NODE && doc.attrs) {
    return { ...doc, attrs: transform(doc.attrs) };
  }
  if (!doc.content) return doc;
  let changed = false;
  const content = doc.content.map((child) => {
    const next = mapTagAttrs(child, transform);
    if (next !== child) changed = true;
    return next;
  });
  return changed ? { ...doc, content } : doc;
}

/** Whether `doc` contains at least one inline `@file` tag. */
export function hasFileTags(doc: DocNode): boolean {
  if (doc.type === TAG_NODE && doc.attrs?.kind === "file") return true;
  return (doc.content ?? []).some(hasFileTags);
}

/**
 * Prepares a composer document for durable stashing:
 * - Drops ephemeral per-session `clipboardRef` tokens.
 * - Stamps each `skill` tag with its authoring `skillWorkspace` when absent so cross-workspace weak-skill
 *   reconciliation stays accurate even after restarts.
 */
export function prepareDocForStash(doc: DocNode, workspaceKey: string | null): DocNode {
  return mapTagAttrs(doc, (attrs) => {
    const { clipboardRef: _dropped, ...rest } = attrs;
    if (rest.kind === "skill" && typeof rest.skillWorkspace !== "string") {
      return { ...rest, skillWorkspace: workspaceKey ?? "" };
    }
    return rest;
  });
}

/**
 * Prepares a stashed document before inserting into a target composer:
 * - Drops any stale `clipboardRef` (target `tagClipboard.bind` assigns a fresh one).
 * - Ensures every `skill` tag carries a non-null `skillWorkspace` provenance (preserving its original workspace
 *   or falling back to `sourceWorkspaceKey ?? ""`) so weak/identity-less skills cannot silently match a different
 *   target workspace.
 * - Marks `model` tags as `restored: true` so popping a stash never unexpectedly hijacks one-turn routing unless
 *   the user explicitly locks it in the target composer.
 */
export function prepareDocForPop(doc: DocNode, sourceWorkspaceKey: string | null): DocNode {
  return mapTagAttrs(doc, (attrs) => {
    const { clipboardRef: _dropped, ...rest } = attrs;
    if (rest.kind === "skill") {
      return {
        ...rest,
        skillWorkspace: typeof rest.skillWorkspace === "string" ? rest.skillWorkspace : (sourceWorkspaceKey ?? ""),
        pastedSkill: true,
      };
    }
    if (rest.kind === "model") {
      return { ...rest, restored: true };
    }
    return rest;
  });
}
