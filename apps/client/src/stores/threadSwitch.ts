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

/** Active main conversation + 1 warm background conversation; hidden slot expires after `MAIN_SLOT_IDLE_MS`. */
export const MAIN_LIST_SLOTS = 2;

/** Decoupled from `MAIN_LIST_SLOTS`: active main editor + 1 warm background editor (preserves per-thread undo/IME). */
export const MAIN_EDITOR_SLOTS = 2;

/** Idle timeout (ms) before an inactive main list or editor slot is unmounted. */
export const MAIN_SLOT_IDLE_MS = 60_000;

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
  readonly now?: number;
  readonly isBusy?: (id: string, createdAt: number) => boolean;
  /** Optional soft retention override (e.g. non-busy immediate unmount) that still respects `isBusy`. */
  readonly retainSlot?: (id: string, createdAt: number) => boolean;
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

function makePolicy(
  capacity: number,
  idleMs: number,
  resident: (id: string, createdAt: number) => boolean,
  options: Pick<MainSlotOptions, "isBusy" | "retainSlot" | "allowBusyOverflow"> = {},
): SlotPoolPolicy<ThreadSlotIdentity> {
  const { isBusy, retainSlot, allowBusyOverflow } = options;
  return {
    capacity,
    isResident: (entry) => resident(entry.value.id, entry.value.createdAt),
    retention: (entry): SlotRetentionDecision =>
      retainSlot && !retainSlot(entry.value.id, entry.value.createdAt) ? { retain: false } : { retain: true, idleMs },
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
 * Keeps mounted main-pane lists or editors in stable native indices across switches (default 2 LRU slots)
 * with idle expiration and optional busy-guard protection. Passing `thread = null` marks all slots hidden.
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
  options: Pick<MainSlotOptions, "idleMs" | "isBusy" | "retainSlot"> = {},
): number | null {
  if (!lists) return null;
  const idleMs = options.idleMs ?? MAIN_SLOT_IDLE_MS;
  const { isBusy, retainSlot } = options;
  return nextSlotExpiryAt(toPoolState(lists), {
    retention: (entry: SlotEntry<ThreadSlotIdentity>): SlotRetentionDecision =>
      retainSlot && !retainSlot(entry.value.id, entry.value.createdAt) ? { retain: false } : { retain: true, idleMs },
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
