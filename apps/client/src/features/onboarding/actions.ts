// Onboarding open/replay/connect state shared by OnboardingDialog, HomeView, Settings, AppShell, native menus, and tray.
// Replay and connect modes never modify `settings.onboarded`.
import { computed, signal } from "nsh";
import { onOrchestrationReset, orchestration, orchestrationSync } from "../../stores/host.ts";
import type { OnboardingMode } from "../../stores/onboarding.ts";

/** Manual onboarding entry: `"replay"` (Settings › About, Step 1) or `"connect"` (Home banner, Step 3). */
export const onboardingManualMode = signal<"replay" | "connect" | null>(null);

/** Local per-session guard so first-launch dismiss feels instant and never traps the user if Host is offline. */
export const firstLaunchDismissed = signal(false);

onOrchestrationReset(() => {
  firstLaunchDismissed.set(false);
});

/** Active onboarding mode (`"first_launch"` | `"replay"` | `"connect"`), or `null` when closed. */
export const activeOnboardingMode = computed<OnboardingMode | null>(() => {
  const manual = onboardingManualMode();
  if (manual) return manual;
  if (orchestrationSync().loaded && !orchestration().settings.onboarded && !firstLaunchDismissed()) {
    return "first_launch";
  }
  return null;
});

/** True while full-window onboarding takes over the main window (gates app shortcuts, menus, and tray actions). */
export const onboardingOpen = computed(() => activeOnboardingMode() !== null);

export function openOnboardingReplay(): void {
  onboardingManualMode.set("replay");
}

/** Opens Step 3 directly from the Home view to connect a local Provider without touching `onboarded` or Steps 1–2. */
export function openOnboardingConnect(): void {
  onboardingManualMode.set("connect");
}

export function closeOnboardingReplay(): void {
  onboardingManualMode.set(null);
}
