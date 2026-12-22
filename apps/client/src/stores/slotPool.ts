// Generic bounded LRU retained-slot pool with deterministic clock injection (DIP) and per-slot retention policies.
// Pure TS (no NSH imports) so `node:test` covers every capacity, bucket, idle-TTL, and busy-guard invariant directly.

export interface SlotEntry<T> {
  readonly key: string;
  readonly value: T;
  readonly epoch: number;
  /** Monotonic/epoch timestamp (ms) when this slot became hidden, or `null` while active. */
  readonly hiddenSince: number | null;
}

export interface SlotPoolState<T> {
  readonly capacity: number;
  /** Index of the active slot, or `-1` when no slot is currently active. */
  readonly active: number;
  readonly slots: readonly (SlotEntry<T> | null)[];
  /** Occupied slot indices ordered from least-recently-used to most-recently-used. */
  readonly order: readonly number[];
}

export type SlotRetentionDecision =
  | { readonly retain: false }
  | {
      readonly retain: true;
      /** Idle timeout (ms) before an inactive slot is evicted (`Infinity` disables TTL eviction). */
      readonly idleMs: number;
      /** Optional named retention bucket limiting how many hidden slots of this class may coexist. */
      readonly bucket?: string;
      readonly bucketMaxHidden?: number;
    };

export interface SlotPoolPolicy<T> {
  readonly capacity: number;
  /** Whether an inactive slot is still structurally valid (e.g. thread exists / tab still open). */
  isResident(entry: SlotEntry<T>): boolean;
  /** Retention rule for an inactive slot (immediate unmount vs bounded idle TTL / bucket cap). */
  retention(entry: SlotEntry<T>): SlotRetentionDecision;
  /** Optional guard: while `true`, an inactive slot is pinned even past its idle TTL or bucket limit. */
  isBusy?(entry: SlotEntry<T>): boolean;
  /**
   * When `true` and every slot is pinned by `isBusy`, opening a new active target appends a temporary
   * overflow slot instead of evicting an in-flight busy slot; overflow slots contract automatically once idle.
   */
  readonly allowBusyOverflow?: boolean;
  /** Optional equality check so unchanged active values preserve referential identity. */
  sameValue?(a: T, b: T): boolean;
}

export function createEmptySlotPool<T>(capacity: number): SlotPoolState<T> {
  const cap = Math.max(1, Math.floor(capacity));
  return {
    capacity: cap,
    active: -1,
    slots: Array.from({ length: cap }, () => null),
    order: [],
  };
}

function sameEntry<T>(a: SlotEntry<T> | null, b: SlotEntry<T> | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.key === b.key && a.value === b.value && a.epoch === b.epoch && a.hiddenSince === b.hiddenSince;
}

/**
 * Advances a slot pool to reflect the current `active` target at timestamp `now`.
 * - Preserves stable native slot indices across hits and hides.
 * - Drops invalid (`!isResident`), non-retained (`!retention.retain`), and idle-expired (`now - hiddenSince >= idleMs`)
 *   inactive slots unless guarded by `isBusy`.
 * - Enforces optional per-bucket hidden caps oldest-first (skipping busy slots).
 * - Returns `previous` untouched when nothing changed to avoid spurious reactive updates.
 */
