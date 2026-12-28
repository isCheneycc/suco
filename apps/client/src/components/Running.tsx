// Running marks: `DotMatrix` (running conversations in the sidebar and busy indicators) draws an accent-tinted ring
// with a smoothly orbiting, stretching foreground arc driven natively by shared `AnimatedValue`s (zero JS ticks);
// `ThinkingOrb` (a model at work: thinking before anything shows, a running delegation) renders dotted tilted orbits
// and orbiting particles driven natively by a shared `AnimatedValue` (zero JS ticks); `ShimmerText` (a running tool's
// command) has a light sweep across it. All loops pause when offscreen, when the window is closed or inactive, or with
// reduced motion.
import {
  Animated,
  AnimatedValue,
  Canvas,
  cleanup,
  colorScheme,
  computed,
  Easing,
  effect,
  type JSX,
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
import { ORB_CYCLE_MS, ORB_STILL_SECONDS, projectThinkingOrb, thinkingOrbRings } from "./thinkingOrb.ts";

/** The active accent color (`primary` in the built/selected theme), light and dark. */
const accent = () => {
  const chosen = ACCENTS.find((a) => a.id === selectedAccent()) ?? ACCENTS[0]!;
  return colorScheme() === "dark" ? chosen.dark.color : chosen.light.color;
};

/** Whether the app window is open and active in the foreground. */
export const isAppForeground = () => windowOpen() && lifecycle() === "active";
const appForeground = isAppForeground;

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
const SHIMMER_CONTINUOUS_SWEEP_MS = 1600;
const SHIMMER_MASK = "linear-gradient(90deg, transparent, #000 50%, transparent)";

const shimmerPhase = new AnimatedValue(0);
let shimmerUsers = 0;
let shimmerLoop: { start(): Promise<unknown>; stop(): void } | null = null;

function useShimmerPhase(active: () => boolean) {
  const visible = contentVisible();
  // Converge playback conditions into a boolean `computed` so high-frequency row updates
  // (e.g. 16ms `messageRows.patch`) never re-run the loop effect or reset phase while still active.
  const playing = computed(() => active() && visible() && appForeground() && !reduceMotion());
  effect(() => {
    if (!playing()) return;
    shimmerUsers++;
    if (shimmerLoop === null) {
      shimmerPhase.set(0);
      shimmerLoop = Animated.loop(
        Animated.sequence([
          Animated.timing(shimmerPhase, {
            toValue: 1,
            duration: SHIMMER_CONTINUOUS_SWEEP_MS,
            easing: "linear",
            frameRate: 30,
          }),
          Animated.delay(SHIMMER_PAUSE),
        ]),
        { resetBeforeIteration: true },
      );
      void shimmerLoop.start();
    }
    cleanup(() => {
      shimmerUsers--;
      if (shimmerUsers === 0 && shimmerLoop !== null) {
        shimmerLoop.stop();
        shimmerLoop = null;
      }
    });
  });
  return playing;
}

/**
 * Single-line continuous shimmer surface reusing the exact mask geometry of `ShimmerText`, driven by a shared
 * continuous phase that never resets when the rendered text or laid-out width changes.
 */
export function ContinuousShimmer(props: {
  active: boolean;
  baseClass: string;
  lightClass: string;
  render: (textClass: () => string) => JSX.Element;
}) {
  const width = signal(0);
  const height = signal(0);
  const playing = useShimmerPhase(() => props.active);
  const showLit = computed(() => playing() && width() > 0);
  const bandX = computed(() => shimmerPhase.mul(width() + SHIMMER_BAND).sub(SHIMMER_BAND));
  const counterX = computed(() => bandX().mul(-1));
  return (
    <View
      class="min-w-0 shrink overflow-hidden"
      onLayout={({ bounds }) => {
        width.set(bounds.size.width);
        height.set(bounds.size.height);
      }}
    >
      <View class="min-w-0 shrink flex-row items-center">{props.render(() => props.baseClass)}</View>
      <If when={showLit()}>
        <View
          class="absolute bottom-0 left-0 top-0 overflow-hidden"
          style={{
            pointerEvents: "none",
            width: SHIMMER_BAND,
            transform: [{ translateX: bandX() }],
            maskImage: SHIMMER_MASK,
          }}
        >
          <View
            class="flex-row items-center"
            style={{ width: width(), height: height(), transform: [{ translateX: counterX() }] }}
          >
            {props.render(() => props.lightClass)}
          </View>
        </View>
      </If>
    </View>
  );
}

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
            maskImage: SHIMMER_MASK,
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

const orbCycle = new AnimatedValue(0);
const orbWobble = orbCycle.interpolate({
  inputRange: [0, 0.5, 1],
  outputRange: [-0.12, 0.12, -0.12],
});

let orbUsers = 0;
let orbLoop: { start(): Promise<unknown>; stop(): void } | null = null;

function useOrbAnimation() {
  const visible = contentVisible();
  effect(() => {
    if (!visible() || !appForeground() || reduceMotion()) return;
    orbUsers++;
    if (orbLoop === null) {
      orbCycle.set(0);
      orbLoop = Animated.loop(
        Animated.timing(orbCycle, {
          toValue: 1,
          duration: ORB_CYCLE_MS,
          easing: "linear",
          frameRate: 30,
        }),
        { resetBeforeIteration: true },
      );
      void orbLoop.start();
    }
    cleanup(() => {
      orbUsers--;
      if (orbUsers === 0 && orbLoop !== null) {
        orbLoop.stop();
        orbLoop = null;
      }
    });
  });
  return visible;
}

const orbTone = (dark: boolean, ink: number) => {
  const tone = Math.round(dark ? 88 + ink * 158 : 20 + (1 - ink) * 182);
  return `rgb(${tone}, ${tone}, ${tone})`;
};

/** A model thinking before anything shows: particles running on tilted orbits around a dotted sphere (zero JS ticks). */
export function ThinkingOrb(props: { size?: number }) {
  const visible = useOrbAnimation();
  const size = () => props.size ?? 24;
  return (
    <Canvas
      style={{ width: size(), height: size() }}
      draw={(cx, { width }) => {
        if (!visible()) return;
        const dark = colorScheme() === "dark";
        if (reduceMotion()) {
          for (const p of projectThinkingOrb(width, ORB_STILL_SECONDS)) {
            cx.fillStyle = orbTone(dark, p.ink);
            cx.globalAlpha = p.alpha;
            cx.beginPath();
            cx.arc(p.x, p.y, p.radius, 0, TAU);
            cx.fill();
          }
          return;
        }
        const center = width / 2;
        const traceColor = orbTone(dark, 0.46);
        for (const ring of thinkingOrbRings(width)) {
          const tilt = orbWobble.add(ring.tilt);
          cx.save();
          cx.translate(center, center);
          cx.rotate(tilt);
          cx.scale(1, ring.aspect);
          cx.strokeStyle = traceColor;
          cx.lineWidth = ring.traceWidth;
          cx.lineCap = "round";
          cx.setLineDash([...ring.traceDash]);
          cx.globalAlpha = ring.traceAlpha;
          cx.beginPath();
          cx.arc(0, 0, ring.radius, 0, TAU);
          cx.stroke();
          cx.restore();

          const fillColor = orbTone(dark, ring.ink);
          for (let m = 0; m < ring.particleCount; m++) {
            const basePhase = ring.phaseOffset + (m / ring.particleCount) * TAU;
            const angle = orbCycle.mul(ring.turns * TAU).add(basePhase);
            const phaseNorm = orbCycle
              .mul(ring.turns)
              .add(basePhase / TAU)
              .mod(1);
            const depthAlpha = phaseNorm.interpolate({
              inputRange: [0, 0.25, 0.5, 0.75, 1],
              outputRange: [0.68, 1, 0.68, 0.34, 0.68],
            });
            cx.save();
            cx.translate(center, center);
            cx.rotate(tilt);
            cx.scale(1, ring.aspect);
            cx.rotate(angle);
            cx.translate(ring.radius, 0);
            cx.rotate(angle.mul(-1));
            cx.scale(1, 1 / ring.aspect);
            cx.fillStyle = fillColor;
            cx.globalAlpha = depthAlpha;
            cx.beginPath();
            cx.arc(0, 0, ring.particleRadius, 0, TAU);
            cx.fill();
            cx.restore();
          }
        }
      }}
    />
  );
}
