import { Animated, AnimatedValue, cleanup, computed, effect, lifecycle, reduceMotion, signal, untracked } from "nsh";
import { Window } from "nsh/desktop";
import { contentVisible } from "../platform/visibility.ts";
import { windowOpen } from "../stores/ui.ts";
import type { PopupSide } from "./popupLayout.ts";

// How Suco's controls move. Restrained and functional: motion says where something came from (a popup grows out of
// its trigger), that a press landed, or what changed; it never decorates. Keyboard actions repeated all day (⌘K,
// ⌘F, the composer's `/` and `@`) do not animate at all, and with reduced motion only opacity changes (nothing
// moves or scales).
//
// The curves are `nsh.json`'s `tailwind.ease`: `ease-out-strong` (0.23, 1, 0.32, 1) for what comes and goes,
// `ease-in-out-strong` (0.77, 0, 0.175, 1) for what moves on screen, `ease-drawer` (0.32, 0.72, 0, 1) for panels.
//
// `nsh/base`'s popups (Select, Menu, ContextMenu, Popover, Tooltip) have no look of their own, motion included: the
// app gives each its first frame's classes (`popupStartingClass` / `startingClass`) and the ones it leaves with
// (`…EndingClass`), which its `transition` classes animate from and to, natively. The ending classes go over the
// popup's own, so their duration makes the exit quicker than the entrance.

/** On the popup's own classes: what animates, and how long it takes to come in. */
export const POPUP_MOTION = "transition duration-150 ease-out-strong";

/** The popup's first frame, which it animates from: nothing, and a little smaller (from its trigger's side). */
export const POPUP_STARTING = "opacity-0 motion-safe:scale-[0.97]";

/** The popup while it goes, which it animates to: quicker than it came. */
export const POPUP_ENDING = "opacity-0 motion-safe:scale-[0.97] duration-100";

/** A popup that only fades (a menu with submenus, which inherit its transform; a select that covers its trigger). */
export const POPUP_FADE_STARTING = "opacity-0";
export const POPUP_FADE_ENDING = "opacity-0 duration-100";

/** A tooltip's: a fade alone, quick (it comes and goes under the pointer). On its own classes, then its first and
 * last frames. */
export const TOOLTIP_MOTION = "transition-opacity duration-100 ease-out-strong";
export const TOOLTIP_STARTING = "opacity-0";
export const TOOLTIP_ENDING = "opacity-0 duration-75";

/** A pressed button shrinks a little while the pointer holds it (`active:` is the pointer's, not the keyboard's):
 * quick going down (75 ms), a little slower coming back (100 ms). */
export const PRESS =
  "transition-transform duration-100 ease-out-strong active:duration-75 motion-safe:active:scale-[0.97]";
/** The same for a small icon button, a touch more (it is small). */
export const PRESS_ICON =
  "transition-transform duration-100 ease-out-strong active:duration-75 motion-safe:active:scale-[0.95]";

/** Actions that show while their row is hovered: a quick fade in, so passing the pointer over a list does not flash. */
export const HOVER_REVEAL = "transition-opacity duration-75 ease-out-strong";

export type { PopupSide } from "./popupLayout.ts";
export type PopupAlign = "start" | "center" | "end";

/** The point a popup on `side` of its trigger, aligned to its `align` edge, grows from: the trigger's corner of it. */
export function popupOrigin(side: PopupSide, align: PopupAlign = "center"): string {
  const edge = { top: "bottom", bottom: "top", left: "right", right: "left" }[side];
  const along =
    side === "top" || side === "bottom"
      ? { start: "left", center: "center", end: "right" }[align]
      : { start: "top", center: "center", end: "bottom" }[align];
  return side === "top" || side === "bottom" ? `${along} ${edge}` : `${edge} ${along}`;
}

/** For a Menu or Popover placed on `placement` of its trigger: its `onPosition` keeps the side it really went on (the
 * other one where there was no room), and `style()` is its `popupStyle`, growing from that side. */
export function popupOriginFor(placement: PopupSide, align?: PopupAlign, open?: () => boolean) {
  const side = signal(placement);
  return {
    onPosition: (event: { placement: PopupSide }) => {
      if (!open || untracked(open)) side.set(event.placement);
    },
    onClose: () => {
      if (!open || !untracked(open)) side.set(placement);
    },
    style: () => ({ transformOrigin: popupOrigin(side(), align) }),
  };
}

/** Whether the app window is open and active in the foreground. */
export const isAppForeground = () => windowOpen() && lifecycle() === "active";

/**
 * Whether continuous animations may run at the app/window level: the main window is open, visible on
 * screen, and not minimized, the app is not backgrounded, and reduced motion is off. Converged into a
 * shared boolean `computed` so focus changes or window moves do not re-trigger downstream effects while
 * visibility stays unchanged.
 */
const continuousMotionAllowed = computed(() => {
  if (!windowOpen() || lifecycle() === "background" || reduceMotion()) return false;
  return Window.get("main")?.state()?.visible ?? false;
});

/**
 * Reactive boolean gating continuous animations in the current subtree: combines the shared
 * window-visibility/motion check with `contentVisible()` and an optional `active` predicate,
 * deduplicated via `computed` so high-frequency caller updates never restart a running loop.
 */
export function useContinuousMotion(active?: () => boolean): () => boolean {
  const visible = contentVisible();
  return computed(() => visible() && continuousMotionAllowed() && (active ? active() : true));
}

/**
 * Reference-counted shared native animation loop: starts on the first visible, active, motion-allowed
 * consumer and stops as soon as the last consumer leaves. Returns a hook that registers a consumer
 * (optionally gated by `active`) and yields a reactive `playing` flag.
 */
export function createSharedLoop(start: () => { stop(): void }): (active?: () => boolean) => () => boolean {
  let users = 0;
  let running: { stop(): void } | null = null;
  return (active) => {
    const playing = useContinuousMotion(active);
    effect(() => {
      if (!playing()) return;
      users++;
      if (running === null) running = start();
      cleanup(() => {
        users--;
        if (users === 0 && running !== null) {
          running.stop();
          running = null;
        }
      });
    });
    return playing;
  };
}

const SKELETON_PULSE_HALF_MS = 900;
const SKELETON_MIN_OPACITY = 0.45;
const SKELETON_MAX_OPACITY = 0.85;
const SKELETON_STATIC_OPACITY = 0.65;

/** Smoothly pulses opacity between 0.45 and 0.85 while visible; holds steady when reduced motion or hidden. */
export function useSkeletonPulse(): AnimatedValue {
  const opacity = new AnimatedValue(SKELETON_STATIC_OPACITY);
  const playing = useContinuousMotion();
  effect(() => {
    if (!playing()) {
      opacity.set(SKELETON_STATIC_OPACITY);
      return;
    }
    opacity.set(SKELETON_MIN_OPACITY);
    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          toValue: SKELETON_MAX_OPACITY,
          duration: SKELETON_PULSE_HALF_MS,
          easing: "easeInOut",
          frameRate: 30,
        }),
        Animated.timing(opacity, {
          toValue: SKELETON_MIN_OPACITY,
          duration: SKELETON_PULSE_HALF_MS,
          easing: "easeInOut",
          frameRate: 30,
        }),
      ]),
    );
    void pulse.start();
    cleanup(() => pulse.stop());
  });
  return opacity;
}
