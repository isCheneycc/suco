import type { MemoryPressureLevel } from "./memoryGovernor.ts";
import {
  hasHiddenBusySlot,
  nextSlotExpiryAt,
  updateSlotPool,
  type SlotEntry,
  type SlotPoolPolicy,
  type SlotPoolState,
  type SlotRetentionDecision,
} from "./slotPool.ts";

// The sidebar may show a confirmed press for one frame before a costly mount. A frame already
// dequeued by the host must still yield to a newer press or another navigation.
export function deferredSwitch(schedule: (run: () => void) => () => void, select: (threadId: string | null) => void) {
  let stop: (() => void) | undefined;
  let generation = 0;
  function cancel() {
    if (!stop) return;
    generation++;
    stop();
    stop = undefined;
    select(null);
  }
  function defer(id: string, open: () => void) {
    cancel();
    const mine = ++generation;
    select(id);
    stop = schedule(() => {
      if (mine !== generation) return;
      cancel();
      open();
    });
  }
  return { cancel, defer };
}

export interface ThreadSlotIdentity {
  readonly id: string;
  readonly createdAt: number;
}

export interface MainSlot extends ThreadSlotIdentity {
  readonly epoch: number;
  readonly hiddenSince: number | null;
}

/** Active main conversation + up to 5 warm background conversations (pressure-capped via `mainListRetentionPolicy`). */
export const MAIN_LIST_SLOTS = 6;

/** Decoupled from `MAIN_LIST_SLOTS`: active main editor + 1 warm background editor (preserves per-thread undo/IME). */
export const MAIN_EDITOR_SLOTS = 2;

/** Default idle timeout (ms) before an inactive editor/fallback main slot is unmounted (60s). */
export const MAIN_SLOT_IDLE_MS = 60_000;

export interface MainListRetentionPolicy {
  readonly maxHidden: number;
  readonly idleMs: number;
}

/**
 * Pressure-adaptive retention policy for main message list slots (total mounted = 1 active + hidden: 6 -> 4 -> 2).
 * Enforced via `slotPool` `bucketMaxHidden` while keeping physical `capacity` fixed at `MAIN_LIST_SLOTS` so surviving
 * slots retain their native indices without remounting. Under `critical`, retains the 1 most-recent hidden slot for 30s
 * so rapid A/B switching stays warm without cold remounts, then reclaims once idle.
 */
export function mainListRetentionPolicy(level: MemoryPressureLevel): MainListRetentionPolicy {
  switch (level) {
    case "normal":
      return { maxHidden: 5, idleMs: 300_000 };
    case "high":
      return { maxHidden: 3, idleMs: 75_000 };
    case "critical":
      return { maxHidden: 1, idleMs: 30_000 };
  }
}

export interface MainLists {
  readonly capacity: number;
  readonly active: number;
  readonly slots: readonly (MainSlot | null)[];
  /** Occupied slot indices ordered from least-recently-used to most-recently-used. */
  readonly order: readonly number[];
}

export interface MainSlotOptions {
  readonly capacity?: number;
  readonly idleMs?: number;
  /** Optional cap on retained hidden slots; uses `slotPool` `bucketMaxHidden` so surviving slots keep native indices. */
  readonly maxHidden?: number;
  readonly now?: number;
  readonly isBusy?: (id: string, createdAt: number) => boolean;
  /** Keep busy slots alive via temporary overflow rather than evicting an in-flight slot at full capacity. */
  readonly allowBusyOverflow?: boolean;
}

const slotKey = (thread: ThreadSlotIdentity) => `${thread.id}\0${thread.createdAt}`;

function toPoolState(lists: MainLists | undefined): SlotPoolState<ThreadSlotIdentity> | undefined {
  if (!lists) return undefined;
  return {
    capacity: lists.capacity,
    active: lists.active,
    order: lists.order,
    slots: lists.slots.map((slot) =>
      slot
        ? {
            key: slotKey(slot),
            value: { id: slot.id, createdAt: slot.createdAt },
            epoch: slot.epoch,
            hiddenSince: slot.hiddenSince,
          }
        : null,
    ),
  };
}

