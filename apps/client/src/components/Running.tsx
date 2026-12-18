// Running marks: `DotMatrix` (running conversations in the sidebar and busy indicators) draws an accent-tinted ring
// with a smoothly orbiting, stretching foreground arc; `ThinkingOrb` (a model at work: thinking before anything shows,
// a running delegation) is a dotted sphere of particles running on tilted orbits; `ShimmerText` (a running tool's
// command) has a light sweep across it. A shared clock drives each canvas kind, so marks shown later join in step;
// with reduced motion they stand still.
import {
  Animated,
  AnimatedValue,
  Canvas,
  cleanup,
  colorScheme,
  effect,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { contentVisible } from "../platform/visibility.ts";
import { ACCENTS } from "../stores/theme.ts";
import { accent as selectedAccent } from "../stores/ui.ts";
import { RING_TRACK_ALPHA, sampleRunningRing } from "./runningRing.ts";
import { ORB_STILL_SECONDS, projectThinkingOrb } from "./thinkingOrb.ts";

const RING_FRAME_MS = 16;
/** The active accent color (`primary` in the built/selected theme), light and dark. */
const accent = () => {
  const chosen = ACCENTS.find((a) => a.id === selectedAccent()) ?? ACCENTS[0]!;
  return colorScheme() === "dark" ? chosen.dark.color : chosen.light.color;
};

/** A clock shared by every mark that uses it, so marks shown later join in step. It ticks every `frameMs` while a
 * mark shows and motion is allowed: with reduced motion it stops (the marks stand still), and starts again when the
 * setting changes back. */
function sharedClock(frameMs: number) {
  const now = signal(0);
  let users = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const use = () => {
    const visible = contentVisible();
    effect(() => {
      if (!visible() || reduceMotion()) return;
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

const rings = sharedClock(RING_FRAME_MS);
const RING_EPOCH = Date.now();

const TAU = Math.PI * 2;

/** An accent-tinted running ring with a smoothly orbiting, stretching arc (`color`: override CSS color). */
export function DotMatrix(props: { size?: number; color?: string }) {
  const visible = rings.use();
  const size = () => props.size ?? 12;
  return (
    <Canvas
      style={{ width: size(), height: size() }}
      draw={(cx, { width }) => {
        if (!visible()) return;
        const frame = sampleRunningRing(width, rings.now() - RING_EPOCH, reduceMotion());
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
        cx.arc(frame.center, frame.center, frame.radius, frame.startAngle, frame.endAngle);
        cx.stroke();
      }}
    />
  );
}

/** The light's width, how fast it crosses (points a second), and the pause before it crosses again (ms). */
const SHIMMER_BAND = 96;
const SHIMMER_SPEED = 210;
const SHIMMER_PAUSE = 800;

/**
 * One line of text with a light sweeping across it, left to right, again and again: the text in `class`, the light
 * in `lightClass` (the same text, its color the light's). Shown only with motion allowed (the caller shows a word
 * instead with reduced motion). The light is a band of the lit copy, its edges faded, moving natively.
 */
export function ShimmerText(props: { text: string; class: string; lightClass: string }) {
  // The text's width as laid out, unrounded: the lit copy takes exactly it, so it lines up with the text and is cut
  // short (an ellipsis) where the text is.
  const width = signal(0);
  const measured = signal(false);
  const visible = contentVisible();
  // How far the light has crossed (0 to 1), over the text's current width: a width that changes (a longer command)
  // stretches the sweep instead of restarting it.
  const progress = new AnimatedValue(0);
  const x = () => progress.mul(width() + SHIMMER_BAND).sub(SHIMMER_BAND);
  effect(() => {
    if (!visible() || !measured()) return;
    const w = untracked(width);
    progress.set(0);
    const sweep = Animated.loop(
      Animated.sequence([
        Animated.timing(progress, {
          toValue: 1,
          duration: ((w + SHIMMER_BAND) / SHIMMER_SPEED) * 1000,
          easing: "linear",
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
      class="shrink"
      onLayout={({ bounds }) => {
        width.set(bounds.size.width);
        if (bounds.size.width > 0) measured.set(true);
      }}
    >
      <Text class={`line-clamp-1 ${props.class}`}>{props.text}</Text>
      <If when={measured()}>
        <View
          class="absolute bottom-0 left-0 top-0 overflow-hidden"
          style={{
            pointerEvents: "none",
            width: SHIMMER_BAND,
            transform: [{ translateX: x() }],
            maskImage: "linear-gradient(90deg, transparent, #000 50%, transparent)",
          }}
        >
          {/* Held still under the moving band: the lit copy lines up with the text. */}
          <Text
            class={`line-clamp-1 ${props.lightClass}`}
            style={{ width: width(), transform: [{ translateX: x().mul(-1) }] }}
          >
            {props.text}
          </Text>
        </View>
      </If>
    </View>
  );
}

/** ~30fps clock shared by all `ThinkingOrb` marks; separate from the slower grid clock above. */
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
