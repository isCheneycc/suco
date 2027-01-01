import { cleanup, computed, effect, signal, untracked } from "nsh";
import type { ConversationLoad } from "../../stores/conversations.ts";
import type { ConversationRow } from "../../stores/conversation.ts";
import { liveResetVersion, orchestrationSync } from "../../stores/host.ts";
import { type EndMark, newMessageSince } from "../../stores/messageRows.ts";
import { FOLLOW_WITHIN } from "../../stores/messageScroll.ts";

// Don't paint a provisional offset while an initial position is being resolved.
// The owner releases on completion or takeover. A lost native callback must not
// leave the conversation invisible indefinitely.
export function createPositionReveal(active: () => boolean) {
  const pending = signal(false);
  let frame: number | undefined;
  const cancelFrame = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  };
  const release = () => {
    cancelFrame();
    pending.set(false);
  };
  effect(() => {
    // A warm slot suspends its callbacks, not the unfinished placement.
    if (!active() || !pending()) return;
    const guard = setTimeout(release, 1500);
    cleanup(() => {
      clearTimeout(guard);
      cancelFrame();
    });
  });
  cleanup(release);
  return {
    pending,
    hold: () => pending.set(true),
    release,
    afterLayout() {
      if (!untracked(pending) || frame !== undefined) return;
      frame = requestAnimationFrame(release);
    },
  };
}

// Keeping the end in view is continuous. Motion belongs to a single foreground
// output update. Filling history, restoring a slot or remeasuring existing rows
// can move the end just as far, but must never initiate a glide.
export function createViewportFollow(view: {
  load(): ConversationLoad | undefined;
  rowEnd(): { rows: readonly ConversationRow[]; end: EndMark };
  anchored(): boolean;
  requestAnchorGeometry(): void;
  spacer(): number;
  away(): boolean;
  canAnimate(): boolean;
}) {
  const anchored = computed(view.anchored);
  const animated = signal(false);
  let frame: number | undefined;
  let pendingHandoff = false;
  let epoch = 0;
  let previous: {
    generation: number;
    reset: number;
    oldest: number | null;
    end: EndMark;
  } | null = null;

  function expire() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    animated.set(false);
  }
  function reset() {
    previous = null;
    pendingHandoff = false;
    epoch++;
    expire();
  }
  cleanup(reset);

  function grant() {
    if (untracked(anchored)) {
      // Even a final paced slice that stays on one line must have a
      // corresponding measurement. Never save it for a future resize.
      pendingHandoff = true;
      view.requestAnchorGeometry();
      return;
    }
    animated.set(true);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(expire);
  }

  effect(() => {
    if (view.away() || !view.canAnimate() || view.spacer() > 0) return reset();
    const sync = orchestrationSync();
    const load = view.load();
    if (!sync.caughtUp || load?.status !== "ready") return reset();

    const { rows, end } = view.rowEnd();
    const resetVersion = liveResetVersion();
    const oldest = load.state.oldestOrdinal;
    const before = previous;
    // A pending request doesn't move any rows. Only the actual history merge
    // establishes a new baseline, including any output in the same batch.
    if (!before || before.generation !== sync.generation || before.reset !== resetVersion || before.oldest !== oldest) {
      reset();
    } else if (newMessageSince(rows, before.end, end)) {
      grant();
    }
    previous = { generation: sync.generation, reset: resetVersion, oldest, end };
  });

  return {
    maintainPosition() {
      if (anchored() || view.spacer() > 0) return undefined;
      if (view.away()) return { animated: false };
      return { autoscrollToBottomThreshold: FOLLOW_WITHIN, animated: animated() };
    },
    // Stream pacing can reveal text well after the source delta was received.
    presented(owner: string) {
      if (previous?.end.message === owner) grant();
    },
    // Carry permission across the asynchronous footer measurement. A new
    // baseline invalidates even an already captured handoff.
    takeHandoffMotion() {
      const granted = pendingHandoff;
      const origin = epoch;
      pendingHandoff = false;
      return () => granted && origin === epoch;
    },
  };
}