function makeRetention(
  idleMs: number,
  maxHidden?: number,
): (entry: SlotEntry<ThreadSlotIdentity>) => SlotRetentionDecision {
  const decision: SlotRetentionDecision =
    maxHidden !== undefined
      ? { retain: true, idleMs, bucket: "main-hidden", bucketMaxHidden: maxHidden }
      : { retain: true, idleMs };
  return () => decision;
}

function makePolicy(
  capacity: number,
  idleMs: number,
  resident: (id: string, createdAt: number) => boolean,
  options: Pick<MainSlotOptions, "isBusy" | "allowBusyOverflow" | "maxHidden"> = {},
): SlotPoolPolicy<ThreadSlotIdentity> {
  const { isBusy, allowBusyOverflow, maxHidden } = options;
  return {
    capacity,
    isResident: (entry) => resident(entry.value.id, entry.value.createdAt),
    retention: makeRetention(idleMs, maxHidden),
    ...(isBusy ? { isBusy: (entry) => isBusy(entry.value.id, entry.value.createdAt) } : {}),
    ...(allowBusyOverflow ? { allowBusyOverflow: true } : {}),
    sameValue: (a, b) => a.id === b.id && a.createdAt === b.createdAt,
  };
}

function fromPoolState(previous: MainLists | undefined, next: SlotPoolState<ThreadSlotIdentity>): MainLists {
  const slots: (MainSlot | null)[] = next.slots.map((entry, idx) => {
    if (!entry) return null;
    const prev = previous?.slots[idx];
    if (
      prev &&
      prev.id === entry.value.id &&
      prev.createdAt === entry.value.createdAt &&
      prev.epoch === entry.epoch &&
      prev.hiddenSince === entry.hiddenSince
    ) {
      return prev;
    }
    return {
      id: entry.value.id,
      createdAt: entry.value.createdAt,
      epoch: entry.epoch,
      hiddenSince: entry.hiddenSince,
    };
  });

  if (
    previous &&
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

/**
 * Keeps mounted main-pane lists or editors in stable native indices across switches (default 6 LRU slots)
 * with idle expiration, optional pressure-based hidden cap, and optional busy-guard protection.
 * Passing `thread = null` marks all slots hidden.
 */
export function mainLists(
  previous: MainLists | undefined,
  thread: ThreadSlotIdentity | null,
  epoch: number,
  resident: (id: string, createdAt: number) => boolean,
  options: MainSlotOptions = {},
): MainLists {
  const capacity = Math.max(1, Math.floor(options.capacity ?? MAIN_LIST_SLOTS));
  const idleMs = options.idleMs ?? MAIN_SLOT_IDLE_MS;
  const now = options.now ?? Date.now();
  const policy = makePolicy(capacity, idleMs, resident, options);
  const next = updateSlotPool(
    toPoolState(previous),
    thread ? { key: slotKey(thread), value: thread } : null,
    epoch,
    now,
    policy,
  );
  return fromPoolState(previous, next);
}

/** Earliest timestamp (ms) when a hidden, non-busy slot in `lists` expires, or `null` if none. */
export function nextMainSlotExpiryAt(
  lists: MainLists | null | undefined,
  options: Pick<MainSlotOptions, "idleMs" | "isBusy"> = {},
): number | null {
  if (!lists) return null;
  const idleMs = options.idleMs ?? MAIN_SLOT_IDLE_MS;
  const { isBusy } = options;
  return nextSlotExpiryAt(toPoolState(lists), {
    retention: makeRetention(idleMs),
    ...(isBusy
      ? { isBusy: (entry: SlotEntry<ThreadSlotIdentity>) => isBusy(entry.value.id, entry.value.createdAt) }
      : {}),
  });
}

/** Returns `true` when at least one hidden slot in `lists` is currently pinned by `isBusy`. */
export function hasHiddenBusyMainSlot(
  lists: MainLists | null | undefined,
  isBusy: (id: string, createdAt: number) => boolean,
): boolean {
  return hasHiddenBusySlot(toPoolState(lists ?? undefined), {
    isBusy: (entry: SlotEntry<ThreadSlotIdentity>) => isBusy(entry.value.id, entry.value.createdAt),
  });
}
