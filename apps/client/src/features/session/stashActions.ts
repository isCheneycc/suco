// Host-backed actions for the shared cross-session composer stash: create, pop, delete (with Undo), restore.
// Pop applies synchronously to the active composer BEFORE deleting on the Host so a lost/failed delete never
// discards the user's content, and failed applies or capacity overflows never delete or truncate.
import { randomUUID } from "crypto";
import {
  type ComposerStash,
  MESSAGE_MAX_ATTACHMENTS,
  MESSAGE_MAX_LENGTH,
  type ResourceRef,
  STASH_DOC_MAX_BYTES,
  stashDocByteLength,
  type StashDoc,
  type StashSource,
} from "@suco/protocol/client";
import { t } from "../../platform/i18n.ts";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { executePopComposerStash } from "../../stores/composerStash.ts";
import { deviceCache } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { attachmentSlotCount } from "./ComposerAttachments.tsx";

const inFlightStashes = new Set<string>();

deviceCache.onClear(() => {
  inFlightStashes.clear();
});

const isStashNotFound = (error: unknown): boolean =>
  error instanceof RequestError && error.reason === "stash_not_found";

export async function saveComposerStash(input: {
  doc: StashDoc;
  text: string;
  resources: readonly ResourceRef[];
  source: StashSource;
}): Promise<{ ok: true; stashId: string } | { ok: false }> {
  if (input.text.length > MESSAGE_MAX_LENGTH || stashDocByteLength(input.doc) > STASH_DOC_MAX_BYTES) {
    showToast(t("stash.tooLarge"), { tone: "error" });
    return { ok: false };
  }
  const stashId = randomUUID();
  try {
    await connection.dispatch({
      type: "stash.create",
      stashId,
      doc: input.doc,
      text: input.text,
      resources: [...input.resources],
      source: input.source,
    });
    return { ok: true, stashId };
  } catch (error) {
    showToast(t("stash.saveFailed", { error: describeFailure(error) }), { tone: "error" });
    return { ok: false };
  }
}

export async function restoreComposerStash(stash: ComposerStash): Promise<boolean> {
  if (inFlightStashes.has(stash.id)) return false;
  inFlightStashes.add(stash.id);
  try {
    await connection.dispatch({ type: "stash.restore", stash });
    return true;
  } catch (error) {
    showToast(t("stash.restoreFailed", { error: describeFailure(error) }), { tone: "error" });
    return false;
  } finally {
    inFlightStashes.delete(stash.id);
  }
}

/**
 * Pops `stash` into the active composer identified by `composerKey`:
 * 1. Deduplicates clicks on the same stash and checks exact attachment capacity up front (no truncation).
 * 2. Synchronously appends doc + attachments into the active composer; aborts without deleting if unavailable or failed.
 * 3. Sends `stash.delete` only after apply succeeds; if delete fails or times out, keeps the appended input intact.
 */
export async function popComposerStash(
  stash: ComposerStash,
  opts: {
    composerKey: unknown;
    applyToActiveComposer: (stash: ComposerStash) => boolean;
    shouldWarnCrossWorkspaceFiles?: (stash: ComposerStash) => boolean;
  },
): Promise<boolean> {
  const current = deviceCache.capture();
  const result = await executePopComposerStash(stash, {
    inFlight: inFlightStashes,
    currentAttachmentCount: () => attachmentSlotCount(opts.composerKey),
    applyToActiveComposer: opts.applyToActiveComposer,
    deleteStash: async (stashId) => {
      await connection.dispatch({ type: "stash.delete", stashId });
    },
    isNotFoundError: isStashNotFound,
  });
  if (!current()) return false;
  switch (result.status) {
    case "busy":
      return false;
    case "capacity_exceeded":
      showToast(t("attachments.maxCount", { count: MESSAGE_MAX_ATTACHMENTS }), { tone: "error" });
      return false;
    case "apply_failed":
      if (result.error !== undefined) {
        showToast(t("stash.popFailed", { error: describeFailure(result.error) }), { tone: "error" });
      }
      return false;
    case "applied_delete_failed":
      showToast(t("stash.popDeleteFailed", { error: describeFailure(result.error) }), { tone: "error" });
      return false;
    case "popped":
      if (opts.shouldWarnCrossWorkspaceFiles?.(stash)) {
        showToast(t("stash.crossWorkspaceFilesHint"));
      }
      return true;
  }
}

export async function deleteComposerStash(stash: ComposerStash): Promise<boolean> {
  if (inFlightStashes.has(stash.id)) return false;
  const current = deviceCache.capture();
  inFlightStashes.add(stash.id);
  try {
    await connection.dispatch({ type: "stash.delete", stashId: stash.id });
  } catch (error) {
    if (!isStashNotFound(error)) {
      showToast(t("stash.deleteFailed", { error: describeFailure(error) }), { tone: "error" });
    }
    return false;
  } finally {
    inFlightStashes.delete(stash.id);
  }
  if (current()) {
    showToast(t("stash.deleted"), {
      action: {
        label: t("threads.undo"),
        run: () => void restoreComposerStash(stash),
      },
    });
  }
  return true;
}
