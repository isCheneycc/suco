// Native-feeling macOS overlay scrollbar wrapper for long paginated conversations.
// Wraps `<List>` as its `flex-1` parent so wheel/trackpad hit-testing always lands on `<List>` through the
// `pointerEvents: "none"` visual overlay, while capturing primary pointer presses solely inside the right-edge
// hit strip via `PanResponder` capture. Freezes drag origin/travel during grabs and emits normalized progress (0..1).
import { cleanup, computed, effect, type JSX, keymap, PanResponder, signal, untracked, View, type ViewRef } from "nsh";
import { isAppForeground } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";
import {
  HISTORY_SCROLLBAR_HIT_WIDTH,
  HISTORY_SCROLLBAR_MIN_THUMB_HEIGHT,
  HISTORY_SCROLLBAR_TRACK_INSET_Y,
  type HistoryScrollMetrics,
  historyScrollbarStep,
  historyScrollbarTrackY,
  historyThumbDragProgress,
  historyThumbLayout,
  historyTrackClickProgress,
} from "../../stores/historyScrollbar.ts";

export interface HistoryScrollbarProps {
  readonly metrics: () => HistoryScrollMetrics | null;
  readonly onDragStart: () => void;
  readonly onDrag: (progress: number) => void;
  readonly onDragEnd: (progress: number) => void;
  readonly onCancel: () => void;
  readonly children?: JSX.Element;
}

/** Idle delay (ms) before the overlay thumb fades out after scroll/hover/drag stops. */
const IDLE_FADE_MS = 1000;

/** Extra vertical tolerance (pt) around the thumb pill when deciding grab vs track-jump. */
const THUMB_HIT_PAD = 2;

interface ActiveDrag {
  readonly startProgress: number;
  readonly startPageY: number;
  readonly thumbHeight: number;
  readonly travel: number;
  progress: number;
  lastDeltaY: number;
}

interface DragThumbPreview {
  readonly top: number;
  readonly height: number;
  readonly progress: number;
}