export function updateSlotPool<T>(
  previous: SlotPoolState<T> | undefined,
  active: { readonly key: string; readonly value: T } | null,
  epoch: number,
  now: number,
  policy: SlotPoolPolicy<T>,
): SlotPoolState<T> {
  const capacity = Math.max(1, Math.floor(policy.capacity));
  const prev = previous && previous.capacity === capacity ? previous : createEmptySlotPool<T>(capacity);
  const slotLen = Math.max(capacity, prev.slots.length);
  const slots: (SlotEntry<T> | null)[] = Array.from({ length: slotLen }, () => null);
  const busyByIndex = new Map<number, boolean>();
  const decisionByIndex = new Map<number, SlotRetentionDecision>();

  let hit = -1;
  for (let i = 0; i < slotLen; i++) {
    const entry = prev.slots[i] ?? null;
    if (!entry || entry.epoch !== epoch) continue;

    if (active && entry.key === active.key) {
      hit = i;
      const unchanged =
        entry.hiddenSince === null &&
        (policy.sameValue ? policy.sameValue(entry.value, active.value) : entry.value === active.value);
      slots[i] = unchanged ? entry : { key: active.key, value: active.value, epoch, hiddenSince: null };
      continue;
    }

    if (!policy.isResident(entry)) continue;

    const busy = policy.isBusy?.(entry) ?? false;
    const hiddenSince = entry.hiddenSince ?? now;
    const candidate: SlotEntry<T> = entry.hiddenSince === hiddenSince ? entry : { ...entry, hiddenSince };
    const decision = policy.retention(candidate);

    if (!busy) {
      if (!decision.retain) continue;
      if (Number.isFinite(decision.idleMs) && now - hiddenSince >= decision.idleMs) continue;
    }

    slots[i] = candidate;
    busyByIndex.set(i, busy);
    decisionByIndex.set(i, decision);
  }

  // Reconstruct LRU order from previous order (plus any untracked slot indices just in case).
  const order: number[] = [];
  for (const idx of prev.order) {
    if (idx >= 0 && idx < slots.length && slots[idx] !== null && !order.includes(idx)) order.push(idx);
  }
  for (let i = 0; i < slots.length; i++) {
    if (slots[i] !== null && !order.includes(i)) order.push(i);
  }

  // Enforce per-bucket hidden caps oldest-first (never evicting active or busy slots).
  const bucketHidden = new Map<string, { max: number; indices: number[] }>();
  for (const idx of order) {
    if (idx === hit) continue;
    const decision = decisionByIndex.get(idx);
    if (!decision || !decision.retain || !decision.bucket || decision.bucketMaxHidden === undefined) continue;
    const max = Math.max(0, Math.floor(decision.bucketMaxHidden));
    let group = bucketHidden.get(decision.bucket);
    if (!group) {
      group = { max, indices: [] };
      bucketHidden.set(decision.bucket, group);
    } else {
      group.max = Math.min(group.max, max);
    }
    group.indices.push(idx);
  }

  for (const group of bucketHidden.values()) {
    let excess = group.indices.length - group.max;
    if (excess <= 0) continue;
    for (const idx of group.indices) {
      if (excess <= 0) break;
      if (busyByIndex.get(idx)) continue;
      slots[idx] = null;
      excess--;
    }
  }

  let remainingOrder = order.filter((idx) => slots[idx] !== null);
  let nextActive = hit;

  if (active && hit < 0) {
    let target = -1;
    // Prefer an empty index within the steady-state capacity first, then any empty overflow index.
    for (let i = 0; i < slots.length; i++) {
      if (slots[i] === null) {
        target = i;
        break;
      }
    }
    if (target < 0) {
      const evictable = remainingOrder.find((idx) => !busyByIndex.get(idx));
      if (evictable !== undefined) {
        target = evictable;
      } else if (policy.allowBusyOverflow) {
        target = slots.length;
        slots.push(null);
      } else {
        target = remainingOrder[0] ?? 0;
      }
    }
    slots[target] = { key: active.key, value: active.value, epoch, hiddenSince: null };
    nextActive = target;
    remainingOrder = remainingOrder.filter((idx) => idx !== target);
  }

  // If temporary busy overflow previously expanded occupied count beyond `capacity`, contract oldest
  // non-busy hidden slots as soon as they become idle.
  let hiddenOrder = nextActive >= 0 ? remainingOrder.filter((idx) => idx !== nextActive) : remainingOrder;
  let occupiedCount = hiddenOrder.length + (nextActive >= 0 ? 1 : 0);
  if (occupiedCount > capacity) {
    const keptHidden: number[] = [];
    for (const idx of hiddenOrder) {
      if (occupiedCount > capacity && !busyByIndex.get(idx)) {
        slots[idx] = null;
        occupiedCount--;
      } else {
        keptHidden.push(idx);
      }
    }
    hiddenOrder = keptHidden;
  }

  // Shrink trailing empty overflow slots back down to steady-state `capacity`.
  while (slots.length > capacity && slots.at(-1) === null) {
    slots.pop();
  }

  const nextOrder = nextActive >= 0 ? [...hiddenOrder, nextActive] : hiddenOrder;

  if (
    previous !== undefined &&
    previous.capacity === capacity &&
    previous.slots.length === slots.length &&
    nextActive === previous.active &&
    slots.every((s, i) => sameEntry(s, previous.slots[i] ?? null)) &&
    nextOrder.length === previous.order.length &&
    nextOrder.every((idx, i) => idx === previous.order[i])
  ) {
    return previous;
  }

  return { capacity, active: nextActive, slots, order: nextOrder };
}

/** Returns `true` when at least one hidden slot in `state` is currently pinned by `policy.isBusy`. */
export function hasHiddenBusySlot<T>(
  state: SlotPoolState<T> | null | undefined,
  policy: Pick<SlotPoolPolicy<T>, "isBusy">,
): boolean {
  if (!state || !policy.isBusy) return false;
  for (let i = 0; i < state.slots.length; i++) {
    if (i === state.active) continue;
    const entry = state.slots[i];
    if (entry && entry.hiddenSince !== null && policy.isBusy(entry)) return true;
  }
  return false;
}

/**
 * Computes the earliest timestamp (ms) at which any hidden, non-busy slot in `state` will expire,
 * or `null` if no hidden slot has a finite idle TTL. Enables single-timer scheduling without polling.
 */
export function nextSlotExpiryAt<T>(
  state: SlotPoolState<T> | null | undefined,
  policy: Pick<SlotPoolPolicy<T>, "retention" | "isBusy">,
): number | null {
  if (!state) return null;
  let earliest: number | null = null;
  for (let i = 0; i < state.slots.length; i++) {
    if (i === state.active) continue;
    const entry = state.slots[i];
    if (!entry || entry.hiddenSince === null) continue;
    if (policy.isBusy?.(entry)) continue;
    const decision = policy.retention(entry);
    const deadline = decision.retain
      ? Number.isFinite(decision.idleMs)
        ? entry.hiddenSince + Math.max(0, decision.idleMs)
        : null
      : entry.hiddenSince;
    if (deadline !== null && (earliest === null || deadline < earliest)) earliest = deadline;
  }
  return earliest;
}
