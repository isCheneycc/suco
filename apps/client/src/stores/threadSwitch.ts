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

export interface MainLists {
  active: 0 | 1;
  slots: readonly [Slot | null, Slot | null];
}

// Keep the current native list in place. A miss always replaces the *other* list, including
// after a deletion left an empty slot. The epoch changes on host/device snapshot replacement.
export function mainLists(
  previous: MainLists | undefined,
  thread: Identity,
  epoch: number,
  resident: (id: string, createdAt: number) => boolean,
): MainLists {
  const slots: [Slot | null, Slot | null] = [null, null];
  const next = { id: thread.id, createdAt: thread.createdAt, epoch };
  if (!previous) return { active: 0, slots: [next, null] };
  let hit: 0 | 1 | undefined;
  for (const index of [0, 1] as const) {
    const slot = previous.slots[index];
    if (!slot || slot.epoch !== epoch) continue;
    if (slot.id === thread.id) {
      if (slot.createdAt !== thread.createdAt) continue;
      hit = index;
    } else if (!resident(slot.id, slot.createdAt)) continue;
    slots[index] = slot;
  }
  const active = hit ?? (previous.active === 0 ? 1 : 0);
  if (hit === undefined) slots[active] = next;
  return active === previous.active && slots[0] === previous.slots[0] && slots[1] === previous.slots[1]
    ? previous
    : { active, slots };
}
