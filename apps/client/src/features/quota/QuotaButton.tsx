// The quota icon and popover: Precision Ledger layout with concentric inset provider cards, aggregated
// update header, remaining-quota bars with 20% low-quota warning tick, formatted credits, and breathing loading skeletons.
// ⌘U (or the key set for it) opens it (AppShell).
import { uiFont, uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { cleanup, computed, reduceMotion, signal, Text, View } from "nsh";
import { Button as BaseButton, Popover } from "nsh/base";
import type { ProviderId, ProviderSnapshot, QuotaWindow } from "@suco/protocol/client";
import {
  HOVER_REVEAL,
  Icon,
  POPUP_ENDING,
  POPUP_MOTION,
  POPUP_STARTING,
  popupOriginFor,
  ProviderIcon,
  RADIUS,
  SURFACE,
  TooltipText,
  useSkeletonPulse,
} from "../../components/index.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration, providers } from "../../stores/host.ts";
import {
  formatCredits,
  latestUpdatedAt,
  levelOf,
  minRemainingPercent,
  QUOTA_WARNING,
  quotaBodyKind,
  quotaHeaderMeta,
  remainingPercent,
  resetText,
  resetSegments,
  windowLabel,
} from "../../stores/quota.ts";
import { showToast } from "../../stores/toast.ts";
import { enabledProviders, isProviderRebindPending, providerDisplayName } from "../../stores/providerMeta.ts";
import { dismissOnNewModal } from "../../platform/modals.ts";
import { withShortcut } from "../../platform/shortcuts.ts";

import { exactTime } from "../home/time.ts";
import { ResetCardButton } from "./ResetCardButton.tsx";

export const quotaOpen = signal(false);

const LEVEL_TEXT = { normal: "text-foreground", warning: "text-warning", danger: "text-destructive" } as const;
const LEVEL_BAR = { normal: "bg-foreground/60", warning: "bg-warning", danger: "bg-destructive" } as const;

const activeProviders = () => enabledProviders(providers(), orchestration().settings.disabledProviders);

const label = () => {
  const minRemaining = minRemainingPercent(activeProviders());
  return withShortcut(
    minRemaining === null ? t("quota.label") : t("quota.labelWithMin", { percent: Math.round(minRemaining) }),
    "quota",
  );
};

/** Small square refresh icon button matching `IconButton size="sm"` with spin feedback while refreshing. */
function QuotaRefreshButton(props: {
  label: string;
  spinning: boolean;
  disabled?: boolean;
  onPress: () => void;
  class?: string;
}) {
  return (
    <BaseButton
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`h-7 w-7 items-center justify-center ${RADIUS.md} text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 transition-transform duration-100 ease-out-strong active:duration-75 motion-safe:active:scale-[0.95] ${props.class ?? ""}`}
    >
      <View
        style={
          props.spinning && !reduceMotion()
            ? {
                animationName: "spin",
                animationDuration: "650ms",
                animationTimingFunction: "linear",
                animationIterationCount: "infinite",
                animationFrameRate: 60,
              }
            : undefined
        }
      >
        <Icon name="refresh" size={16} />
      </View>
    </BaseButton>
  );
}

export function QuotaButton(props: { tooltipAlign?: "start" | "center" | "end"; compact?: boolean }) {
  const origin = popupOriginFor("bottom", "start", quotaOpen);
  dismissOnNewModal(quotaOpen, () => quotaOpen.set(false));
  return (
    <Popover
      open={quotaOpen()}
      onOpenChange={({ open }) => quotaOpen.set(open)}
      placement="bottom"
      align="start"
      offset={6}
      onPosition={origin.onPosition}
      onClose={origin.onClose}
      popupClass={`w-[332px] ${SURFACE.popoverPanel} ${POPUP_MOTION} ${uiFont()}`}
      popupStyle={origin.style()}
      popupStartingClass={POPUP_STARTING}
      popupEndingClass={POPUP_ENDING}
      trigger={
        <BaseButton
          accessibilityLabel={label()}
          selected={quotaOpen()}
          tooltip={
            quotaOpen() ? undefined : (
              <TooltipText text={label()} placement="bottom" align={props.tooltipAlign ?? "end"} />
            )
          }
          class={`group h-8 ${props.compact ? "w-7" : "w-8"} shrink-0 items-center justify-center ${RADIUS.lg} text-muted-foreground hover:bg-accent hover:text-foreground selected:bg-accent selected:text-foreground`}
        >
          <Icon name="gauge" size={16} />
        </BaseButton>
      }
    >
      <QuotaContent />
    </Popover>
  );
}

