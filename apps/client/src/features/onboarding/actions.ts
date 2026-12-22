// Re-exports onboarding reactive state from `stores/onboardingState.ts` so platform shells never import `features/`.
export {
  activeOnboardingMode,
  closeOnboardingReplay,
  firstLaunchDismissed,
  onboardingManualMode,
  onboardingOpen,
  openOnboardingConnect,
  openOnboardingReplay,
} from "../../stores/onboardingState.ts";
