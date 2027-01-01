import {
  Animated,
  AnimatedValue,
  cleanup,
  computed,
  context,
  effect,
  type ListRef,
  reduceMotion,
  signal,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { isAppForeground } from "../../components/index.ts";
import {
  buildSendFlightCurves,
  createSendFlightCoordinator,
  type FlightState,
  isSendFlightEligible,
  resolveFlightTargetBottom,
  SEND_FLIGHT_DURATION_MS,
  type SendFlightGeometry,
} from "../../stores/sendFlight.ts";
import {
  MessageText,
  type MessageTextProps,
  USER_BUBBLE_PADDING,
  USER_BUBBLE_RADIUS,
  userBubbleContentClass,
  userBubbleSurfaceClass,
} from "./Message.tsx";

const positiveSize = (value: number) => Number.isFinite(value) && value > 0;

async function measureOrigin(card: ViewRef, editor: ViewRef) {
  const [composer, input] = await Promise.all([card.measure(), editor.measure()]);
  if (!composer || !input || !positiveSize(input.bounds.size.height) || !positiveSize(composer.bounds.size.width))
    return null;
  return {
    composerWidth: composer.bounds.size.width,
    editorTop: input.pagePosition.y,
    editorHeight: input.bounds.size.height,
  };
}

interface FlightTarget {
  list: ListRef;
  topOffset: number | null;
  waiting: boolean;
}

interface Flight {
  geometry: SendFlightGeometry;
  body: MessageTextProps;
}

type Size = { width: number; height: number };
type Landing = { kind: "ready"; geometry: SendFlightGeometry } | { kind: "retry" } | { kind: "ineligible" };
type StateOrigin = ReturnType<typeof measureOrigin>;
type State = FlightState<StateOrigin, FlightTarget, Flight>;
type Measuring = Extract<State, { phase: "measuring" }>;
type Active = Extract<State, { phase: "active" }>;

async function measureLanding(
  pending: Measuring,
  container: ViewRef | undefined,
  row: ViewRef | undefined,
  bubble: ViewRef | undefined,
): Promise<Landing> {
  const { origin, target } = pending;
  const [start, body, list, item, end] = await Promise.all([
    origin,
    container?.measure(),
    target.list.measure(),
    row?.measure(),
    bubble?.measure(),
  ]);
  if (!start) return { kind: "ineligible" };
  if (
    !body ||
    !list ||
    !item ||
    !end ||
    !positiveSize(list.bounds.size.height) ||
    !positiveSize(list.bounds.size.width) ||
    !positiveSize(item.bounds.size.height)
  )
    return { kind: "retry" };
  const { width: endW, height: endH } = end.bounds.size;
  if (!positiveSize(endW) || !positiveSize(endH)) return { kind: "retry" };
  const endBottom = resolveFlightTargetBottom({
    listTop: list.pagePosition.y,
    listHeight: list.bounds.size.height,
    topOffset: target.topOffset,
    bubbleTop: end.pagePosition.y,
    rowTop: item.pagePosition.y,
    rowHeight: item.bounds.size.height,
    endH,
  });
  if (endBottom === null) return { kind: "retry" };
  const editorHeight = Math.max(44, Math.min(148, start.editorHeight + 4));
  const startH = Math.max(endH, Math.min(editorHeight, endH + 8));
  const geometry = {
    startW: Math.max(endW, start.composerWidth),
    startBottom: start.editorTop - body.pagePosition.y - 2 + startH,
    endRight: end.pagePosition.x + endW - body.pagePosition.x,
    endBottom: endBottom - body.pagePosition.y,
    endW,
    endH,
  };
  return isSendFlightEligible(geometry) ? { kind: "ready", geometry } : { kind: "ineligible" };
}

// Scope lifetime follows SessionBody, not the warm list/editor slots it retains.
export function createSendFlightScope(container: () => ViewRef | undefined) {
  const state = signal<State | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryFrame: number | null = null;
  let onMeasureTimeout: (() => void) | undefined;
  let containerSize: Size | undefined;
  let flightContainerSize: Size | undefined;
  const coordinator = createSendFlightCoordinator<StateOrigin, FlightTarget, Flight>((next) => {
    clearTimeout(timer);
    if (retryFrame !== null) cancelAnimationFrame(retryFrame);
    retryFrame = null;
    onMeasureTimeout = undefined;
    if (!next || next.phase === "origin") flightContainerSize = undefined;
    else flightContainerSize ??= containerSize;
    // Cover missing native layout and animation completion callbacks as well as late measurements.
    if (next) {
      const delay = next.phase === "active" ? SEND_FLIGHT_DURATION_MS + 450 : Math.max(0, next.expiresAt - Date.now());
      timer = setTimeout(() => {
        if (untracked(state) !== next) return;
        if (onMeasureTimeout) onMeasureTimeout();
        else coordinator.cancel(next.generation);
      }, delay);
    }
    state.set(next);
  });
  cleanup(coordinator.cancelAll);
  return {
    state,
    begin(threadId: string, id: string, card: ViewRef | undefined, editor: ViewRef | undefined) {
      if (!card || !editor || reduceMotion() || !isAppForeground()) return;
      const origin = measureOrigin(card, editor).catch(() => null);
      const gen = coordinator.beginOrigin(threadId, id, origin, Date.now());
      return () => coordinator.releaseOrigin(gen);
    },
    arm(threadId: string, id: string, target: FlightTarget) {
      coordinator.armEvent(threadId, id, target, Date.now());
    },
    match(threadId: string, id: string, waiting: boolean) {
      const current = state();
      if (!current || current.phase === "origin" || current.threadId !== threadId || current.messageId !== id)
        return null;
      const queued = current.phase === "measuring" ? current.target.waiting : current.waiting;
      return queued === waiting ? current.generation : null;
    },
    onContainerLayout(size: Size) {
      if (!positiveSize(size.width) || !positiveSize(size.height)) return;
      containerSize = size;
      const current = untracked(state);
      if (!current || current.phase === "origin") return;
      if (!flightContainerSize) {
        flightContainerSize = size;
        return;
      }
      if (
        Math.abs(size.width - flightContainerSize.width) > 1 ||
        Math.abs(size.height - flightContainerSize.height) > 1
      ) {
        coordinator.cancelAll();
      }
    },
    onBubbleLayout(gen: number, size: Size) {
      const current = untracked(state);
      if (current?.phase !== "active" || current.generation !== gen) return;
      const { endW, endH } = current.flight.geometry;
      if (Math.abs(size.width - endW) > 2 || Math.abs(size.height - endH) > 2) coordinator.cancel(gen);
    },
    measure(
      gen: number,
      getRow: () => ViewRef | undefined,
      getBubble: () => ViewRef | undefined,
      snapshot: () => MessageTextProps,
      fallback: () => void,
    ) {
      const pending = untracked(state);
      if (pending?.phase !== "measuring" || pending.generation !== gen || onMeasureTimeout) return;
      const failed = () => {
        if (untracked(state) !== pending) return;
        coordinator.cancel(gen);
        fallback();
      };
      onMeasureTimeout = failed;
      let stablePoint: { endRight: number; endBottom: number } | undefined;
      const attempt = () => {
        if (untracked(state) !== pending) return;
        retryFrame = null;
        void measureLanding(pending, container(), getRow(), getBubble())
          .then((result) => {
            if (untracked(state) !== pending) return;
            const now = Date.now();
            if (result.kind === "retry") {
              stablePoint = undefined;
              if (now < pending.expiresAt - 16) {
                retryFrame = requestAnimationFrame(attempt);
                return;
              }
              return failed();
            }
            if (result.kind !== "ready" || now >= pending.expiresAt) return failed();
            // Unanchored rows may still be gliding the last ~16pt into place; require two adjacent matching frames.
            if (pending.target.topOffset === null) {
              const { endRight, endBottom } = result.geometry;
              const settled =
                stablePoint !== undefined &&
                Math.abs(endRight - stablePoint.endRight) <= 1 &&
                Math.abs(endBottom - stablePoint.endBottom) <= 1;
              if (!settled) {
                stablePoint = { endRight, endBottom };
                if (now < pending.expiresAt - 16) {
                  retryFrame = requestAnimationFrame(attempt);
                  return;
                }
                return failed();
              }
            }
            coordinator.startActive(gen, { geometry: result.geometry, body: snapshot() }, now);
          })
          .catch(failed);
      };
      attempt();
    },
    cancel: coordinator.cancel,
    cancelMessage: coordinator.cancelMessage,
    cancelStartedMessage: coordinator.cancelStartedMessage,
    cancelThread: coordinator.cancelThread,
  };
}
type Scope = ReturnType<typeof createSendFlightScope>;
export const sendFlightScope = context<Scope | null>(null);
export interface FlightRow {
  scope: Scope;
  row: () => ViewRef | undefined;
}

export function SendFlightOverlay(props: { threadId: string }) {
  const scope = sendFlightScope();
  if (!scope) return null;
  const threadId = computed(() => props.threadId);
  effect(() => {
    const id = threadId();
    if (reduceMotion() || !isAppForeground()) scope.cancelThread(id);
    cleanup(() => scope.cancelThread(id));
  });
  const flights = () => {
    const current = scope.state();
    return current?.phase === "active" && current.threadId === props.threadId ? [current] : [];
  };
  return (
    <View class="pointer-events-none absolute inset-0 z-30 overflow-hidden" disabled accessibilityElementsHidden>
      <Each of={flights()} key={(entry) => entry.generation}>
        {(entry) => <FlyingBubble active={entry()} onDone={scope.cancel} />}
      </Each>
    </View>
  );
}

function FlyingBubble(props: { active: Active; onDone: (gen: number) => void }) {
  const {
    generation,
    waiting,
    flight: { geometry, body },
  } = props.active;
  const { startW, endRight, endW, endBottom, endH } = geometry;
  const curves = buildSendFlightCurves(geometry);
  const progress = new AnimatedValue(0);
  const slideX = progress.interpolate(curves.slideX);
  const ty = progress.interpolate(curves.translateY);
  const scale = progress.interpolate(curves.scale);
  const done = () => props.onDone(generation);
  const motion = Animated.timing(progress, { toValue: 1, duration: SEND_FLIGHT_DURATION_MS, easing: "linear" });
  let started = false;
  cleanup(() => motion.stop());
  return (
    <View
      class={USER_BUBBLE_RADIUS}
      style={{
        position: "absolute",
        userSelect: "none",
        left: endRight - startW,
        top: endBottom - endH,
        width: startW,
        height: endH,
        overflow: "hidden",
        transformOrigin: "100% 100%",
        transform: [{ translateY: ty }, { scale }],
      }}
      onLayout={() => {
        if (started) return;
        started = true;
        void motion.start().then(done, done);
      }}
    >
      <View
        class={`${USER_BUBBLE_RADIUS} ${userBubbleSurfaceClass(waiting)}`}
        style={{ width: startW, height: endH, overflow: "hidden", transform: [{ translateX: slideX }] }}
      >
        <View class={`${USER_BUBBLE_PADDING} ${userBubbleContentClass(waiting)}`} style={{ width: endW, height: endH }}>
          <MessageText {...body} />
        </View>
      </View>
    </View>
  );
}
