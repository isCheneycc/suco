// Tiered bounded slot retention for right-panel workbench views, built on `slotPool.ts`:
// - Side chat / child sessions: retain at most 1 hidden hot conversation for 60s.
// - Heavy diff / source code viewers (`changes`, diff/source `file`/`external`): brief 8s grace buffer (max 1 hidden).
// - PDF / WebView / image viewers, markdown/preview files, folder, delegations list: unmount immediately on hide
//   (they restore from lightweight cached metadata, scroll offsets, or page positions).
import { resourceName } from "@suco/protocol/client";
import { conversationId, type Tab } from "./workbench.ts";
import {
  hasHiddenBusySlot,
  nextSlotExpiryAt,
  updateSlotPool,
  type SlotEntry,
  type SlotPoolPolicy,
  type SlotPoolState,
  type SlotRetentionDecision,
} from "./slotPool.ts";
import type { WorkbenchResolvedKind } from "./workbenchMediaState.ts";

/** Maximum physical native slots: 1 active + at most 1 hot hidden conversation + at most 1 grace heavy viewer. */
export const WORKBENCH_SLOTS = 3;
export const WORKBENCH_CONVERSATION_IDLE_MS = 60_000;
export const WORKBENCH_HEAVY_GRACE_MS = 8_000;

export const SHARED_FILE_SLOT = "workspace-file";
export const SHARED_DELEGATIONS_SLOT = "delegations";
export const SHARED_CHANGES_SLOT = "changes";

export type WorkbenchRetentionClass = "conversation" | "grace-heavy" | "unmount";

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx"]);
const MEDIA_OR_WEB_EXTENSIONS = new Set([
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "heic",
  "avif",
  "html",
  "htm",
]);

function lowerExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function isMediaOrWebPreviewTab(tab: Tab, resolvedKind?: WorkbenchResolvedKind): boolean {
  if (resolvedKind === "media") return true;
  if (tab.kind === "pdf" || tab.kind === "image") return true;
  if (tab.kind === "file") {
    const mime = tab.key.resource.mime.toLowerCase();
    if (mime === "application/pdf" || mime.startsWith("image/") || mime === "text/html") return true;
    const ext = lowerExtension(resourceName(tab.key.resource));
    if (MEDIA_OR_WEB_EXTENSIONS.has(ext)) return true;
  }
  if (tab.kind === "external") {
    const ext = lowerExtension(tab.name);
    if (MEDIA_OR_WEB_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

function isMarkdownPreviewTab(tab: Tab): boolean {
  if (tab.kind !== "file" && tab.kind !== "external") return false;
  const effectiveMode = tab.manualMode ?? (tab.kind === "file" ? tab.mode : undefined);
  if (effectiveMode === "source" || effectiveMode === "diff") return false;
  const name = tab.kind === "external" ? tab.name : resourceName(tab.key.resource);
  const ext = lowerExtension(name);
  if (MARKDOWN_EXTENSIONS.has(ext)) return true;
  if (tab.kind === "file" && tab.key.resource.mime.toLowerCase().includes("markdown")) return true;
  return false;
}

/** Classifies a workbench tab into its hidden-slot retention tier (pure, testable policy). */
export function workbenchTabRetentionClass(tab: Tab, resolvedKind?: WorkbenchResolvedKind): WorkbenchRetentionClass {
  if (tab.kind === "side" || tab.kind === "child") return "conversation";
  if (tab.kind === "delegations") return tab.inspectedChildId !== null ? "conversation" : "unmount";
  if (tab.kind === "folder") return "unmount";
  if (isMediaOrWebPreviewTab(tab, resolvedKind)) return "unmount";
  if (tab.kind === "changes") return "grace-heavy";
  if (isMarkdownPreviewTab(tab)) return "unmount";
  // Code source editors and file diff viewers get a short grace period to avoid remount stutter on accidental switch.
  return "grace-heavy";
}

export function workbenchTabRetention(
  tab: Tab,
  resolvedKind?: WorkbenchResolvedKind,
  idleScale = 1,
): SlotRetentionDecision {
  const scale = Number.isFinite(idleScale) ? Math.max(0, idleScale) : 1;
  switch (workbenchTabRetentionClass(tab, resolvedKind)) {
    case "conversation":
      return {
        retain: true,
        idleMs: Math.max(0, Math.round(WORKBENCH_CONVERSATION_IDLE_MS * scale)),
        bucket: "conversation",
        bucketMaxHidden: 1,
      };
    case "grace-heavy":
      return {
        retain: true,
        idleMs: Math.max(0, Math.round(WORKBENCH_HEAVY_GRACE_MS * scale)),
        bucket: "grace-heavy",
        bucketMaxHidden: 1,
      };
    case "unmount":
      return { retain: false };
  }
}

export function workbenchSlotKey(ownerId: string, tab: Tab): string {
  if (
    tab.kind === "file" &&
    !tab.liveRevision &&
    tab.key.resource.kind === "workspace_file" &&
    !tab.key.resource.digest
  ) {
    return SHARED_FILE_SLOT;
  }
  if (tab.kind === "delegations" && tab.inspectedChildId === null) return SHARED_DELEGATIONS_SLOT;
  if (tab.kind === "changes") return SHARED_CHANGES_SLOT;
  return JSON.stringify([
    ownerId,
    tab.id,
    conversationId(tab),
    tab.sourceThreadId,
    "key" in tab ? tab.line : null,
    "key" in tab ? tab.mode : null,
    "liveRevision" in tab ? (tab.liveRevision ?? null) : null,
    "key" in tab && tab.key.resource.kind === "artifact_revision" ? tab.key.resource.revisionId : null,
  ]);
}

export function isSharedWorkbenchSlot(slotKey: string): boolean {
  return slotKey === SHARED_FILE_SLOT || slotKey === SHARED_DELEGATIONS_SLOT || slotKey === SHARED_CHANGES_SLOT;
}

export interface WorkbenchSlot {
  readonly slotKey: string;
  readonly ownerId: string;
  readonly tab: Tab;
  readonly epoch: number;
  readonly hiddenSince: number | null;
}

export interface WorkbenchSlots {
  readonly capacity: number;
  readonly active: number;
  readonly slots: readonly (WorkbenchSlot | null)[];
  /** Native slot indices ordered from least-recently-used to most-recently-used. */
  readonly order: readonly number[];
}

export const EMPTY_WORKBENCH_SLOTS: WorkbenchSlots = {
  capacity: WORKBENCH_SLOTS,
  active: -1,
  slots: Array.from({ length: WORKBENCH_SLOTS }, () => null),
  order: [],
};

interface WorkbenchValue {
  readonly ownerId: string;
  readonly tab: Tab;
}

function toPoolState(state: WorkbenchSlots | undefined): SlotPoolState<WorkbenchValue> | undefined {
  if (!state) return undefined;
  return {
    capacity: state.capacity,
    active: state.active,
    order: state.order,
    slots: state.slots.map((slot) =>
      slot
        ? {
            key: slot.slotKey,
            value: { ownerId: slot.ownerId, tab: slot.tab },
            epoch: slot.epoch,
            hiddenSince: slot.hiddenSince,
          }
        : null,
    ),
  };
}

function toWorkbenchSlot(entry: SlotEntry<WorkbenchValue>): WorkbenchSlot {
  return {
    slotKey: entry.key,
    ownerId: entry.value.ownerId,
    tab: entry.value.tab,
    epoch: entry.epoch,
    hiddenSince: entry.hiddenSince,
  };
}

export interface WorkbenchSlotOptions {
  readonly now?: number;
  readonly capacity?: number;
  /** Optional multiplier applied to hidden-slot idle TTLs (e.g. `slotIdleScaleForPressure`). */
  readonly idleScale?: number;
  readonly isBusy?: (slot: WorkbenchSlot) => boolean;
  /** Optional DIP lookup returning runtime-resolved viewer kind keyed by `(ownerId, tab)` resource identity. */
  readonly resolvedKind?: (ownerId: string, tab: Tab) => WorkbenchResolvedKind | undefined;
  /** Soft eviction predicate (e.g. invalidated conversation history); respects `isBusy` unlike `isResident`. */
  readonly retainSlot?: (slot: WorkbenchSlot) => boolean;
  /** Keep busy slots alive via temporary overflow rather than evicting an in-flight side composer. */
  readonly allowBusyOverflow?: boolean;
}

/**
 * Updates the tiered workbench slot pool for the current `active` tab (`null` when no tab is shown).
 * - Preserves stable native slot indices for hits.
 * - Immediately unmounts closed/foreign/stale tabs and `unmount`-tier views (PDF/WebView/image/markdown/folder).
 * - Keeps at most 1 hidden hot conversation (60s TTL) and 1 grace heavy viewer (8s TTL).
 */
export function updateWorkbenchSlots(
  previous: WorkbenchSlots | undefined,
  active: { ownerId: string; tab: Tab } | null,
  epoch: number,
  isResident: (slot: WorkbenchSlot) => boolean,
  options: WorkbenchSlotOptions = {},
): WorkbenchSlots {
  const capacity = Math.max(1, Math.floor(options.capacity ?? WORKBENCH_SLOTS));
  const now = options.now ?? Date.now();
  const { isBusy, resolvedKind, retainSlot, allowBusyOverflow, idleScale = 1 } = options;

  const policy: SlotPoolPolicy<WorkbenchValue> = {
    capacity,
    isResident: (entry) => isResident(toWorkbenchSlot(entry)),
    retention: (entry) => {
      const slot = toWorkbenchSlot(entry);
      if (retainSlot && !retainSlot(slot)) return { retain: false };
      return workbenchTabRetention(entry.value.tab, resolvedKind?.(entry.value.ownerId, entry.value.tab), idleScale);
    },
    ...(isBusy ? { isBusy: (entry) => isBusy(toWorkbenchSlot(entry)) } : {}),
    ...(allowBusyOverflow ? { allowBusyOverflow: true } : {}),
    sameValue: (a, b) => a.ownerId === b.ownerId && a.tab === b.tab,
  };

  const next = updateSlotPool(
    toPoolState(previous),
    active ? { key: workbenchSlotKey(active.ownerId, active.tab), value: active } : null,
    epoch,
    now,
    policy,
  );

  const slots: (WorkbenchSlot | null)[] = next.slots.map((entry, idx) => {
    if (!entry) return null;
    const prev = previous?.slots[idx];
    if (
      prev &&
      prev.slotKey === entry.key &&
      prev.ownerId === entry.value.ownerId &&
      prev.tab === entry.value.tab &&
      prev.epoch === entry.epoch &&
      prev.hiddenSince === entry.hiddenSince
    ) {
      return prev;
    }
    return toWorkbenchSlot(entry);
  });

  if (
    previous !== undefined &&
    previous.capacity === next.capacity &&
    previous.active === next.active &&
    previous.slots.length === slots.length &&
    slots.every((s, i) => s === previous.slots[i]) &&
    previous.order.length === next.order.length &&
    previous.order.every((idx, i) => idx === next.order[i])
  ) {
    return previous;
  }

  return { capacity: next.capacity, active: next.active, slots, order: next.order };
}

/** Earliest timestamp (ms) when a hidden, non-busy workbench slot expires, or `null` if none. */
export function nextWorkbenchSlotExpiryAt(
  state: WorkbenchSlots | null | undefined,
  options: Pick<WorkbenchSlotOptions, "isBusy" | "resolvedKind" | "retainSlot" | "idleScale"> = {},
): number | null {
  if (!state) return null;
  const { isBusy, resolvedKind, retainSlot, idleScale = 1 } = options;
  return nextSlotExpiryAt(toPoolState(state), {
    retention: (entry) => {
      const slot = toWorkbenchSlot(entry);
      if (retainSlot && !retainSlot(slot)) return { retain: false };
      return workbenchTabRetention(entry.value.tab, resolvedKind?.(entry.value.ownerId, entry.value.tab), idleScale);
    },
    ...(isBusy ? { isBusy: (entry) => isBusy(toWorkbenchSlot(entry)) } : {}),
  });
}

/** Returns `true` when at least one hidden workbench slot is currently pinned by `isBusy`. */
export function hasHiddenBusyWorkbenchSlot(
  state: WorkbenchSlots | null | undefined,
  isBusy: (slot: WorkbenchSlot) => boolean,
): boolean {
  return hasHiddenBusySlot(toPoolState(state ?? undefined), {
    isBusy: (entry) => isBusy(toWorkbenchSlot(entry)),
  });
}
