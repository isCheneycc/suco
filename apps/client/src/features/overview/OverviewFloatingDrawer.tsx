import { visibleConversation } from "../../stores/workbenchState.ts";
// The overview over the conversation: when the right column holds something else, or the window is narrow,
// the top bar's overview tool opens it as a small drawer at the conversation's right edge, the right column left as
// it is. No dimming: a press anywhere else in the conversation closes it, as do Esc, the tool again, another Tab.
import { cleanup, createMotion, effect, type MotionSpec, signal, untracked, View, windowSize } from "nsh";
import type { Thread } from "@suco/protocol";
import { orchestration } from "../../stores/host.ts";
import { floatingOverviewThreadId } from "../../stores/workbenchLayout.ts";
import { RIGHT_PANEL } from "../../stores/ui.ts";
import { overviewFloatingShown, overviewPinnedThreadId, overviewPopoverOpen } from "../../layouts/panels.ts";
import { OverviewPanel } from "./OverviewPanel.tsx";
import { t } from "../../platform/i18n.ts";

/** Its gap to the conversation's right edge and top (the top bar's border). */
const INSET = 10;

const close = () => overviewPopoverOpen.set(false);
/** It comes in a little from the right as it fades in, and goes back quicker as it fades out. Closing (and opening
 * again while it goes) runs on a stiff, critically damped spring from where it is, so a change of mind mid-way does
 * not jump; the card is taken away once its exit has finished. */
const ENTER: MotionSpec = { keyframes: { opacity: [0, 1], translateX: [12, 0] }, duration: 160, easing: "easeOut" };
const TURN = { stiffness: 900, damping: 60 };
const EXIT: MotionSpec = { keyframes: { opacity: [1, 0], translateX: [0, 8] }, spring: TURN };
const BACK: MotionSpec = { keyframes: { opacity: [0, 1], translateX: [12, 0] }, spring: TURN };

/** Bounded by the window: as tall as its content up to the window's bottom, then it scrolls inside. */
const maxHeight = () => Math.max(160, windowSize().height - 76);

/**
 * Mounted over the conversation's body (`AppShell`), beside it: a transparent layer that closes it on a press, under
 * the drawer. The top bar is outside it, so its overview tool still toggles it in one press.
 */
export function OverviewFloatingDrawer(props: { thread: Thread }) {
  // The card stays mounted while it plays its exit (it says when that finished); the layer under it goes at once, so
  // the next press lands.
  const mounted = signal(overviewFloatingShown());
  effect(() => {
    if (overviewFloatingShown()) mounted.set(true);
  });
  return (
    <>
      <If when={overviewFloatingShown()}>
        <View class="absolute inset-0 z-30" focusable={false} accessibilityElementsHidden onPress={close} />
      </If>
      <If when={mounted()}>
        <FloatingCard
          thread={props.thread}
          leaving={!overviewFloatingShown()}
          onGone={() => {
            if (!overviewFloatingShown()) mounted.set(false);
          }}
        />
      </If>
    </>
  );
}

function FloatingCard(props: { thread: Thread; leaving: boolean; onGone: () => void }) {
  // With reduced motion it shows and goes at once.
  const motion = createMotion({ enter: ENTER });
  let left = false;
  effect(() => {
    if (props.leaving) {
      left = true;
      // Its result only counts for this closing: opened again (and maybe closed again) before it came, it is dropped
      // and the card stays for the motion that follows.
      let current = true;
      cleanup(() => {
        current = false;
      });
      void motion.play(EXIT).then(() => {
        if (current) props.onGone();
      });
    } else if (left) {
      // Opened again while it was going.
      left = false;
      void motion.play(BACK);
    }
  });
  // The conversation looked at: a delegation's child conversation while the side panel shows it (or the one
  // ⌘K pinned it to), else this one (a side chat is this conversation's aside). What it shows and does go to that one.
  const looked = () => {
    const threads = orchestration().threads;
    const id = floatingOverviewThreadId(props.thread.id, visibleConversation(), overviewPinnedThreadId(), (threadId) =>
      threads.has(threadId),
    );
    return threads.get(id) ?? props.thread;
  };
  // While it goes it keeps the one it showed: closing clears the pinned one at once, and the card must not turn into
  // this conversation (and load its state) on its way out.
  const shown = signal<Thread>(untracked(looked));
  effect(() => {
    if (!props.leaving) shown.set(looked());
  });
  return (
    <View
      class="absolute z-40 overflow-hidden rounded-xl border border-border bg-popover shadow-lg"
      style={{
        right: INSET,
        top: INSET,
        width: Math.min(RIGHT_PANEL.size, windowSize().width - 2 * INSET),
        ...motion.style,
        pointerEvents: props.leaving ? "none" : "auto",
      }}
      role="dialog"
      accessibilityLabel={t("overview.title")}
    >
      <OverviewPanel thread={shown()} maxHeight={maxHeight()} onNavigate={close} />
    </View>
  );
}
