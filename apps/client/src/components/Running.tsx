// Running marks: `DotMatrix` (running conversations in the sidebar and busy indicators) draws an accent-tinted ring
// with a smoothly orbiting, stretching foreground arc driven natively by shared `AnimatedValue`s (zero JS ticks);
// `ThinkingOrb` (a model at work: thinking before anything shows, a running delegation) is a dotted sphere of particles
// running on tilted orbits; `ShimmerText` (a running tool's command) has a light sweep across it. All loops pause when
// offscreen, when the window is closed or inactive, or with reduced motion.
import {
  Animated,
  AnimatedValue,
  Canvas,
  cleanup,
  colorScheme,
  computed,
  Easing,
  effect,
  lifecycle,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { contentVisible } from "../platform/visibility.ts";
import { ACCENTS } from "../stores/theme.ts";
import { accent as selectedAccent, windowOpen } from "../stores/ui.ts";
import {
  RING_DELTA_HALF_SPAN,
  RING_MIN_HALF_SPAN,
  RING_PERIOD_MS,
  RING_STILL_END_ANGLE,
  RING_STILL_START_ANGLE,
  RING_TRACK_ALPHA,
  runningRingGeometry,
} from "./runningRing.ts";
import { ORB_STILL_SECONDS, projectThinkingOrb } from "./thinkingOrb.ts";

/** The active accent color (`primary` in the built/selected theme), light and dark. */
const accent = () => {
  const chosen = ACCENTS.find((a) => a.id === selectedAccent()) ?? ACCENTS[0]!;
  return colorScheme() === "dark" ? chosen.dark.color : chosen.light.color;
};

/** Whether the app window is open and active in the foreground. */
const appForeground = () => windowOpen() && lifecycle() === "active";

/** A clock shared by every mark that uses it, so marks shown later join in step. It ticks every `frameMs` while a
 * mark shows, the window is active, and motion is allowed. */
function sharedClock(frameMs: number) {
  const now = signal(0);
  let users = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const use = () => {
    const visible = contentVisible();
    effect(() => {
      if (!visible() || !appForeground() || reduceMotion()) return;
      users++;
      if (timer === null) {
        // The first mark starts from now, not from when the clock last stopped.
        now.set(Date.now());
        timer = setInterval(() => now.set(Date.now()), frameMs);
      }
      cleanup(() => {
        users--;
        if (users === 0 && timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      });
    });
    return visible;
  };
  return { now, use };
}

const TAU = Math.PI * 2;
const RING_STRETCH_EASING = Easing.bezier(0.42, 0, 0.58, 1);
const ringOrbit = new AnimatedValue(0);
const ringStretch = new AnimatedValue(0);
const ringHalfSpan = ringStretch.mul(RING_DELTA_HALF_SPAN).add(RING_MIN_HALF_SPAN);
const ringStartAngle = ringOrbit.sub(ringHalfSpan);
const ringEndAngle = ringOrbit.add(ringHalfSpan);

let ringUsers = 0;
let ringLoop: { start(): Promise<unknown>; stop(): void } | null = null;

function useRingAnimation() {
  const visible = contentVisible();
  effect(() => {
    if (!visible() || !appForeground() || reduceMotion()) return;
    ringUsers++;
    if (ringLoop === null) {
      ringOrbit.set(0);
      ringStretch.set(0);
      ringLoop = Animated.loop(
        Animated.parallel([
          Animated.timing(ringOrbit, {
            toValue: TAU,
            duration: RING_PERIOD_MS,
            easing: "linear",
            frameRate: 60,
          }),
          Animated.sequence([
            Animated.timing(ringStretch, {
              toValue: 1,
              duration: RING_PERIOD_MS / 2,
              easing: RING_STRETCH_EASING,
              frameRate: 60,
            }),
            Animated.timing(ringStretch, {
              toValue: 0,
              duration: RING_PERIOD_MS / 2,
              easing: RING_STRETCH_EASING,
              frameRate: 60,
            }),
          ]),
        ]),
        { resetBeforeIteration: true },
      );
      void ringLoop.start();
    }
    cleanup(() => {
      ringUsers--;
      if (ringUsers === 0 && ringLoop !== null) {
        ringLoop.stop();
        ringLoop = null;
      }
    });
  });
  return visible;
}

/** An accent-tinted running ring with a smoothly orbiting, stretching arc (`color`: override CSS color). */
export function DotMatrix(props: { size?: number; color?: string }) {
  const visible = useRingAnimation();
  const size = () => props.size ?? 12;
  return (
    <Canvas
      style={{ width: size(), height: size() }}
      draw={(cx, { width }) => {
        if (!visible()) return;
        const reduced = reduceMotion();
        const frame = runningRingGeometry(width);
        if (!frame) return;
        cx.strokeStyle = props.color ?? accent();
        cx.lineWidth = frame.lineWidth;
        cx.lineCap = "round";

        cx.globalAlpha = RING_TRACK_ALPHA;
        cx.beginPath();
        cx.arc(frame.center, frame.center, frame.radius, 0, TAU);
        cx.stroke();

        cx.globalAlpha = 1;
        cx.beginPath();
        cx.arc(
          frame.center,
          frame.center,
          frame.radius,
          reduced ? RING_STILL_START_ANGLE : ringStartAngle,
          reduced ? RING_STILL_END_ANGLE : ringEndAngle,
        );
        cx.stroke();
      }}
    />
  );
}

/** The light's width, how fast it crosses (points a second), the pause before it crosses again (ms), and the width
 * delta (points) that triggers re-timing the sweep speed. */
const SHIMMER_BAND = 96;
const SHIMMER_SPEED = 210;
const SHIMMER_PAUSE = 800;
const SHIMMER_RETIME_DELTA = 48;

/**
 * One line of text with a light sweeping across it, left to right, again and again: the text in `class`, the light
 * in `lightClass` (the same text, its color the light's). Shown only with motion allowed (the caller shows a word
 * instead with reduced motion). The light is a band of the lit copy, its edges faded, moving natively.
 */
export function ShimmerText(props: { text: string; class: string; lightClass: string }) {
  // The text's width as laid out, unrounded: the lit copy takes exactly it, so it lines up with the text and is cut
  // short (an ellipsis) where the text is.
  const width = signal(0);
  // Width used to time the active sweep; updated with hysteresis so tiny layout jitter never restarts the loop,
  // while large headline switches (e.g. short action verb <-> long reasoning summary) re-time and restart off-left.
  const sweepWidth = signal(0);
  const visible = contentVisible();
  // How far the light has crossed (0 to 1), over the text's current width.
  const progress = new AnimatedValue(0);
  const bandX = computed(() => progress.mul(width() + SHIMMER_BAND).sub(SHIMMER_BAND));
  const counterX = computed(() => bandX().mul(-1));
  effect(() => {
    const w = sweepWidth();
    if (!visible() || !appForeground() || w <= 0) return;
    progress.set(0);
    const sweep = Animated.loop(
      Animated.sequence([
        Animated.timing(progress, {
          toValue: 1,
          duration: ((w + SHIMMER_BAND) / SHIMMER_SPEED) * 1000,
          easing: "linear",
          frameRate: 30,
        }),
        Animated.delay(SHIMMER_PAUSE),
      ]),
      { resetBeforeIteration: true },
    );
    void sweep.start();
    cleanup(() => sweep.stop());
  });
  return (
    <View
      class="shrink overflow-hidden"
      onLayout={({ bounds }) => {
        const w = bounds.size.width;
        width.set(w);
        if (w > 0) {
          const prev = untracked(sweepWidth);
          if (prev === 0 || Math.abs(w - prev) >= SHIMMER_RETIME_DELTA) sweepWidth.set(w);
        }
      }}
    >
      <Text class={`line-clamp-1 ${props.class}`}>{props.text}</Text>
      <If when={sweepWidth() > 0}>
        <View
          class="absolute bottom-0 left-0 top-0 overflow-hidden"
          style={{
            pointerEvents: "none",
            width: SHIMMER_BAND,
            transform: [{ translateX: bandX() }],
            maskImage: "linear-gradient(90deg, transparent, #000 50%, transparent)",
          }}
        >
          {/* Held still under the moving band: the lit copy lines up with the text. */}
          <Text
            class={`line-clamp-1 ${props.lightClass}`}
            style={{ width: width(), transform: [{ translateX: counterX() }] }}
          >
            {props.text}
          </Text>
        </View>
      </If>
    </View>
  );
}

/** ~30fps clock shared by mounted thinking orbs. */
const orbs = sharedClock(33);
const ORB_EPOCH = Date.now();

/** A model thinking before anything shows: particles running on tilted orbits around a dotted sphere. */
export function ThinkingOrb(props: { size?: number }) {
  const visible = orbs.use();
  const size = () => props.size ?? 24;
  return (
    <Canvas
      style={{ width: size(), height: size() }}
      draw={(cx, { width }) => {
        if (!visible()) return;
        const elapsed = reduceMotion() ? ORB_STILL_SECONDS : (orbs.now() - ORB_EPOCH) / 1000;
        const dark = colorScheme() === "dark";
        for (const p of projectThinkingOrb(width, elapsed)) {
          // Harmonize monochrome ink with Suco's foreground/background tones in both themes.
          const tone = Math.round(dark ? 88 + p.ink * 158 : 20 + (1 - p.ink) * 182);
          cx.fillStyle = `rgb(${tone}, ${tone}, ${tone})`;
          cx.globalAlpha = p.alpha;
          cx.beginPath();
          cx.arc(p.x, p.y, p.radius, 0, TAU);
          cx.fill();
        }
      }}
    />
  );
}