export function HistoryScrollbar(props: HistoryScrollbarProps) {
  const hovered = signal(false);
  const trackHeight = signal(0);
  const dragThumb = signal<DragThumbPreview | null>(null);
  const fadedKey = signal<string | null>(null);

  let containerRef: ViewRef | undefined;
  let containerWidth = 0;
  let containerHeight = 0;
  let lastLayoutX = Number.NaN;
  let lastLayoutY = Number.NaN;
  let originX: number | null = null;
  let originY: number | null = null;
  let lastHovered = false;
  let measureSeq = 0;
  let disposed = false;
  let pendingGrantTrackY: number | null = null;
  let activeDrag: ActiveDrag | null = null;

  const dragging = () => dragThumb() !== null;
  const activeMetrics = computed<HistoryScrollMetrics | null>(() => {
    const m = props.metrics();
    return m !== null && m.fraction < 1 ? m : null;
  });
  const mounted = computed(() => activeMetrics() !== null || dragging());
  const metricsKey = computed<string | null>(() => {
    const m = activeMetrics();
    if (!m) return null;
    return `${Math.round(m.progress * 10_000)}:${Math.round(m.fraction * 10_000)}`;
  });

  const expanded = () => mounted() && (hovered() || dragging());
  const visible = () => {
    if (expanded()) return true;
    const key = metricsKey();
    return key !== null && fadedKey() !== key;
  };

  const liveThumb = computed(() => {
    const m = activeMetrics();
    const h = trackHeight();
    if (!m || h <= 0) return null;
    return historyThumbLayout(m, h, HISTORY_SCROLLBAR_MIN_THUMB_HEIGHT);
  });
  const shownThumb = () => dragThumb() ?? liveThumb();
  const shownProgress = () => dragThumb()?.progress ?? activeMetrics()?.progress ?? 0;

  function setHovered(next: boolean) {
    if (next === lastHovered) return;
    lastHovered = next;
    hovered.set(next);
    if (!next) fadedKey.set(null);
  }

  function refreshOrigin() {
    const node = containerRef;
    if (!node) return;
    const seq = ++measureSeq;
    void node
      .measure()
      .then((box) => {
        if (disposed || seq !== measureSeq || !box) return;
        if (Number.isFinite(box.pagePosition.x)) originX = box.pagePosition.x;
        if (Number.isFinite(box.pagePosition.y)) originY = box.pagePosition.y;
        const w = box.bounds.size.width;
        const h = box.bounds.size.height;
        if (Number.isFinite(w) && w > 0) containerWidth = w;
        if (Number.isFinite(h) && h > 0) {
          containerHeight = h;
          const nextTrack = Math.max(0, h - HISTORY_SCROLLBAR_TRACK_INSET_Y * 2);
          if (Math.abs(nextTrack - untracked(trackHeight)) > 0.5) trackHeight.set(nextTrack);
        }
      })
      .catch(() => {});
  }

  function syncPointer(pageX: number, pageY: number, localX: number, localY: number) {
    // Keep container surface origin synced from native mouse coordinates without triggering reactive writes.
    if (Number.isFinite(pageX) && Number.isFinite(localX)) {
      originX = pageX - localX;
      measureSeq++;
    }
    if (Number.isFinite(pageY) && Number.isFinite(localY)) {
      originY = pageY - localY;
    }
    if (!untracked(mounted)) {
      setHovered(false);
      return;
    }
    const inStrip =
      historyScrollbarTrackY(
        localX,
        localY,
        containerWidth,
        containerHeight,
        HISTORY_SCROLLBAR_HIT_WIDTH,
        HISTORY_SCROLLBAR_TRACK_INSET_Y,
      ) !== null;
    setHovered(inStrip);
  }

  function captureTrackY(pageX: number, pageY: number): number | null {
    if (originX === null || originY === null) return null;
    return historyScrollbarTrackY(
      pageX - originX,
      pageY - originY,
      containerWidth,
      containerHeight,
      HISTORY_SCROLLBAR_HIT_WIDTH,
      HISTORY_SCROLLBAR_TRACK_INSET_Y,
    );
  }

  function cancelActiveDrag() {
    pendingGrantTrackY = null;
    if (activeDrag === null) return;
    activeDrag = null;
    dragThumb.set(null);
    fadedKey.set(null);
    props.onCancel();
  }

  // Auto-fade after scroll activity settles and the pointer is neither hovering nor dragging.
  effect(() => {
    const key = metricsKey();
    if (key === null || expanded()) return;
    if (untracked(fadedKey) === key) return;
    const timer = setTimeout(() => fadedKey.set(key), IDLE_FADE_MS);
    cleanup(() => clearTimeout(timer));
  });

  // Allow Escape to cancel an active drag cleanly.
  effect(() => {
    if (!dragging()) return;
    cleanup(keymap.bind("escape", cancelActiveDrag, { when: "always", overFocused: true }));
  });

  // A press can activate a background window before lifecycle() catches up.
  // Cancel only on a foreground loss during the gesture, never on the press itself.
  effect(() => {
    if (!isAppForeground() && activeDrag !== null) cancelActiveDrag();
  });

  cleanup(() => {
    disposed = true;
    cancelActiveDrag();
  });

  const pan = PanResponder.create({
    onStartShouldSetPanResponderCapture: (e) => {
      if (e.modifiers.control) return false;
      const layout = untracked(liveThumb);
      if (layout === null || layout.travel <= 0) return false;
      const trackY = captureTrackY(e.pageX, e.pageY);
      if (trackY === null) return false;
      pendingGrantTrackY = trackY;
      return true;
    },
    onStartShouldSetPanResponder: () => false,
    // Never hijack drags starting inside `<List>` (text selection, native controls, etc.).
    onMoveShouldSetPanResponderCapture: () => false,
    onMoveShouldSetPanResponder: () => false,
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderReject: () => {
      pendingGrantTrackY = null;
    },
    onPanResponderGrant: (e, gs) => {
      const localY = pendingGrantTrackY ?? captureTrackY(e.pageX, e.pageY);
      pendingGrantTrackY = null;
      if (activeDrag !== null) return;
      const m = untracked(activeMetrics);
      const h = untracked(trackHeight);
      const layout = m && h > 0 ? historyThumbLayout(m, h, HISTORY_SCROLLBAR_MIN_THUMB_HEIGHT) : null;
      if (!m || !layout || layout.travel <= 0) return;

      const onThumb =
        localY === null ||
        (localY >= layout.top - THUMB_HIT_PAD && localY <= layout.top + layout.height + THUMB_HIT_PAD);
      const startProgress = onThumb ? m.progress : historyTrackClickProgress(localY, layout.height, h);
      const startPageY = Number.isFinite(e.pageY) ? e.pageY : gs.y0;

      activeDrag = {
        startProgress,
        startPageY: Number.isFinite(startPageY) ? startPageY : 0,
        thumbHeight: layout.height,
        travel: layout.travel,
        progress: startProgress,
        lastDeltaY: 0,
      };
      dragThumb.set({
        top: startProgress * layout.travel,
        height: layout.height,
        progress: startProgress,
      });
      props.onDragStart();
      if (!onThumb) {
        props.onDrag(startProgress);
      }
    },
    onPanResponderMove: (e, gs) => {
      if (activeDrag === null) return;
      const dy = Number.isFinite(e.pageY) ? e.pageY - activeDrag.startPageY : gs.dy;
      if (!Number.isFinite(dy)) return;
      activeDrag.lastDeltaY = dy;
      const next = historyThumbDragProgress(activeDrag.startProgress, dy, activeDrag.travel);
      dragThumb.set({
        top: next * activeDrag.travel,
        height: activeDrag.thumbHeight,
        progress: next,
      });
      if (next !== activeDrag.progress) {
        activeDrag.progress = next;
        props.onDrag(next);
      }
    },
    onPanResponderRelease: (e, gs) => {
      if (activeDrag === null) return;
      const drag = activeDrag;
      activeDrag = null;
      const dy = Number.isFinite(e.pageY)
        ? e.pageY - drag.startPageY
        : Number.isFinite(gs.dy)
          ? gs.dy
          : drag.lastDeltaY;
      const finalProgress = historyThumbDragProgress(drag.startProgress, dy, drag.travel);
      dragThumb.set(null);
      fadedKey.set(null);
      props.onDragEnd(finalProgress);
    },
    onPanResponderTerminate: () => {
      cancelActiveDrag();
    },
  });

  function handleAccessibilityAction(actionName: string) {
    if (activeDrag !== null) return;
    const m = untracked(activeMetrics);
    if (!m) return;
    if (actionName !== "decrement" && actionName !== "increment") return;
    const next = historyScrollbarStep(m, actionName === "decrement" ? "older" : "newer");
    fadedKey.set(null);
    props.onDragStart();
    props.onDrag(next);
    props.onDragEnd(next);
  }

  return (
    <View
      ref={(node) => {
        containerRef = node;
      }}
      class="flex-1"
      style={dragging() ? { cursor: "grabbing", userSelect: "none" } : undefined}
      onLayout={({ bounds }) => {
        const w = bounds.size.width;
        const h = bounds.size.height;
        const x = bounds.origin.x;
        const y = bounds.origin.y;
        const sizeChanged =
          (Number.isFinite(w) && w > 0 && Math.abs(w - containerWidth) > 0.5) ||
          (Number.isFinite(h) && h > 0 && Math.abs(h - containerHeight) > 0.5);
        const posChanged =
          (Number.isFinite(x) && (!Number.isFinite(lastLayoutX) || Math.abs(x - lastLayoutX) > 0.5)) ||
          (Number.isFinite(y) && (!Number.isFinite(lastLayoutY) || Math.abs(y - lastLayoutY) > 0.5));
        if (Number.isFinite(w) && w > 0) containerWidth = w;
        if (Number.isFinite(h) && h > 0) {
          containerHeight = h;
          const nextTrack = Math.max(0, h - HISTORY_SCROLLBAR_TRACK_INSET_Y * 2);
          if (Math.abs(nextTrack - untracked(trackHeight)) > 0.5) trackHeight.set(nextTrack);
        }
        if (Number.isFinite(x)) lastLayoutX = x;
        if (Number.isFinite(y)) lastLayoutY = y;
        if (sizeChanged || posChanged || originX === null || originY === null) {
          refreshOrigin();
        }
      }}
      onMouseEnter={(e) => syncPointer(e.pagePosition.x, e.pagePosition.y, e.position.x, e.position.y)}
      onMouseMove={(e) => syncPointer(e.pagePosition.x, e.pagePosition.y, e.position.x, e.position.y)}
      onMouseLeave={() => setHovered(false)}
      {...pan.panHandlers}
    >
      {props.children}
      <If when={mounted()}>
        <View
          accessible
          role="scrollbar"
          focusable={false}
          accessibilityLabel={t("messageList.historyScrollbarA11y")}
          accessibilityValue={{
            min: 0,
            max: 100,
            now: Math.round(shownProgress() * 100),
            text: `${Math.round(shownProgress() * 100)}%`,
          }}
          accessibilityActions={[
            { name: "decrement", label: t("messageList.historyScrollbarPageUpA11y") },
            { name: "increment", label: t("messageList.historyScrollbarPageDownA11y") },
          ]}
          onAccessibilityAction={({ actionName }) => handleAccessibilityAction(actionName)}
          class="absolute inset-y-1 right-0 w-[14px]"
          style={{ pointerEvents: "none" }}
        >
          <View
            class={`absolute inset-0 transition-opacity duration-200 ease-out motion-reduce:transition-none ${
              visible() ? "opacity-100" : "opacity-0"
            }`}
            style={{ pointerEvents: "none" }}
          >
            <View
              class={`absolute inset-y-0 right-[1px] w-[10px] rounded-full bg-foreground/6 transition-opacity duration-150 ease-out motion-reduce:transition-none ${
                expanded() ? "opacity-100" : "opacity-0"
              }`}
              style={{ pointerEvents: "none" }}
            />
            <If when={shownThumb()}>
              {(thumb) => (
                <View
                  class={`absolute right-[2px] top-0 rounded-full transition-colors duration-150 ease-out motion-reduce:transition-none ${
                    dragging() ? "bg-foreground/65" : hovered() ? "bg-foreground/50" : "bg-foreground/35"
                  }`}
                  style={{
                    pointerEvents: "none",
                    width: expanded() ? 8 : 6,
                    height: thumb().height,
                    translate: [0, thumb().top],
                  }}
                />
              )}
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}
