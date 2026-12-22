// Pure presentation & domain helpers for the shared cross-session composer stash.
// Pure (no NSH imports) so node:test covers ordering, preview formatting, source labels, pop execution order,
// cross-workspace @file checks, and attachment limits.
import {
  type ComposerStash,
  cutText,
  MESSAGE_MAX_ATTACHMENTS,
  type Project,
  resourceName,
  type ResourceRef,
  shownText,
  type StashSource,
  STASH_SOURCE_TITLE_MAX_LENGTH,
  type Thread,
} from "@suco/protocol/client";
import { hasFileTags } from "../features/session/composerDoc.ts";
import type { DocNode } from "../features/session/composerText.ts";
import { tr, trPlural } from "./i18n.ts";
import { untitledSession } from "./sidebarModel.ts";

const PREVIEW_MAX_CHARS = 180;

const isImageRef = (ref: ResourceRef): boolean =>
  ref.kind === "user_input" ? ref.mediaKind === "image" : ref.mime.startsWith("image/");

/** Returns stashes ordered newest first (`createdAt DESC`, tie-broken deterministically by `id DESC`). */
export function orderedStashes(stashes: ReadonlyMap<string, ComposerStash>): ComposerStash[] {
  return [...stashes.values()].toSorted((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
}

/** Counts total, image, and non-image file attachments carried by a stash entry. */
export function stashAttachmentCounts(resources: readonly ResourceRef[]): {
  total: number;
  images: number;
  files: number;
} {
  let images = 0;
  for (const ref of resources) {
    if (isImageRef(ref)) images += 1;
  }
  return { total: resources.length, images, files: resources.length - images };
}

/** Whether popping `incomingCount` stashed attachments fits alongside `currentCount` attachments in the target composer. */
export function canPopStashAttachments(
  currentCount: number,
  incomingCount: number,
  maxAttachments = MESSAGE_MAX_ATTACHMENTS,
): boolean {
  return currentCount + incomingCount <= maxAttachments;
}

/** Single-line summary for a stash row: visible text (without internal markers), or attachment fallback for attachment-only stashes. */
export function stashPreviewText(stash: Pick<ComposerStash, "text" | "resources">): string {
  const cleaned = shownText(stash.text).replace(/\s+/g, " ").trim();
  if (cleaned !== "") return cutText(cleaned, PREVIEW_MAX_CHARS, "…");
  const { total, images, files } = stashAttachmentCounts(stash.resources);
  if (total === 1) return resourceName(stash.resources[0]!);
  if (total > 1) {
    if (images === total) return trPlural("stash.previewImages.one", "stash.previewImages.other", images);
    if (files === total) return trPlural("stash.previewFiles.one", "stash.previewFiles.other", files);
    return trPlural("stash.previewAttachments.one", "stash.previewAttachments.other", total);
  }
  return tr("stash.previewEmpty");
}

/** Localized source label for a stash entry, resolving live thread/project titles when still present. */
export function stashSourceLabel(
  source: StashSource,
  threads: ReadonlyMap<string, Pick<Thread, "id" | "title" | "parentThreadId">>,
  projects: ReadonlyMap<string, Pick<Project, "id" | "name">>,
): string {
  if (source.kind === "home") {
    const projectName = (source.projectId ? projects.get(source.projectId)?.name : null) || source.title.trim();
    return projectName ? tr("stash.sourceHomeProject", { project: projectName }) : tr("stash.sourceHome");
  }
  if (source.kind === "side") {
    const side = source.threadId ? threads.get(source.threadId) : undefined;
    const owner = side?.parentThreadId ? threads.get(side.parentThreadId) : undefined;
    const title = (owner?.title || side?.title || source.title).trim();
    return title ? tr("stash.sourceSideNamed", { title }) : tr("stash.sourceSide");
  }
  const liveTitle = source.threadId ? threads.get(source.threadId)?.title : undefined;
  return (liveTitle || source.title).trim() || untitledSession();
}

/** Captures source metadata for a new stash entry from the active composer context. */
export function buildStashSource(input: {
  thread: Pick<Thread, "id" | "origin" | "title" | "projectId" | "parentThreadId"> | null;
  ownerThread?: Pick<Thread, "title"> | null;
  project?: Pick<Project, "id" | "name"> | null;
  workspaceKey: string | null;
}): StashSource {
  if (!input.thread) {
    return {
      kind: "home",
      threadId: null,
      projectId: input.project?.id ?? null,
      title: cutText((input.project?.name ?? "").trim(), STASH_SOURCE_TITLE_MAX_LENGTH),
      workspaceKey: input.workspaceKey,
    };
  }
  const isSide = input.thread.origin === "side";
  const rawTitle = isSide ? input.ownerThread?.title || input.thread.title : input.thread.title;
  return {
    kind: isSide ? "side" : "thread",
    threadId: input.thread.id,
    projectId: input.thread.projectId,
    title: cutText(rawTitle.trim(), STASH_SOURCE_TITLE_MAX_LENGTH),
    workspaceKey: input.workspaceKey,
  };
}

/** Extracts a thread's `workspaceId` from its recorded `workspaceKey` (`thread:<id>:<workspaceId>:<projectId>`). */
function parseThreadWorkspaceId(workspaceKey: string | null | undefined): string | null {
  if (!workspaceKey || !workspaceKey.startsWith("thread:")) return null;
  const parts = workspaceKey.split(":");
  const ws = parts[2];
  return ws && ws.length > 0 ? ws : null;
}

/**
 * Whether popping `doc` from `source` into `target` should show a non-blocking reminder to check `@file` paths:
 * - Only when `doc` actually carries inline `@file` tags.
 * - True when the project differs or the resolved workspace IDs are explicitly different (e.g. worktree vs main
 *   checkout, or two separate scratch sessions).
 * - False for two different sessions sharing the same workspace (or a session and its side chat / Home default).
 */
export function shouldWarnCrossWorkspaceFiles(
  source: StashSource,
  target: { projectId: string | null; workspaceId: string | null },
  doc: DocNode,
  lookup?: {
    threads?: ReadonlyMap<string, Pick<Thread, "workspaceId">>;
    projects?: ReadonlyMap<string, Pick<Project, "defaultWorkspaceId">>;
  },
): boolean {
  if (!hasFileTags(doc)) return false;
  if (source.projectId !== target.projectId) return true;
  const threadWorkspace = source.threadId ? lookup?.threads?.get(source.threadId)?.workspaceId : undefined;
  const projectWorkspace =
    source.kind === "home" && source.projectId
      ? lookup?.projects?.get(source.projectId)?.defaultWorkspaceId
      : undefined;
  const sourceWorkspaceId = threadWorkspace ?? parseThreadWorkspaceId(source.workspaceKey) ?? projectWorkspace ?? null;
  return sourceWorkspaceId !== null && target.workspaceId !== null && sourceWorkspaceId !== target.workspaceId;
}

export type PopStashResult =
  | { status: "busy" }
  | { status: "capacity_exceeded" }
  | { status: "apply_failed"; error?: unknown }
  | { status: "applied_delete_failed"; error: unknown }
  | { status: "popped" };

/**
 * Production pop sequence (shared by `stashActions.ts` and unit tests):
 * 1. Deduplicates concurrent clicks per `stash.id`.
 * 2. Checks attachment capacity without truncation before touching the composer or Host.
 * 3. Synchronously applies doc + attachments to the active composer; never deletes on failure or missing target.
 * 4. Dispatches `stash.delete` only after apply succeeds; if delete fails/times out, preserves the appended input.
 */
export async function executePopComposerStash(
  stash: ComposerStash,
  deps: {
    inFlight: Set<string>;
    currentAttachmentCount: () => number;
    maxAttachments?: number;
    applyToActiveComposer: (stash: ComposerStash) => boolean;
    deleteStash: (stashId: string) => Promise<void>;
    isNotFoundError?: (error: unknown) => boolean;
  },
): Promise<PopStashResult> {
  if (deps.inFlight.has(stash.id)) return { status: "busy" };
  const max = deps.maxAttachments ?? MESSAGE_MAX_ATTACHMENTS;
  if (!canPopStashAttachments(deps.currentAttachmentCount(), stash.resources.length, max)) {
    return { status: "capacity_exceeded" };
  }
  deps.inFlight.add(stash.id);
  let applied = false;
  try {
    applied = deps.applyToActiveComposer(stash);
    if (!applied) return { status: "apply_failed" };
    await deps.deleteStash(stash.id);
    return { status: "popped" };
  } catch (error) {
    if (!applied) return { status: "apply_failed", error };
    if (deps.isNotFoundError?.(error)) return { status: "popped" };
    return { status: "applied_delete_failed", error };
  } finally {
    deps.inFlight.delete(stash.id);
  }
}
