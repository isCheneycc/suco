import { context } from "nsh";

// A retained subtree is still mounted. Its manual timers and resource effects need to know
// when it is offscreen even though NSH already pauses native animations.
export const contentVisible = context<() => boolean>(() => true);