function QuotaInitialSkeleton() {
  const opacity = useSkeletonPulse();
  return (
    <View accessibilityLabel={t("quota.loadingLabel")} class="gap-2" style={{ opacity }}>
      <Each of={[0, 1]} key={(i) => i}>
        {() => (
          <View
            class={`gap-2.5 ${SURFACE.panelCard} border border-border/70 bg-muted/45 px-3 py-2.5 dark:bg-background/55`}
          >
            <View class="flex-row items-center gap-1.5 py-1">
              <View class="h-[15px] w-[15px] rounded-full bg-foreground/10" />
              <View class="h-[14px] w-[72px] rounded-sm bg-foreground/10" />
            </View>
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between">
                <View class="h-[13px] w-[58px] rounded-sm bg-foreground/10" />
                <View class="h-[13px] w-[32px] rounded-sm bg-foreground/10" />
              </View>
              <View class="h-[5px] w-full rounded-full bg-foreground/10" />
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}

function QuotaWindowSkeleton() {
  const opacity = useSkeletonPulse();
  return (
    <View accessibilityLabel={t("quota.loadingLabel")} class="gap-1.5" style={{ opacity }}>
      <View class="flex-row items-center justify-between">
        <View class="h-[13px] w-[58px] rounded-sm bg-foreground/10" />
        <View class="h-[13px] w-[32px] rounded-sm bg-foreground/10" />
      </View>
      <View class="h-[5px] w-full rounded-full bg-foreground/10" />
    </View>
  );
}

function QuotaContent() {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 30_000);
  cleanup(() => clearInterval(timer));
  const refreshing = signal<ReadonlySet<ProviderId>>(new Set());
  const refreshingAll = signal(false);
  const frozenUpdatedAt = signal<number | null | undefined>(undefined);
  const inflight = new Map<ProviderId, Promise<void>>();

  const refresh = (provider: ProviderId): Promise<void> => {
    const existing = inflight.get(provider);
    if (existing) return existing;
    refreshing.set(new Set([...refreshing(), provider]));
    const promise = (async () => {
      try {
        await connection.request("providers.refreshQuota", { provider });
      } catch (error) {
        showToast(
          t("quota.refreshFailed", { name: providerDisplayName(provider, providers()), error: describeFailure(error) }),
          { tone: "error" },
        );
      } finally {
        inflight.delete(provider);
        now.set(Date.now());
        const next = new Set(refreshing());
        next.delete(provider);
        refreshing.set(next);
      }
    })();
    inflight.set(provider, promise);
    return promise;
  };

  const refreshAll = async () => {
    const list = activeProviders();
    if (refreshingAll() || list.length === 0) return;
    frozenUpdatedAt.set(latestUpdatedAt(list));
    refreshingAll.set(true);
    try {
      await Promise.allSettled(list.map((s) => refresh(s.provider)));
    } finally {
      now.set(Date.now());
      refreshingAll.set(false);
      frozenUpdatedAt.set(undefined);
    }
  };

  const busyAll = () =>
    refreshingAll() || (activeProviders().length > 0 && activeProviders().every((s) => refreshing().has(s.provider)));

  const headerMeta = () => quotaHeaderMeta(providers(), activeProviders(), now(), frozenUpdatedAt());

  const hasProviders = computed(() => providers() !== null);

  return (
    <View class="gap-2 p-2">
      <View class="flex-row items-center gap-2 pb-0.5 pl-1.5 pr-0.5 pt-1">
        <Text class={`flex-1 ${uiText(13, 600)} text-foreground`}>{t("quota.remainingTitle")}</Text>
        <If when={headerMeta()}>{(meta) => <Text class={`${uiText(11.5)} tabular-nums text-faint`}>{meta()}</Text>}</If>
        <QuotaRefreshButton
          label={t("quota.refreshAll")}
          spinning={busyAll()}
          disabled={busyAll() || activeProviders().length === 0}
          onPress={() => void refreshAll()}
        />
      </View>
      <If when={hasProviders()} else={<QuotaInitialSkeleton />}>
        <If
          when={activeProviders().length > 0}
          else={
            <Text class={`px-2 py-3 ${uiText("sm")} text-muted-foreground`}>
              {t("settings.conversation.noEnabledProviders")}
            </Text>
          }
        >
          <Each of={activeProviders()} key={(s) => s.provider}>
            {(snapshot) => (
              <ProviderQuota
                snapshot={snapshot()}
                now={now()}
                refreshing={refreshing().has(snapshot().provider)}
                onRefresh={() => void refresh(snapshot().provider)}
              />
            )}
          </Each>
        </If>
      </If>
    </View>
  );
}

function ResetClock(props: { window: QuotaWindow; now: number }) {
  const cells = computed(() => resetSegments(props.window, props.now));
  const relative = () => resetText(props.window.resetsAt, props.now) ?? "";
  const tooltip = () =>
    props.window.resetsAt ? relative() + " · " + exactTime(props.window.resetsAt, props.now) : relative();
  return (
    <If
      when={cells().length > 0}
      else={<Text class={`line-clamp-1 flex-1 ${uiText(11.5)} tabular-nums text-faint`}>{relative()}</Text>}
    >
      <View class="flex-1">
        <View
          accessibilityLabel={tooltip()}
          tooltip={<TooltipText text={tooltip()} placement="top" />}
          class="flex-row items-center gap-1 text-link self-start"
        >
          <Icon name="clock" size={14} />
          <View class="flex-row gap-0.5">
            <Each of={cells()} key={(_, index) => index}>
              {(fraction) => (
                <View class="h-3 w-1.5 justify-end overflow-hidden rounded-sm bg-link/15">
                  <View class="bg-link" style={{ height: fraction() * 12 }} />
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>
    </If>
  );
}

function ProviderQuota(props: { snapshot: ProviderSnapshot; now: number; refreshing: boolean; onRefresh: () => void }) {
  const quota = () => props.snapshot.quota;
  const ok = () => {
    const q = quota();
    return q?.state === "ok" ? q : null;
  };
  const unavailable = () => {
    const q = quota();
    return q?.state === "unavailable" ? q : null;
  };
  const providerName = () => providerDisplayName(props.snapshot.provider, [props.snapshot]);
  const bodyKind = computed(() => quotaBodyKind(props.snapshot));
  const plan = computed(() => (isProviderRebindPending(props.snapshot) ? null : (ok()?.plan ?? null)));
  const windows = () => ok()?.windows ?? [];
  const credits = () => ok()?.credits ?? null;
  const cards = () => (props.snapshot.provider === "codex" ? ok()?.resetCredits : undefined);
  const hasCards = () => (cards()?.availableCount ?? 0) > 0;

  return (
    <View
      class={`group gap-2.5 ${SURFACE.panelCard} border border-border/70 bg-muted/45 px-3 py-2.5 dark:bg-background/55`}
    >
      <View class="flex-row items-center gap-1.5">
        <ProviderIcon provider={props.snapshot.provider} size={15} />
        <Text class={`${uiText(13.5, 600)} text-foreground`}>{providerName()}</Text>
        <If when={plan()}>
          {(p) => (
            <View class="rounded-sm bg-foreground/[0.07] px-1.5 py-0.5">
              <Text class={`${uiText(11, 500)} text-muted-foreground`}>{planLabel(p())}</Text>
            </View>
          )}
        </If>
        <View class="flex-1" />
        <QuotaRefreshButton
          label={t("quota.refreshProvider", { name: providerName() })}
          spinning={props.refreshing}
          disabled={props.refreshing}
          onPress={props.onRefresh}
          class={`${props.refreshing ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"} ${HOVER_REVEAL}`}
        />
      </View>

      {(() => {
        switch (bodyKind()) {
          case "loading":
            return <QuotaWindowSkeleton />;
          case "disconnected":
            return <Text class={`${uiText(12.5)} text-muted-foreground`}>{t("quota.disconnected")}</Text>;
          case "rebind_pending":
            return (
              <Text class={`${uiText(12.5)} text-warning`}>
                {t(
                  props.snapshot.pendingSwitch?.reason === "account"
                    ? "quota.rebindPendingAccount"
                    : "quota.rebindPendingSource",
                )}
              </Text>
            );
          case "unavailable":
            return (
              <View class={`gap-0.5 ${RADIUS.md} bg-destructive/10 px-2.5 py-2`}>
                <Text class={`${uiText(12.5, 500)} text-destructive`}>{t("quota.unavailableTitle")}</Text>
                <If when={Boolean(unavailable()?.message)}>
                  <Text class={`line-clamp-2 ${uiText(11.5)} text-muted-foreground`}>
                    {unavailable()?.message ?? ""}
                  </Text>
                </If>
              </View>
            );
          case "ok":
            return (
              <View class="gap-2.5">
                <If when={windows().length === 0}>
                  <Text class={`${uiText(12.5)} text-muted-foreground`}>{t("quota.emptyWindows")}</Text>
                </If>
                <Each of={windows()} key={(w) => w.id}>
                  {(w) => {
                    const remaining = () => Math.round(remainingPercent(w().usedPercent));
                    return (
                      <View class="gap-1.5">
                        <View class="flex-row items-center gap-2">
                          <Text class={`${uiText(12.5, 500)} text-foreground`}>{windowLabel(w())}</Text>
                          <ResetClock window={w()} now={props.now} />
                          <Text
                            class={`${uiText(13.5, 600)} tabular-nums ${LEVEL_TEXT[levelOf(w().usedPercent)]}`}
                          >{`${remaining()}%`}</Text>
                        </View>
                        <View class="relative h-[5px] overflow-hidden rounded-full bg-foreground/[0.08] dark:bg-foreground/[0.11]">
                          <If when={remaining() > 0}>
                            <View
                              class={`h-full rounded-full ${LEVEL_BAR[levelOf(w().usedPercent)]}`}
                              style={{ width: `${remaining()}%`, minWidth: 3 }}
                            />
                          </If>
                          <View
                            class="absolute inset-y-0 w-[1.5px] bg-popover/90 dark:bg-black/65"
                            style={{ left: `${100 - QUOTA_WARNING}%`, pointerEvents: "none" }}
                          />
                        </View>
                      </View>
                    );
                  }}
                </Each>
                <If when={credits() !== null || hasCards()}>
                  <View class="flex-row items-center gap-2 border-t border-border/70 pt-2">
                    <If when={credits()}>
                      {(credit) => (
                        <View class="flex-row items-center gap-1.5 flex-1">
                          <Text class={`${hasCards() ? "" : "flex-1"} ${uiText(12.5)} text-muted-foreground`}>
                            {t("quota.credits")}
                          </Text>
                          <Text class={`shrink line-clamp-1 ${uiText(12.5, 600)} tabular-nums text-foreground`}>
                            {credit().unlimited ? t("quota.unlimited") : formatCredits(credit().balance)}
                          </Text>
                        </View>
                      )}
                    </If>
                    <If when={hasCards()}>
                      <ResetCardButton snapshot={props.snapshot} now={props.now} dismiss={() => quotaOpen.set(false)} />
                    </If>
                  </View>
                </If>
              </View>
            );
          case "none":
            return null;
        }
      })()}
    </View>
  );
}

/** "max" → "Max 订阅": providers report the plan's id in lower case. */
function planLabel(plan: string): string {
  return /^[a-z]+$/.test(plan)
    ? t("quota.planSubscription", { plan: `${plan[0]!.toUpperCase()}${plan.slice(1)}` })
    : plan;
}
