// Bounded LRU slot retention for right-panel workbench views: keeps hot tabs (side chat, child sessions,
// workspace files, changes, delegations) mounted across tab switches at stable native indices while pruning
// closed tabs, foreign conversation tabs, and deleted threads immediately.
import { conversationId, type Tab } from "./workbench.ts";

export const WORKBENCH_SLOTS = 3;

export const SHARED_FILE_SLOT = "workspace-file";
export const SHARED_DELEGATIONS_SLOT = "delegations";
export const SHARED_CHANGES_SLOT = "changes";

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
}

export interface WorkbenchSlots {
  readonly active: number;
  readonly slots: readonly (WorkbenchSlot | null)[];
  /** Native slot indices ordered from least-recently-used to most-recently-used. */
  readonly order: readonly number[];
}

export const EMPTY_WORKBENCH_SLOTS: WorkbenchSlots = {
  active: -1,
  slots: [null, null, null],
  order: [],
};

/**
 * Updates the 3-slot workbench view pool for the current `active` tab (`null` when no tab is shown).
 * - Existing matching `slotKey` updates `{ ownerId, tab }` in place at its native slot index without remounting.
 * - Non-resident slots (closed tabs, stale epoch, foreign owner conversation tabs, deleted targets) are cleared.
 * - Misses take the first empty slot, or evict the least-recently-used slot.
 */
export function updateWorkbenchSlots(
  previous: WorkbenchSlots | undefined,
  active: { ownerId: string; tab: Tab } | null,
  epoch: number,
  isResident: (slot: WorkbenchSlot) => boolean,
): WorkbenchSlots {
  const prev = previous ?? EMPTY_WORKBENCH_SLOTS;
  const slots: (WorkbenchSlot | null)[] = [null, null, null];
  const activeKey = active ? workbenchSlotKey(active.ownerId, active.tab) : null;

  let hit = -1;
  for (let i = 0; i < WORKBENCH_SLOTS; i++) {
    const slot = prev.slots[i] ?? null;
    if (!slot || slot.epoch !== epoch) continue;
    if (active && slot.slotKey === activeKey) {
      hit = i;
      slots[i] =
        slot.ownerId === active.ownerId && slot.tab === active.tab
          ? slot
          : { slotKey: activeKey, ownerId: active.ownerId, tab: active.tab, epoch };
    } else if (isResident(slot)) {
      slots[i] = slot;
    }
  }

  const order = prev.order.filter((index) => slots[index] !== null);
  let nextActive = hit;
  if (active && activeKey !== null && hit < 0) {
    let target = slots.findIndex((slot) => slot === null);
    if (target < 0) {
      target = order[0] ?? 0;
    }
    slots[target] = { slotKey: activeKey, ownerId: active.ownerId, tab: active.tab, epoch };
    nextActive = target;
  }

  const nextOrder = nextActive >= 0 ? [...order.filter((index) => index !== nextActive), nextActive] : order;

  if (
    previous !== undefined &&
    nextActive === prev.active &&
    slots.every((slot, i) => slot === prev.slots[i]) &&
    nextOrder.length === prev.order.length &&
    nextOrder.every((index, i) => index === prev.order[i])
  ) {
    return prev;
  }

  return { active: nextActive, slots, order: nextOrder };
}
