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

interface Identity {
  id: string;
  createdAt: number;
}

interface Slot extends Identity {
  epoch: number;
}

export const MAIN_LIST_SLOTS = 3;

export interface MainLists {
  active: number;
  slots: readonly (Slot | null)[];
  /** Occupied slot indices ordered from least-recently-used to most-recently-used. */
  order: readonly number[];
}

// Keep mounted native lists in their stable indices across switches (up to 3 LRU slots).
// A miss claims the first empty slot or evicts the least-recently-used slot. The epoch changes on
// host/device snapshot replacement.
export function mainLists(
  previous: MainLists | undefined,
  thread: Identity,
  epoch: number,
  resident: (id: string, createdAt: number) => boolean,
): MainLists {
  const slots: (Slot | null)[] = [null, null, null];
  const next = { id: thread.id, createdAt: thread.createdAt, epoch };
  if (!previous) return { active: 0, slots: [next, null, null], order: [0] };
  let hit = -1;
  for (let index = 0; index < MAIN_LIST_SLOTS; index++) {
    const slot = previous.slots[index] ?? null;
    if (!slot || slot.epoch !== epoch) continue;
    if (slot.id === thread.id) {
      if (slot.createdAt !== thread.createdAt) continue;
      hit = index;
    } else if (!resident(slot.id, slot.createdAt)) continue;
    slots[index] = slot;
  }
  const order = previous.order.filter((index) => slots[index] !== null);
  let active = hit;
  if (active < 0) {
    active = slots.findIndex((slot) => slot === null);
    if (active < 0) active = order[0] ?? 0;
    slots[active] = next;
  }
  const nextOrder = [...order.filter((index) => index !== active), active];
  if (
    active === previous.active &&
    slots.every((slot, i) => slot === previous.slots[i]) &&
    nextOrder.length === previous.order.length &&
    nextOrder.every((index, i) => index === previous.order[i])
  ) {
    return previous;
  }
  return { active, slots, order: nextOrder };
}
