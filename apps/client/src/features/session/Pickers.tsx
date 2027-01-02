// The composer's model and permission controls. Any ready provider's models are listed; switching
// a conversation to the other provider hands it the history.
import { uiText } from "../../platform/fonts.ts";
import {
  Animated,
  AnimatedValue,
  cleanup,
  colorScheme,
  computed,
  effect,
  type JSX,
  keymap,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { Button, Slider } from "nsh/base";
import {
  resolveEffectiveDefaultEffort,
  resolvePermissionMode,
  SelectablePermissionMode,
  type EffectiveDefaultEffortSource,
  type Effort,
  type ModelInfo,
  type ModelSelection,
  type PermissionMode,
  type ProviderId,
  type ProviderSnapshot,
} from "@suco/protocol/client";
import {
  Icon,
  type IconName,
  MenuDivider,
  MenuHeader,
  MenuRow,
  PanelDivider,
  PanelRow,
  PopupMenu,
  PopupPanel,
  ProviderIcon,
  RADIUS,
  SURFACE,
  TooltipText,
  useContinuousMotion,
  useSkeletonPulse,
} from "../../components/index.ts";
import { openSettings } from "../settings/actions.ts";
import { providerCache } from "../../platform/providerCache.ts";
import { availableFavorites, isFavorite } from "../../stores/favoriteModels.ts";
import {
  areAllCatalogModelsHidden,
  shouldShowUnlistedCurrentModel,
  visibleModelsForProvider,
} from "../../stores/hiddenModels.ts";
import { confirmExtraBilling, rememberSpeed, SpeedRow, speedIconFor, savedSpeed } from "./SpeedControl.tsx";
import { orchestration, providers } from "../../stores/host.ts";
import { modelDisplayName, modelNamePending } from "../../stores/modelNames.ts";
import { FAVORITES_TAB, resolveModelPickerTab } from "../../stores/modelPickerTab.ts";
import { effectiveModelProviders } from "../../stores/providerCache.ts";
import {
  describePermissionRestriction,
  enabledProviders,
  formatSupportedPermissionModes,
  isProviderReadyForWork,
  isProviderRebindPending,
  providerDisplayName,
  providerPendingSwitchDetail,
} from "../../stores/providerMeta.ts";
import {
  commitPreviewEffort,
  referenceModelForProvider,
  resolveModelSwitchEffort,
  titleDefaultEffort,
} from "../../stores/providerEfforts.ts";
import {
  favoriteModels,
  hiddenModels,
  modelPickerTab,
  providerEfforts,
  rememberModelPickerTab,
  rememberProviderEffort,
  rememberProviderEffortIfMissing,
  toggleFavoriteModel,
} from "../../stores/ui.ts";
import { carrySelection } from "../../stores/composerText.ts";
import { MODEL_PICKER_PREFERRED_HEIGHT, scrollWholePicker } from "../../components/popupLayout.ts";
import {
  activeCyberProgram,
  cyberProgramLabel,
  effortAt,
  effortCapsuleShadow,
  effortFlowSilkGradient,
  effortIndex,
  effortOrbPrimaryGradient,
  effortOrbSecondaryGradient,
  effortProgress,
  effortSheenGradient,
  effortSilkGradient,
  effortThumbShadow,
  effortTone,
  resolvedEffortForDisplay,
  visibleCyberPrograms,
} from "../../stores/effortPalette.ts";
import { t } from "../../platform/i18n.ts";

export const EFFORT_LABELS: Record<Effort, string> = {
  get low() {
    return t("picker.effort.low");
  },
  get medium() {
    return t("picker.effort.medium");
  },
  get high() {
    return t("picker.effort.high");
  },
  get xhigh() {
    return t("picker.effort.xhigh");
  },
  get max() {
    return t("picker.effort.max");
  },
  get ultra() {
    return t("picker.effort.ultra");
  },
};

export const PERMISSION_LABELS: Record<PermissionMode, string> = {
  get plan() {
    return t("picker.permission.plan");
  },
  get ask() {
    return t("picker.permission.ask");
  },
  get auto() {
    return t("picker.permission.auto");
  },
  get review() {
    return t("picker.permission.review");
  },
  get full() {
    return t("picker.permission.full");
  },
};
export const PERMISSION_ORDER: readonly PermissionMode[] = SelectablePermissionMode.options;

export function modelInfo(
  selection: Pick<ModelSelection, "provider" | "model">,
  liveOnly = false,
): ModelInfo | undefined {
  if (!liveOnly) {
    const fromEffective = activeProviders()
      .find((p) => p.provider === selection.provider)
      ?.models?.find((m) => m.id === selection.model);
    if (fromEffective) return fromEffective;
  }
  return providers()
    ?.find((p) => p.provider === selection.provider)
    ?.models?.find((m) => m.id === selection.model);
}

export function effectiveDefaultFor(
  provider: ProviderId,
  info: ModelInfo | undefined,
  modelId: string,
  overrides: Readonly<Record<string, Effort>> = orchestration().settings.effortOverrides,
  independentEffort = false,
): { effort: Effort | null; source: EffectiveDefaultEffortSource } {
  if (independentEffort) {
    const effort = titleDefaultEffort(provider, info);
    return { effort, source: effort !== null ? "provider_default" : "unspecified" };
  }
  return resolveEffectiveDefaultEffort({
    provider,
    model: info?.id ?? modelId,
    resolvedModel: info?.resolvedModel,
    modelKnown: info !== undefined,
    efforts: info?.efforts ?? [],
    defaultEffort: info?.defaultEffort ?? null,
    defaultEffortSource: info?.defaultEffortSource ?? null,
    overrides,
  });
}

/** A model's name, and its effort and speed tier when set. */
export function modelLabelParts(
  selection: ModelSelection,
  liveOnly = false,
  independentEffort = false,
): {
  name: string;
  detail: string;
  speedIcon: IconName | null;
} {
  const info = modelInfo(selection, liveOnly);
  const effort =
    selection.effort ??
    effectiveDefaultFor(
      selection.provider,
      info,
      selection.model,
      independentEffort ? {} : orchestration().settings.effortOverrides,
      independentEffort,
    ).effort;
  const speedIcon = selection.speed ? speedIconFor(selection.speed) : null;
  const speed =
    selection.speed && !speedIcon
      ? (info?.speeds.find((s) => s.id === selection.speed)?.label ?? selection.speed)
      : null;
  // In `liveOnly` mode (Settings › 默认模型), never consult `suco.modelNames` cache: show live catalog label or raw id (R2-3).
  if (liveOnly) {
    return {
      name: info?.label ?? selection.model,
      detail: [effort ? EFFORT_LABELS[effort] : null, speed].filter(Boolean).join(" "),
      speedIcon,
    };
  }
  // Until the catalog comes on a first launch, keep text empty so the trigger shows skeleton bars instead of flashing the id.
  if (modelNamePending(selection)) return { name: "", detail: "", speedIcon: null };
  return {
    name: modelDisplayName(selection),
    detail: [effort ? EFFORT_LABELS[effort] : null, speed].filter(Boolean).join(" "),
    speedIcon,
  };
}

export function withPreferredSpeed(selection: ModelSelection | null, liveOnly = false) {
  if (!selection) return null;
  const info = modelInfo(selection, liveOnly);
  if (!info) return selection;
  const speed = savedSpeed(selection.provider, info);
  return selection.speed === speed ? selection : { ...selection, speed };
}

/** Another model of a provider: effort follows settings overrides, per-provider memory and cross-provider inheritance; speed/cyber fit target. */
export function withModel(
  s: ModelSelection,
  provider: ProviderId,
  model: string,
  liveOnly = false,
  preview?: { effort?: Effort; speed?: string | null; cyber?: string | null },
  options?: { independentEffort?: boolean },
): ModelSelection | null {
  const snapshots = liveOnly ? liveActiveProviders() : activeProviders();
  const snap = snapshots.find((p) => p.provider === provider);
  const next = snap && isProviderReadyForWork(snap) ? snap.models?.find((m) => m.id === model) : undefined;
  if (!next) return null;
  const independentEffort = Boolean(options?.independentEffort);
  const currentInfo = modelInfo(s, liveOnly);
  const overrides = independentEffort ? undefined : untracked(() => orchestration().settings.effortOverrides);
  const currentEffort =
    s.effort ?? effectiveDefaultFor(s.provider, currentInfo, s.model, overrides ?? {}, independentEffort).effort;
  const carried = carrySelection(s, provider, model, next);
  const targetDefault = effectiveDefaultFor(provider, next, model, overrides ?? {}, independentEffort).effort;
  const switched = resolveModelSwitchEffort({
    fromProvider: s.provider,
    fromModel: s.model,
    fromExplicitEffort: s.effort,
    fromEffectiveEffort: currentEffort,
    fromEffortInherited: Boolean(s.effortInherited),
    targetProvider: provider,
    targetModel: next,
    remembered: independentEffort ? {} : untracked(providerEfforts),
    overrides,
  });
  const previewEffort = commitPreviewEffort(preview?.effort, next, targetDefault);
  const effort = previewEffort ?? switched.effort;
  const effortInherited = previewEffort !== undefined ? false : switched.effortInherited;
  let speed =
    (s.provider === provider && s.model === model) || independentEffort ? carried.speed : savedSpeed(provider, next);
  if (
    preview?.speed !== undefined &&
    (preview.speed === null || next.speeds.some((x) => x.id === preview.speed && x.available !== false))
  ) {
    speed = preview.speed;
  }
  let cyber = carried.cyber;
  if (preview?.cyber !== undefined) {
    const allowed = visibleCyberPrograms(next.cyberPrograms);
    if (preview.cyber !== null && allowed.includes(preview.cyber)) cyber = preview.cyber;
  }
  return {
    ...carried,
    effort,
    speed,
    ...(cyber !== undefined ? { cyber } : {}),
    ...(effortInherited ? { effortInherited: true } : {}),
  };
}

/** Asks once before turning on an extra-billing speed tier; `false` when the user declined. */
async function confirmSpeed(s: ModelSelection, speed: string | null, liveOnly = false): Promise<boolean> {
  const tier = speed ? modelInfo(s, liveOnly)?.speeds.find((x) => x.id === speed) : null;
  return !tier?.extraBilling || tier.available === false || (await confirmExtraBilling(tier));
}

/** Another speed tier (`null`: standard); a tier billed extra asks first. `null` when declined or the model changed. */
export async function withSpeed(
  source: ModelSelection | (() => ModelSelection | null),
  speed: string | null,
): Promise<ModelSelection | null> {
  const read = () => (typeof source === "function" ? source() : source);
  const before = read();
  if (!before || !(await confirmSpeed(before, speed))) return null;
  const after = read();
  if (!after || after.provider !== before.provider || after.model !== before.model) return null;
  if (speed && !modelInfo(after)?.speeds.some((x) => x.id === speed && x.available !== false)) return null;
  return { ...after, speed };
}

/** Why a provider's models cannot be chosen now, or `null` when they can (the onboarding's words for its states). */
function unavailableReason(snapshot: ProviderSnapshot): { text: string; detail?: string } | null {
  if (isProviderRebindPending(snapshot)) {
    return {
      text: t(snapshot.pendingSwitch!.reason === "account" ? "picker.accountChanged" : "picker.sourceChanged"),
      detail: providerPendingSwitchDetail(snapshot) ?? undefined,
    };
  }
  switch (snapshot.status.state) {
    case "ready":
      if (snapshot.discoveryError !== null)
        return { text: t("picker.readModelsFailed"), detail: snapshot.discoveryError };
      if (snapshot.models === null) return { text: t("picker.loadingModels") };
      return snapshot.models.length === 0 ? { text: t("picker.noModels") } : null;
    case "checking":
      return { text: t("picker.checking") };
    case "not_installed":
      return { text: t("picker.notInstalled") };
    case "not_logged_in":
      return { text: t("picker.notLoggedIn") };
    case "version_too_old":
      return { text: t("picker.versionTooOld") };
    case "error":
      return { text: t("picker.checkFailed"), detail: snapshot.status.message };
  }
}

/** Compact placeholder bars inside `PickerTrigger` while a known selection's catalog name is still loading. */
function PickerTriggerSkeletonBars() {
  const opacity = useSkeletonPulse();
  return (
    <View class="flex-row items-center gap-1.5" style={{ opacity }}>
      <View class="h-3 w-[72px] rounded-full bg-foreground/10" />
      <View class="h-3 w-[18px] rounded-full bg-foreground/10" />
    </View>
  );
}

/** Cold-start placeholder matching `PickerTrigger`'s height while providers and model catalogs are still loading. */
export function ModelPickerSkeleton() {
  const opacity = useSkeletonPulse();
  return (
    <View
      accessibilityLabel={t("picker.loadingModelsA11y")}
      class={`h-8 flex-row items-center gap-1.5 ${RADIUS.lg} px-2`}
      style={{ opacity }}
    >
      <View class="h-[14px] w-[14px] rounded-full bg-foreground/10" />
      <View class="h-3 w-[76px] rounded-full bg-foreground/10" />
      <View class="h-3 w-[18px] rounded-full bg-foreground/10" />
    </View>
  );
}

function PickerTrigger(props: {
  triggerRef?: (node: ViewRef) => void;
  text: string;
  /** After the text, dimmer: a model's effort and speed tier. */
  detail?: string;
  warning?: boolean;
  open?: boolean;
  provider?: ProviderId;
  icon?: IconName;
  /** Right before the text: a model's speed tier. */
  badge?: IconName | null;
  /** Model catalog still loading on first launch: show pulsing placeholder bars until the name arrives. */
  loading?: boolean;
  /** Keep short safety/mode triggers readable in narrow composers while longer pickers shrink first. */
  noShrink?: boolean;
}) {
  return (
    <View
      ref={(node) => props.triggerRef?.(node)}
      class={`min-h-8 ${props.noShrink ? "shrink-0" : "min-w-0 shrink"} flex-row items-center gap-1.5 ${RADIUS.lg} px-2 hover:bg-accent aria-expanded:bg-accent ${props.open ? "bg-accent" : ""}`}
    >
      <If when={props.provider}>{(provider) => <ProviderIcon provider={provider()} size={14} />}</If>
      <If when={props.badge}>{(badge) => <Icon name={badge()} size={12} class="text-muted-foreground" />}</If>
      <If when={props.icon}>
        {(icon) => <Icon name={icon()} size={16} class={props.warning ? "text-caution" : "text-muted-foreground"} />}
      </If>
      <If
        when={props.loading}
        else={
          <>
            <If when={props.text}>
              <Text
                class={`${props.noShrink ? "shrink-0" : "min-w-0 shrink"} line-clamp-1 ${uiText(13.5)} ${props.warning ? "text-caution" : "text-muted-foreground"}`}
              >
                {props.text}
              </Text>
            </If>
            <If when={props.detail}>{(detail) => <Text class={`${uiText(13.5)} text-faint`}>{detail()}</Text>}</If>
          </>
        }
      >
        <PickerTriggerSkeletonBars />
      </If>
      <Icon name="chevronDown" size={12} class={props.warning ? "text-caution opacity-70" : "text-faint"} />
    </View>
  );
}

const sliderNumericValue = (value: number | [number, number]): number => (Array.isArray(value) ? value[0] : value);

/** Continuous Liquid Silk GPU animation cycles (ms): linear silk ribbon + non-commensurate counter-drifting orbs. */
const EFFORT_SILK_DURATION_MS = 4800;
const EFFORT_ORB1_HALF_MS = 2100;
const EFFORT_ORB2_HALF_MS = 2800;

type CommitStatus = "applied" | "noop" | "failed";

/** 18pt thick capsule effort slider with Quiet Luxury mineral silk gradient and ambient glow. */
export function EffortSlider(props: {
  model: ModelInfo;
  modelKey: string;
  effort: Effort | null;
  defaultEffort: Effort | null;
  defaultEffortSource: EffectiveDefaultEffortSource;
  onChoose: (effort: Effort) => Promise<CommitStatus>;
  onReset?: () => void;
}) {
  const dragEffort = signal<Effort | null>(null);
  const pendingEffort = signal<{ modelKey: string; effort: Effort; seq: number } | null>(null);
  let commitSeq = 0;
  let disposed = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    disposed = true;
    clearTimeout(settleTimer);
  });

  effect(() => {
    const key = props.modelKey;
    const settled = props.effort;
    untracked(() => {
      const pending = pendingEffort();
      if (pending && (pending.modelKey !== key || pending.effort === settled)) {
        clearTimeout(settleTimer);
        pendingEffort.set(null);
      }
      if (dragEffort() !== null && !props.model.efforts.includes(dragEffort()!)) {
        dragEffort.set(null);
      }
    });
  });

  const shownEffort = (): Effort | null => {
    const dragged = dragEffort();
    if (dragged && props.model.efforts.includes(dragged)) return dragged;
    const pending = pendingEffort();
    if (pending && pending.modelKey === props.modelKey && props.model.efforts.includes(pending.effort)) {
      return pending.effort;
    }
    return resolvedEffortForDisplay(props.model.efforts, props.effort, props.defaultEffort);
  };

  const activeIdx = () => {
    const shown = shownEffort();
    return shown === null ? 0 : effortIndex(props.model.efforts, shown, props.defaultEffort);
  };
  const progress = () => effortProgress(activeIdx(), props.model.efforts.length);
  const tone = () => {
    const shown = shownEffort();
    return shown === null ? null : effortTone(shown, colorScheme());
  };
  const dragging = () => dragEffort() !== null;
  const singleTier = () => props.model.efforts.length <= 1;
  const fillWidth = signal(0);
  const fillMeasured = signal(false);
  const hasTone = computed(() => tone() !== null);
  const playing = useContinuousMotion(() => hasTone() && fillMeasured());

  // Layer 1: continuous seamless mineral silk ribbon (2x cycle width so translateX(0) == translateX(-cycleW)).
  const silkCycleW = () => Math.max(fillWidth(), 80);
  const silkPhase = new AnimatedValue(0);
  const silkX = () => silkPhase.mul(-silkCycleW());

  // Layer 2: primary pearlescent soft-light orb drifting left ↔ right.
  const orb1Phase = new AnimatedValue(0);
  const orb1X = () => orb1Phase.mul(Math.max(fillWidth() - 20, 8) + 18).sub(18);
  const orb1ScaleX = () => Math.max(1.2, (fillWidth() * 0.56) / 38);
  const orb1Opacity = orb1Phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.55, 0.92, 0.55] });
  const orb1ScaleY = orb1Phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.95, 1.12, 0.95] });

  // Layer 3: counter-drifting pearlescent orb blended with plus-lighter on a non-commensurate cycle.
  const orb2Phase = new AnimatedValue(0);
  const orb2X = () => {
    const startX = Math.max(fillWidth() - 16, 10);
    return orb2Phase.mul(-16 - startX).add(startX);
  };
  const orb2ScaleX = () => Math.max(1.0, (fillWidth() * 0.42) / 34);
  const orb2Opacity = orb2Phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.38, 0.78, 0.38] });
  const orb2ScaleY = orb2Phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [1.05, 0.92, 1.05] });

  effect(() => {
    if (!playing()) return;
    silkPhase.set(0);
    orb1Phase.set(0);
    orb2Phase.set(0);
    const silkLoop = Animated.loop(
      Animated.timing(silkPhase, { toValue: 1, duration: EFFORT_SILK_DURATION_MS, easing: "linear", frameRate: 30 }),
      { resetBeforeIteration: true },
    );
    const orb1Loop = Animated.loop(
      Animated.sequence([
        Animated.timing(orb1Phase, { toValue: 1, duration: EFFORT_ORB1_HALF_MS, easing: "easeInOut", frameRate: 30 }),
        Animated.timing(orb1Phase, { toValue: 0, duration: EFFORT_ORB1_HALF_MS, easing: "easeInOut", frameRate: 30 }),
      ]),
    );
    const orb2Loop = Animated.loop(
      Animated.sequence([
        Animated.timing(orb2Phase, { toValue: 1, duration: EFFORT_ORB2_HALF_MS, easing: "easeInOut", frameRate: 30 }),
        Animated.timing(orb2Phase, { toValue: 0, duration: EFFORT_ORB2_HALF_MS, easing: "easeInOut", frameRate: 30 }),
      ]),
    );
    void silkLoop.start();
    void orb1Loop.start();
    void orb2Loop.start();
    cleanup(() => {
      silkLoop.stop();
      orb1Loop.stop();
      orb2Loop.stop();
    });
  });

  const commit = (next: Effort) => {
    const seq = ++commitSeq;
    const key = props.modelKey;
    clearTimeout(settleTimer);
    dragEffort.set(null);
    pendingEffort.set({ modelKey: key, effort: next, seq });
    void props.onChoose(next).then((status) => {
      if (disposed) return;
      const cur = pendingEffort();
      if (!cur || cur.seq !== seq) return;
      if (status !== "applied" || props.effort === next) {
        pendingEffort.set(null);
        return;
      }
      // Applied commits normally arrive on the same or next WS tick; clear if a caller never echoes the change.
      settleTimer = setTimeout(() => {
        if (!disposed && pendingEffort()?.seq === seq) pendingEffort.set(null);
      }, 1000);
    });
  };

  return (
    <View class="gap-1.5 py-2">
      <View class="flex-row items-center justify-between px-2.5">
        <Text class="text-[13px] font-medium text-popover-foreground">{t("picker.reasoningEffort")}</Text>
        <If when={props.onReset && props.effort !== null}>
          <Button
            accessibilityLabel={t("common.restoreDefault")}
            onPress={() => props.onReset?.()}
            class="rounded px-1 hover:bg-accent"
          >
            <Text class="text-xs text-muted-foreground">{t("common.restoreDefault")}</Text>
          </Button>
        </If>
        <If when={shownEffort() === null && !(props.onReset && props.effort !== null)}>
          <Text class="text-xs text-faint">{t("picker.default")}</Text>
        </If>
      </View>

      {/* Thick 18pt capsule track with unclipped ambient glow and native Slider hit/drag/keyboard behavior. */}
      <View class="relative mx-2.5 h-7 justify-center">
        {/* Recessed track rail with subtle step tick dots aligned to thumb stops (x=18pt..width-9pt). */}
        <View
          class="absolute inset-x-0 top-[5px] h-[18px] rounded-full bg-foreground/[0.08] dark:bg-white/[0.09]"
          style={{
            boxShadow:
              colorScheme() === "dark"
                ? "inset 0 1px 2px rgba(0, 0, 0, 0.45), inset 0 0 0 0.5px rgba(255, 255, 255, 0.06)"
                : "inset 0 1px 2px rgba(0, 0, 0, 0.1), inset 0 0 0 0.5px rgba(0, 0, 0, 0.06)",
          }}
        >
          <If when={!singleTier()}>
            <View class="h-full flex-row items-center justify-between pl-[16px] pr-[7px]">
              <Each of={props.model.efforts}>
                {() => <View class="size-[4px] rounded-full bg-foreground/20 dark:bg-white/20" />}
              </Each>
            </View>
          </If>
        </View>

        {/* Filled silk gradient capsule: shown when a concrete effort is active; omitted when provider default is unspecified. */}
        <If when={tone()}>
          {(activeTone) => (
            <View class="absolute inset-x-0 top-[5px] h-[18px] flex-row items-center">
              <View
                class="relative h-[18px] rounded-full"
                onLayout={({ bounds }) => {
                  fillWidth.set(bounds.size.width);
                  if (bounds.size.width > 0 && !untracked(fillMeasured)) fillMeasured.set(true);
                }}
                style={{
                  flexBasis: 27,
                  flexGrow: progress(),
                  flexShrink: 0,
                  backgroundImage: effortSilkGradient(activeTone()),
                  boxShadow: effortCapsuleShadow(activeTone(), colorScheme(), dragging()),
                  ...(!reduceMotion() ? { transitionProperty: "box-shadow", transitionDuration: 180 } : {}),
                }}
              >
                <View class="absolute inset-0 overflow-hidden rounded-full" style={{ pointerEvents: "none" }}>
                  <If when={!reduceMotion() && fillMeasured()}>
                    <View
                      class="absolute inset-y-0 left-0"
                      style={{
                        width: silkCycleW() * 2,
                        backgroundImage: effortFlowSilkGradient(activeTone()),
                        transform: [{ translateX: silkX() }],
                      }}
                    />
                    <View
                      class="absolute"
                      style={{
                        top: -10,
                        left: 0,
                        width: 38,
                        height: 38,
                        borderRadius: 19,
                        mixBlendMode: "soft-light",
                        backgroundImage: effortOrbPrimaryGradient(activeTone(), colorScheme()),
                        opacity: orb1Opacity,
                        transform: [{ translateX: orb1X() }, { scaleX: orb1ScaleX() }, { scaleY: orb1ScaleY }],
                      }}
                    />
                    <View
                      class="absolute"
                      style={{
                        top: -8,
                        left: 0,
                        width: 34,
                        height: 34,
                        borderRadius: 17,
                        mixBlendMode: "plus-lighter",
                        backgroundImage: effortOrbSecondaryGradient(activeTone(), colorScheme()),
                        opacity: orb2Opacity,
                        transform: [{ translateX: orb2X() }, { scaleX: orb2ScaleX() }, { scaleY: orb2ScaleY }],
                      }}
                    />
                  </If>
                  <View
                    class="absolute inset-0 rounded-full"
                    style={{ backgroundImage: effortSheenGradient(colorScheme()) }}
                  />
                </View>
              </View>
              <View style={{ flexBasis: 0, flexGrow: Math.max(0, 1 - progress()), flexShrink: 0 }} />
            </View>
          )}
        </If>

        {/* Native Slider aligned with the capsule geometry (thumb center from x=18pt to width-9pt). */}
        <Slider
          accessibilityLabel={t("picker.effortSliderA11y", {
            current: shownEffort() === null ? t("picker.default") : EFFORT_LABELS[shownEffort()!],
          })}
          min={0}
          max={singleTier() ? 1 : props.model.efforts.length - 1}
          step={1}
          value={singleTier() ? 1 : activeIdx()}
          disabled={singleTier()}
          trackClass="h-7 w-full justify-center pl-[18px] pr-[9px]"
          indicatorClass="h-[18px] w-full rounded-full"
          rangeClass="h-[18px] rounded-full"
          thumbClass={
            shownEffort() === null
              ? "size-[14px] rounded-full bg-transparent focus-visible:outline-2 focus-visible:outline-ring"
              : "size-[14px] rounded-full bg-white focus-visible:outline-2 focus-visible:outline-ring"
          }
          thumbStyle={
            tone()
              ? {
                  boxShadow: effortThumbShadow(tone()!, colorScheme(), dragging()),
                  borderWidth: 0.5,
                  borderColor: "rgba(255, 255, 255, 0.92)",
                }
              : undefined
          }
          onChange={({ value }) => {
            const next = effortAt(props.model.efforts, sliderNumericValue(value));
            if (next) dragEffort.set(next);
          }}
          onChangeEnd={({ value }) => {
            const next = effortAt(props.model.efforts, sliderNumericValue(value));
            dragEffort.set(null);
            if (next) commit(next);
          }}
        />
      </View>

      {/* Clickable step labels: equal 36pt slots with pl=10/pr=1 center every label directly under its thumb stop. */}
      <View
        class={`flex-row items-center ${singleTier() ? "justify-end pr-[1px]" : "justify-between pl-[10px] pr-[1px]"}`}
      >
        <Each of={props.model.efforts}>
          {(e) => {
            const selected = () => shownEffort() === e();
            const isDefault = () => props.defaultEffort !== null && e() === props.defaultEffort;
            return (
              <Button
                accessibilityLabel={
                  isDefault()
                    ? t(
                        props.defaultEffortSource === "override_model" ||
                          props.defaultEffortSource === "override_provider"
                          ? "picker.effortCustomDefaultOption"
                          : "picker.effortDefaultOption",
                        {
                          label: EFFORT_LABELS[e()],
                        },
                      )
                    : EFFORT_LABELS[e()]
                }
                role="radio"
                selected={selected()}
                onPress={() => commit(e())}
                class={`group w-[36px] items-center justify-center ${RADIUS.md} py-0.5 hover:bg-accent`}
              >
                <Text
                  class={
                    selected()
                      ? "text-[11px] font-semibold leading-4"
                      : "text-[11px] leading-4 text-faint group-hover:text-muted-foreground"
                  }
                  style={selected() && tone() ? { color: tone()!.label } : undefined}
                >
                  {EFFORT_LABELS[e()]}
                </Text>
                {/* Fixed 3.5px dot slot under every step label so height never shifts between models with/without defaults. */}
                <View
                  class={`mt-[2px] h-[3.5px] w-[3.5px] rounded-full ${
                    isDefault() ? (selected() && tone() ? "" : "bg-muted-foreground/45") : "bg-transparent"
                  }`}
                  style={isDefault() && selected() && tone() ? { backgroundColor: tone()!.label } : undefined}
                />
              </Button>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

/** Cyber access program selector (shown only when the model offers more than one tier). */
function CyberRow(props: {
  programs: readonly string[];
  cyber: string | null | undefined;
  onChoose: (program: string) => void;
}) {
  const current = () => activeCyberProgram(props.cyber, props.programs);
  return (
    <View class="flex-row items-center gap-2 px-2.5 py-1">
      <View class="flex-1 flex-row items-center gap-1.5">
        <Icon name="shield" size={12} class={current() !== "standard" ? "text-primary" : "text-muted-foreground"} />
        <Text class="text-[13px] text-popover-foreground">Cyber</Text>
      </View>
      <View class={SURFACE.segmentTrack}>
        <Each of={props.programs}>
          {(p) => {
            const selected = () => current() === p();
            const label = () => cyberProgramLabel(p());
            return (
              <Button
                accessibilityLabel={`Cyber ${label()}`}
                role="radio"
                selected={selected()}
                onPress={() => props.onChoose(p())}
                class={`${SURFACE.segmentItem} px-2 py-1 ${selected() ? "bg-control-active shadow-sm" : "hover:bg-accent"}`}
              >
                <Text class={`text-xs ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                  {label()}
                </Text>
              </Button>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

const disabledProviders = () => orchestration().settings.disabledProviders;
const liveActiveProviders = () => enabledProviders(providers(), disabledProviders());
const activeProviders = () => effectiveModelProviders(providers(), providerCache(), disabledProviders());

const visibleModelsOf = (snapshot: ProviderSnapshot) =>
  visibleModelsForProvider(snapshot.models, snapshot.provider, hiddenModels());

/** Opens the model menu (⌘/); a new `seq` each time. */
export interface ModelMenuRequest {
  seq: number;
}

function ModelList(props: { scrollPanel: boolean; children: JSX.Element }) {
  return (
    <If when={props.scrollPanel} else={<Scroll class="min-h-9 flex-1">{props.children}</Scroll>}>
      {props.children}
    </If>
  );
}

const newPickerSession = () => ({
  previewEfforts: signal<Readonly<Record<string, Effort>>>({}),
  // Temporary intent for this tab. Validate against the final model before saving its preference.
  previewSpeeds: signal<Readonly<Record<string, string | null>>>({}),
  previewCybers: signal<Readonly<Record<string, string>>>({}),
});

/**
 * The model picker panel: provider icon bar (favorites first), active tab's model list,
 * 18pt silk-gradient effort slider, and data-driven
 * capability rows (Fast Mode, Cyber when >1 option). Choosing a model closes the panel; adjusting effort
 * or capabilities keeps it open.
 */
export function ModelPicker(props: {
  selection: ModelSelection;
  /** The selection only anchors the initial tab until the user chooses a model. */
  unselected?: boolean;
  onChange: (selection: ModelSelection) => void | Promise<unknown>;
  /** Which side of the trigger the menu opens on (default `"top"` for the bottom composer). */
  placement?: "top" | "bottom";
  align?: "start" | "end";
  /** Opens the menu each time it changes. */
  request?: ModelMenuRequest | null;
  /** Resets open/transient state and isolates queued commits when reused across conversations or hidden. */
  scopeKey?: string;
  /** Read live Host snapshots only (never SWR cache); used by Settings › 默认模型 (R2-3). */
  liveOnly?: boolean;
  /** Optional provider filter (e.g. Settings › Title Model excludes providers without title completion). */
  providerFilter?: (snapshot: ProviderSnapshot) => boolean;
  /** Hide session-only capabilities (`cyber`) that do not apply to one-off completions (e.g. titles). */
  hideExtendedCapabilities?: boolean;
  /** Keep effort changes isolated from global per-provider conversation effort memory. */
  independentEffort?: boolean;
}) {
  const liveOnly = () => Boolean(props.liveOnly);
  const pickerProviders = () => {
    const base = liveOnly() ? liveActiveProviders() : activeProviders();
    return props.providerFilter ? base.filter(props.providerFilter) : base;
  };
  // Favorites and their number shortcuts must respect the same capability filter as the provider tabs.
  const pickerCatalog = (provider: ProviderId) => {
    const snapshot = pickerProviders().find((p) => p.provider === provider);
    return snapshot && unavailableReason(snapshot) === null ? visibleModelsOf(snapshot) : null;
  };
  const pickerFavorites = () => availableFavorites(favoriteModels(), pickerCatalog);
  const open = signal(false);
  const scrollPanel = signal(false);
  // Shortcuts already target the new request while NSH may still be drawing the old
  // panel. Swap the rendered session only after the new trigger has been measured.
  let requestedSession = newPickerSession();
  const displayed = signal(requestedSession);
  let disposed = false;
  let scopeEpoch = 0;
  let pending: Promise<unknown> | null = null;
  let chainSelection: ModelSelection | null = null;
  cleanup(() => {
    disposed = true;
  });
  /**
   * Serialises async commits so each queued edit sees the selection just applied by the previous edit in the chain
   * even before the Host's WS broadcast echoes back, while failed commits leave `chainSelection` untouched.
   */
  const enqueue = (build: (current: ModelSelection) => ModelSelection | null): Promise<CommitStatus> => {
    const epoch = scopeEpoch;
    const run = async (): Promise<CommitStatus> => {
      if (disposed || epoch !== scopeEpoch) return "noop";
      const base = chainSelection ?? props.selection;
      const next = build(base);
      if (!next) return "noop";
      try {
        const result = await props.onChange(next);
        if (result === false) return "failed";
        if (epoch === scopeEpoch) chainSelection = next;
        return "applied";
      } catch {
        return "failed";
      }
    };
    const work = pending ? pending.then(run, run) : run();
    const tracked = work.finally(() => {
      if (pending === tracked) {
        pending = null;
        chainSelection = null;
      }
    });
    pending = tracked;
    return work;
  };
  const info = () => modelInfo(props.selection, liveOnly());
  const resolvedTab = computed(() =>
    resolveModelPickerTab(
      modelPickerTab(),
      pickerProviders(),
      props.selection.provider,
      (s) => unavailableReason(s) === null && visibleModelsOf(s).length > 0,
    ),
  );
  const selectedSnapshot = (): ProviderSnapshot | null => {
    const tab = resolvedTab();
    if (!tab || tab === FAVORITES_TAB) return null;
    return pickerProviders().find((s) => s.provider === tab) ?? null;
  };
  const chooseModel = async (provider: ProviderId, model: string) => {
    const efforts = untracked(requestedSession.previewEfforts);
    const speeds = untracked(requestedSession.previewSpeeds);
    const cybers = untracked(requestedSession.previewCybers);
    const allowCyber = !props.hideExtendedCapabilities;
    const preview =
      provider !== props.selection.provider &&
      (Object.hasOwn(efforts, provider) ||
        Object.hasOwn(speeds, provider) ||
        (allowCyber && Object.hasOwn(cybers, provider)))
        ? {
            ...(Object.hasOwn(efforts, provider) ? { effort: efforts[provider] } : {}),
            ...(Object.hasOwn(speeds, provider) ? { speed: speeds[provider] } : {}),
            ...(allowCyber && Object.hasOwn(cybers, provider) ? { cyber: cybers[provider] } : {}),
          }
        : undefined;
    if (preview?.speed) {
      const selection = { ...props.selection, provider, model };
      const epoch = scopeEpoch;
      if (!(await confirmSpeed(selection, preview.speed, liveOnly())) || disposed || epoch !== scopeEpoch) return;
    }
    let appliedPreview = false;
    let backfill: { provider: ProviderId; effort: Effort } | null = null;
    void enqueue((current) => {
      const next = withModel(current, provider, model, liveOnly(), preview, {
        independentEffort: props.independentEffort,
      });
      if (next) {
        appliedPreview = preview?.speed === next.speed;
        if (!props.independentEffort) {
          const snapshots = liveOnly() ? liveActiveProviders() : activeProviders();
          const entry = snapshots.find((p) => p.provider === provider)?.models?.find((m) => m.id === model);
          const overrides = untracked(() => orchestration().settings.effortOverrides);
          const currentInfo = modelInfo(current, liveOnly());
          backfill = resolveModelSwitchEffort({
            fromProvider: current.provider,
            fromModel: current.model,
            fromExplicitEffort: current.effort,
            fromEffectiveEffort:
              current.effort ?? effectiveDefaultFor(current.provider, currentInfo, current.model, overrides).effort,
            fromEffortInherited: Boolean(current.effortInherited),
            targetProvider: provider,
            targetModel: entry,
            remembered: untracked(providerEfforts),
            overrides,
          }).backfill;
        }
        if (props.hideExtendedCapabilities) {
          const { cyber: _cyber, ...rest } = next;
          return { ...rest, ultracode: false };
        }
      }
      return next;
    }).then((status) => {
      if (status === "applied" && appliedPreview && preview?.speed !== undefined && !props.independentEffort) {
        void rememberSpeed(provider, model, preview.speed);
      }
      if (status === "applied" && backfill && !props.independentEffort) {
        rememberProviderEffortIfMissing(backfill.provider, backfill.effort);
      }
    });
  };
  const currentDefault = () =>
    effectiveDefaultFor(
      props.selection.provider,
      info(),
      props.selection.model,
      props.independentEffort ? {} : orchestration().settings.effortOverrides,
      Boolean(props.independentEffort),
    );
  const effort = () => props.selection.effort ?? currentDefault().effort;
  const chooseEffort = (e: Effort): Promise<CommitStatus> => {
    const started = props.selection;
    let matched = false;
    return enqueue((current) => {
      if (current.provider !== started.provider || current.model !== started.model) return null;
      const currentInfo = modelInfo(current, liveOnly());
      if (currentInfo && !currentInfo.efforts.includes(e)) return null;
      matched = true;
      // When `current.effort === null`, clicking the tier that matches the effective default still solidifies it as explicit.
      if (current.effort !== null && e === current.effort && !current.effortInherited) return null;
      const { effortInherited: _, ...rest } = current;
      return { ...rest, effort: e };
    }).then((status) => {
      if (!disposed && matched && status !== "failed" && !props.independentEffort) {
        rememberProviderEffort(started.provider, e);
      }
      return status;
    });
  };
  const chooseSpeed = async (speed: string | null) => {
    const started = props.selection;
    if (speed === started.speed && !pending) return;
    if (!(await confirmSpeed(started, speed, liveOnly())) || disposed) return;
    void enqueue((current) => {
      if (current.provider !== started.provider || current.model !== started.model) return null;
      if (speed && !modelInfo(current, liveOnly())?.speeds.some((x) => x.id === speed && x.available !== false)) {
        return null;
      }
      return speed === current.speed ? null : { ...current, speed };
    }).then((status) => {
      if (status === "applied" && !props.independentEffort) void rememberSpeed(started.provider, started.model, speed);
    });
  };
  const choosePreviewSpeed = (provider: ProviderId, model: ModelInfo, speed: string | null) => {
    const session = untracked(displayed);
    const tier = speed ? model.speeds.find((x) => x.id === speed) : null;
    if (tier?.available === false) return;
    if (disposed || !untracked(open) || session !== requestedSession) return;
    session.previewSpeeds.set({ ...untracked(session.previewSpeeds), [provider]: speed });
  };
  const chooseCyber = (program: string) => {
    const started = props.selection;
    void enqueue((current) => {
      if (current.provider !== started.provider || current.model !== started.model) return null;
      const currentInfo = modelInfo(current, liveOnly());
      const allowed = visibleCyberPrograms(currentInfo?.cyberPrograms);
      if (!allowed.includes(program)) return null;
      // Preserve explicit `"standard"` distinctly from omitted/`null` (automatic behavior in Codex).
      return program === (current.cyber ?? null) ? null : { ...current, cyber: program };
    });
  };
  const choosePreviewCyber = (provider: ProviderId, model: ModelInfo, program: string) => {
    if (!visibleCyberPrograms(model.cyberPrograms).includes(program)) return;
    const { previewCybers } = untracked(displayed);
    previewCybers.set({ ...untracked(previewCybers), [provider]: program });
  };
  /**
   * Which model the bottom effort slider and capability rows reflect:
   * - Current provider tab or Favorites tab: the active selection's model (`kind: "current"`).
   * - Another available provider tab: that provider's representative model (`kind: "preview"`), so switching tabs
   *   keeps the effort slider visible with remembered/inherited effort without mutating the current conversation.
   */
  const panelTarget = ():
    | { kind: "current"; provider: ProviderId; model: ModelInfo }
    | { kind: "preview"; provider: ProviderId; model: ModelInfo }
    | null => {
    const tab = resolvedTab();
    if (!tab || pickerProviders().length === 0) return null;
    if (tab === FAVORITES_TAB || tab === props.selection.provider) {
      if (props.unselected) return null;
      const current = info();
      return current ? { kind: "current", provider: props.selection.provider, model: current } : null;
    }
    const snap = selectedSnapshot();
    if (!snap || unavailableReason(snap) !== null) return null;
    const ref = referenceModelForProvider(visibleModelsOf(snap));
    return ref ? { kind: "preview", provider: snap.provider, model: ref } : null;
  };
  const targetDefault = () => {
    const target = panelTarget();
    if (!target) return { effort: null, source: "unspecified" as EffectiveDefaultEffortSource };
    return effectiveDefaultFor(
      target.provider,
      target.model,
      target.model.id,
      props.independentEffort ? {} : orchestration().settings.effortOverrides,
      Boolean(props.independentEffort),
    );
  };
  const targetEffort = (): Effort | null => {
    const target = panelTarget();
    if (!target) return null;
    if (target.kind === "current") return effort();
    const previewed = displayed().previewEfforts()[target.provider];
    if (previewed && target.model.efforts.includes(previewed)) return previewed;
    const overrides = props.independentEffort ? undefined : orchestration().settings.effortOverrides;
    const switched = resolveModelSwitchEffort({
      fromProvider: props.selection.provider,
      fromModel: props.selection.model,
      fromExplicitEffort: props.selection.effort,
      fromEffectiveEffort: effort(),
      fromEffortInherited: Boolean(props.selection.effortInherited),
      targetProvider: target.provider,
      targetModel: target.model,
      remembered: props.independentEffort ? {} : providerEfforts(),
      overrides,
    });
    return switched.effort ?? targetDefault().effort;
  };
  const targetCyberPrograms = () => visibleCyberPrograms(panelTarget()?.model.cyberPrograms);
  const hasEffort = () => (panelTarget()?.model.efforts.length ?? 0) > 0;
  const previewSpeed = (provider: ProviderId, model: ModelInfo) => {
    const previews = displayed().previewSpeeds();
    return Object.hasOwn(previews, provider)
      ? (previews[provider] ?? null)
      : props.independentEffort
        ? null
        : savedSpeed(provider, model);
  };
  const hasSpeeds = () => (panelTarget()?.model.speeds.length ?? 0) > 0;
  const hasCyber = () => !props.hideExtendedCapabilities && targetCyberPrograms().length > 1;
  const hasCapabilities = () => hasSpeeds() || hasCyber();
  const isCurrent = (provider: ProviderId, model: string) =>
    !props.unselected && props.selection.provider === provider && props.selection.model === model;
  const setOpen = (value: boolean) => {
    if (value && !untracked(open)) requestedSession = newPickerSession();
    open.set(value);
  };
  const showSession = () => {
    displayed.set(requestedSession);
    scrollPanel.set(false);
  };
  const resetTransientState = () => {
    requestedSession = newPickerSession();
    displayed.set(requestedSession);
    scrollPanel.set(false);
  };

  let lastScope = untracked(() => props.scopeKey);
  effect(() => {
    const next = props.scopeKey;
    if (next === lastScope) return;
    lastScope = next;
    scopeEpoch++;
    pending = null;
    chainSelection = null;
    untracked(() => {
      if (open()) open.set(false);
      resetTransientState();
    });
  });

  effect(() => {
    if (props.request) setOpen(true);
  });

  // 1–9 pick a favorite while the menu is open.
  effect(() => {
    if (!open()) return;
    const unbind = keymap.bind(
      Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [
          String(i + 1),
          () => {
            if (!untracked(open)) return;
            const f = untracked(pickerFavorites).find((x) => x.key === i + 1);
            if (!f) return;
            void chooseModel(f.favorite.provider, f.model.id);
            setOpen(false);
          },
        ]),
      ),
      { when: "always", overFocused: true },
    );
    cleanup(unbind);
  });

  const noProviders = () => (
    <View class="gap-2 px-3 py-3">
      <Text class="text-xs leading-5 text-muted-foreground">{t("picker.noAvailableProviders")}</Text>
      <Button
        accessibilityLabel={t("picker.openProviderSettingsA11y")}
        onPress={() => {
          setOpen(false);
          openSettings("providers");
        }}
        class={`h-7 self-start justify-center ${RADIUS.md} border border-border bg-card px-2.5 hover:bg-accent`}
      >
        <Text class="text-xs text-foreground">{t("picker.goToProviderSettings")}</Text>
      </Button>
    </View>
  );

  const openModelSettingsButton = () => (
    <Button
      accessibilityLabel={t("picker.openModelSettingsA11y")}
      onPress={() => {
        setOpen(false);
        openSettings("models");
      }}
      class={`h-7 self-start justify-center ${RADIUS.md} border border-border bg-card px-2.5 hover:bg-accent`}
    >
      <Text class="text-xs text-foreground">{t("picker.goToModelSettings")}</Text>
    </Button>
  );

  function content() {
    return (
      <If when={resolvedTab() !== null} else={noProviders()}>
        {/* Zone 1: Provider tabs, favorites first. */}
        <View class="flex-row items-center gap-1 px-1 py-0.5">
          <Button
            accessibilityLabel={t("picker.favorites")}
            tooltip={<TooltipText text={t("picker.favorites")} />}
            role="tab"
            selected={resolvedTab() === FAVORITES_TAB}
            onPress={() => rememberModelPickerTab(FAVORITES_TAB)}
            class={`h-7 w-7 items-center justify-center ${RADIUS.lg} ${
              resolvedTab() === FAVORITES_TAB ? "bg-foreground/10" : "hover:bg-accent"
            }`}
          >
            <Icon
              name={resolvedTab() === FAVORITES_TAB ? "starFilled" : "star"}
              size={16}
              class={resolvedTab() === FAVORITES_TAB ? "text-primary" : "text-muted-foreground"}
            />
          </Button>
          <Each of={pickerProviders()}>
            {(snapshot) => {
              const selected = () => resolvedTab() === snapshot().provider;
              const name = () => providerDisplayName(snapshot().provider, pickerProviders());
              const dim = () => unavailableReason(snapshot()) !== null;
              return (
                <Button
                  accessibilityLabel={name()}
                  tooltip={<TooltipText text={name()} />}
                  role="tab"
                  selected={selected()}
                  onPress={() => rememberModelPickerTab(snapshot().provider)}
                  class={`h-7 w-7 items-center justify-center ${RADIUS.lg} ${
                    selected() ? "bg-foreground/10" : "hover:bg-accent"
                  }`}
                >
                  <ProviderIcon provider={snapshot().provider} size={16} dim={dim()} />
                </Button>
              );
            }}
          </Each>
        </View>

        <PanelDivider />

        {/* Zone 2: Model list for the selected tab only (no folding accordion). */}
        <If when={resolvedTab() === FAVORITES_TAB}>
          <If
            when={pickerFavorites().length > 0}
            else={
              <If
                when={pickerProviders().length > 0 && areAllCatalogModelsHidden(pickerProviders(), hiddenModels())}
                else={
                  <View class="grow items-center justify-center gap-1.5 px-3 py-6">
                    <Icon name="star" size={16} class="text-faint opacity-60" />
                    <Text class="text-xs text-muted-foreground">{t("picker.favoritesEmpty")}</Text>
                    <If when={pickerProviders().length === 0}>{noProviders()}</If>
                  </View>
                }
              >
                <View class="grow justify-center gap-2 px-3 py-5">
                  <Text class="text-xs leading-5 text-muted-foreground">{t("picker.allModelsHidden")}</Text>
                  {openModelSettingsButton()}
                </View>
              </If>
            }
          >
            <ModelList scrollPanel={scrollPanel()}>
              <View>
                <Each of={pickerFavorites()}>
                  {(f) => (
                    <PanelRow
                      fixedTypography
                      label={f().model.label}
                      leading={<ProviderIcon provider={f().favorite.provider} size={15} />}
                      value={f().key === null ? undefined : String(f().key)}
                      radio
                      checked={isCurrent(f().favorite.provider, f().model.id)}
                      onSelect={() => {
                        void chooseModel(f().favorite.provider, f().model.id);
                        setOpen(false);
                      }}
                    />
                  )}
                </Each>
              </View>
            </ModelList>
          </If>
        </If>

        <If when={selectedSnapshot()}>
          {(snapshot) => {
            const visibleList = () => visibleModelsOf(snapshot());
            const permissionRestriction = () => describePermissionRestriction(snapshot().provider, pickerProviders());
            return (
              <>
                <View class="flex-row items-center justify-between gap-2 px-2.5 pb-1 pt-0.5">
                  <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <Text class="text-xs font-medium text-muted-foreground">
                      {providerDisplayName(snapshot().provider, pickerProviders())}
                    </Text>
                    <If when={permissionRestriction()}>
                      {(note) => <Text class="line-clamp-1 text-xs text-warning">{note()}</Text>}
                    </If>
                  </View>
                  <If when={unavailableReason(snapshot()) === null}>
                    <Text class="shrink-0 text-xs text-faint">{String(visibleList().length)}</Text>
                  </If>
                </View>
                <If
                  when={unavailableReason(snapshot())}
                  else={
                    <ModelList scrollPanel={scrollPanel()}>
                      <View>
                        {/* Echo the active model only when genuinely unlisted in the catalog (never when user-hidden). */}
                        <If
                          when={
                            !props.unselected &&
                            shouldShowUnlistedCurrentModel({
                              selection: props.selection,
                              provider: snapshot().provider,
                              catalogModels: snapshot().models,
                              hidden: hiddenModels(),
                            })
                          }
                        >
                          <PanelRow
                            fixedTypography
                            label={props.selection.model}
                            radio
                            checked
                            onSelect={() => setOpen(false)}
                          />
                        </If>
                        <Each of={visibleList()}>
                          {(m) => {
                            const selected = () => isCurrent(snapshot().provider, m().id);
                            const starred = () => isFavorite(favoriteModels(), snapshot().provider, m().id);
                            return (
                              <PanelRow
                                fixedTypography
                                label={m().label}
                                radio
                                checked={selected()}
                                onSelect={() => {
                                  void chooseModel(snapshot().provider, m().id);
                                  setOpen(false);
                                }}
                                action={{
                                  icon: starred() ? "starFilled" : "star",
                                  label: starred()
                                    ? t("picker.unfavoriteModel", { label: m().label })
                                    : t("picker.favoriteModel", { label: m().label }),
                                  checked: starred(),
                                  reveal: starred() ? "always" : "hover",
                                  onPress: () => toggleFavoriteModel(snapshot().provider, m().id),
                                }}
                              />
                            );
                          }}
                        </Each>
                        <If when={visibleList().length === 0}>
                          <View class="gap-2 px-2.5 py-3">
                            <Text class="text-xs leading-5 text-muted-foreground">
                              {t("picker.providerAllModelsHidden")}
                            </Text>
                            {openModelSettingsButton()}
                          </View>
                        </If>
                      </View>
                    </ModelList>
                  }
                >
                  {(reason) => (
                    <PanelRow
                      fixedTypography
                      label={providerDisplayName(snapshot().provider, providers())}
                      leading={<ProviderIcon provider={snapshot().provider} size={15} dim />}
                      value={reason().text}
                      description={reason().detail}
                      disabled
                      onSelect={() => {}}
                    />
                  )}
                </If>
              </>
            );
          }}
        </If>

        {/* Zone 3: Reasoning effort thick silk-gradient slider (kept visible across provider & favorites tabs). */}
        <If when={hasEffort() ? panelTarget() : null}>
          {(target) => (
            <>
              <PanelDivider />
              <EffortSlider
                model={target().model}
                modelKey={
                  target().kind === "current"
                    ? `${props.selection.provider}:${props.selection.model}`
                    : `preview:${target().provider}:${target().model.id}`
                }
                effort={targetEffort()}
                defaultEffort={targetDefault().effort}
                defaultEffortSource={targetDefault().source}
                onChoose={(e) => {
                  const currentTarget = panelTarget();
                  if (!currentTarget) return Promise.resolve("noop");
                  if (currentTarget.kind === "preview") {
                    const { previewEfforts } = untracked(displayed);
                    previewEfforts.set({ ...untracked(previewEfforts), [currentTarget.provider]: e });
                    if (!props.independentEffort) {
                      rememberProviderEffort(currentTarget.provider, e);
                    }
                    return Promise.resolve("applied");
                  }
                  return chooseEffort(e);
                }}
              />
            </>
          )}
        </If>

        {/* Zone 4: Data-driven bottom capabilities (reflects the viewed tab's model; omitted when none apply). */}
        <If when={hasCapabilities() ? panelTarget() : null}>
          {(target) => (
            <>
              <PanelDivider />
              <View class="gap-0.5 py-0.5">
                <If when={hasSpeeds()}>
                  <SpeedRow
                    model={target().model}
                    speed={
                      target().kind === "current"
                        ? props.selection.speed
                        : previewSpeed(target().provider, target().model)
                    }
                    onChoose={(speed) => {
                      const currentTarget = panelTarget();
                      if (!currentTarget) return;
                      if (currentTarget.kind === "preview") {
                        choosePreviewSpeed(currentTarget.provider, currentTarget.model, speed);
                      } else {
                        void chooseSpeed(speed);
                      }
                    }}
                  />
                </If>
                <If when={hasCyber()}>
                  <CyberRow
                    programs={targetCyberPrograms()}
                    cyber={
                      target().kind === "current"
                        ? props.selection.cyber
                        : (displayed().previewCybers()[target().provider] ?? null)
                    }
                    onChoose={(program) => {
                      const currentTarget = panelTarget();
                      if (!currentTarget) return;
                      if (currentTarget.kind === "preview") {
                        choosePreviewCyber(currentTarget.provider, currentTarget.model, program);
                      } else {
                        chooseCyber(program);
                      }
                    }}
                  />
                </If>
              </View>
            </>
          )}
        </If>
      </If>
    );
  }

  return (
    <PopupPanel
      fixedTypography
      label={t("picker.selectModel")}
      placement={props.placement ?? "top"}
      preferredHeight={MODEL_PICKER_PREFERRED_HEIGHT}
      onBeforeOpen={showSession}
      onClose={resetTransientState}
      onHeightLimit={(limit) => scrollPanel.set(scrollWholePicker(limit))}
      align={props.align}
      wide
      open={open()}
      onOpenChange={setOpen}
      trigger={(bind) => (
        <PickerTrigger
          triggerRef={bind}
          open={open()}
          text={
            props.unselected
              ? t("picker.selectModel")
              : modelLabelParts(props.selection, liveOnly(), Boolean(props.independentEffort)).name
          }
          detail={
            props.unselected
              ? ""
              : modelLabelParts(props.selection, liveOnly(), Boolean(props.independentEffort)).detail
          }
          badge={
            props.unselected
              ? null
              : modelLabelParts(props.selection, liveOnly(), Boolean(props.independentEffort)).speedIcon
          }
          provider={props.selection.provider}
          loading={!liveOnly() && modelNamePending(props.selection)}
        />
      )}
    >
      {/* Switching tabs only redistributes space inside the panel. In a short window,
          let the popup's height limit shrink this frame and scroll all controls together. */}
      <View class="h-[400px] min-h-0 shrink">
        <If when={scrollPanel()} else={content()}>
          <Scroll class="flex-1">{content()}</Scroll>
        </If>
      </View>
    </PopupPanel>
  );
}

/** What each mode lets the model do: the permission menu's and the settings' line under each mode. */
export const PERMISSION_HINTS: Record<PermissionMode, string> = {
  get plan() {
    return t("picker.permissionHint.plan");
  },
  get ask() {
    return t("picker.permissionHint.ask");
  },
  get auto() {
    return t("picker.permissionHint.auto");
  },
  get review() {
    return t("picker.permissionHint.review");
  },
  get full() {
    return t("picker.permissionHint.full");
  },
};

export function PermissionPicker(props: {
  mode: PermissionMode;
  /** Which side of the trigger the menu opens on (default `"top"` for the bottom composer). */
  placement?: "top" | "bottom";
  /** Closes an open menu when reused across conversations or hidden. */
  scopeKey?: string;
  /** Supported modes declared by the active target provider (`null` / `undefined` while loading or unconstrained). */
  supportedModes?: readonly PermissionMode[] | null;
  /** Display name of the active target provider for native-support notes when restricted. */
  providerName?: string | null;
  onChange: (mode: PermissionMode) => void;
}) {
  const open = signal(false);
  let lastScope = untracked(() => props.scopeKey);
  effect(() => {
    const next = props.scopeKey;
    if (next === lastScope) return;
    lastScope = next;
    if (untracked(open)) open.set(false);
  });
  const isRestricted = () => {
    const modes = props.supportedModes;
    if (!modes) return false;
    return PERMISSION_ORDER.some((m) => !modes.includes(m));
  };
  const modeStatusValue = (m: PermissionMode): string | undefined => {
    const modes = props.supportedModes;
    if (!modes || !isRestricted()) return undefined;
    const res = resolvePermissionMode(m, modes);
    if (res.kind === "exact") return t("picker.permissionSupported");
    if (res.kind === "stricter") return t("picker.permissionStricter", { mode: PERMISSION_LABELS[res.mode] });
    return t("picker.permissionUnsupported");
  };
  const nativeHeader = (): string | null => {
    const modes = props.supportedModes;
    if (!modes || !isRestricted() || !props.providerName) return null;
    const formatted = formatSupportedPermissionModes(modes);
    return formatted
      ? t("picker.permissionNativeHeader", { name: props.providerName, modes: formatted })
      : t("provider.permission.noneSupported");
  };
  return (
    <PopupMenu
      label={t("picker.permissionMode")}
      placement={props.placement ?? "top"}
      wide
      preferredHeight={380}
      open={open()}
      onOpenChange={open.set}
      trigger={(bind) => (
        <PickerTrigger
          triggerRef={bind}
          text={PERMISSION_LABELS[props.mode]}
          icon="lock"
          warning={props.mode === "full"}
          noShrink
        />
      )}
    >
      <MenuHeader text={t("picker.sessionPermissionsHeader")} />
      <If when={nativeHeader()}>
        {(note) => (
          <View class="px-2.5 pb-1">
            <Text class={`${uiText("xs")} text-warning`}>{note()}</Text>
          </View>
        )}
      </If>
      <Each of={PERMISSION_ORDER}>
        {(m) => (
          <MenuRow
            label={PERMISSION_LABELS[m()]}
            description={PERMISSION_HINTS[m()]}
            value={modeStatusValue(m())}
            warning={m() === "full"}
            radio
            checked={props.mode === m()}
            onSelect={() => {
              if (m() !== props.mode) props.onChange(m());
            }}
          />
        )}
      </Each>
      <MenuDivider />
      <MenuRow
        icon="gear"
        label={t("picker.defaultAndProviderPermissions")}
        onSelect={() => openSettings("permissions")}
      />
    </PopupMenu>
  );
}

/** ⇧Tab cycles the mode. */
export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  return PERMISSION_ORDER[(PERMISSION_ORDER.indexOf(mode) + 1) % PERMISSION_ORDER.length]!;
}
