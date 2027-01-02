// The new-conversation page: greeting, the composer that starts a conversation, recent sessions.
import { uiText } from "../../platform/fonts.ts";
import { activeLocale, t } from "../../platform/i18n.ts";
import { computed, Scroll, signal, Text, View, windowSize, type ViewProps } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, SucoMark } from "../../components/index.ts";
import { prefetchConversation } from "../../stores/conversations.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { needsHomeProviderConnect } from "../../stores/onboarding.ts";
import { untitledSession } from "../../stores/sidebarModel.ts";
import { conversationWidthClass, homeGreeting, openThread, rowDensity } from "../../stores/ui.ts";
import { openOnboardingConnect } from "../onboarding/actions.ts";
import { Composer } from "../session/Composer.tsx";
import { relativeTime } from "./time.ts";

const RECENT = 5;

const recent = computed(() =>
  [...orchestration().threads.values()]
    .filter((item) => item.archivedAt === null && item.parentThreadId === null)
    .toSorted((a, b) => b.createdAt - a.createdAt)
    .slice(0, RECENT),
);

const showConnectBanner = computed(() =>
  needsHomeProviderConnect(providers(), orchestration().settings.disabledProviders),
);

// Center the empty home layout. Draft content only extends below this baseline.
const EMPTY_COMPOSER_HEIGHT = 166; // Card, toolbar footer and bottom padding.
const SECTION_GAP = 32;
const BOTTOM_BIAS = 64;

export function HomeView() {
  const viewport = signal(windowSize().height - 48);
  const greeting = signal(44);
  const banner = signal(46);
  const measureGreeting: ViewProps["onLayout"] = ({ bounds }) => greeting.set(bounds.size.height);
  const topInset = computed(() => {
    const count = recent().length;
    const recentHeight = count ? SECTION_GAP + 20 + count * rowDensity("list").itemSize : 0;
    const bannerHeight = showConnectBanner() ? banner() + 12 : 0;
    const blankHeight = greeting() + SECTION_GAP + bannerHeight + EMPTY_COMPOSER_HEIGHT + recentHeight;
    return Math.max(24, Math.round((viewport() - BOTTOM_BIAS - blankHeight) / 2));
  });

  return (
    <Scroll
      class="min-h-0 flex-1"
      contentClass="items-center pb-8"
      contentStyle={{ paddingTop: topInset() }}
      onLayout={({ bounds }) => viewport.set(bounds.size.height)}
    >
      <View class={`w-full ${conversationWidthClass()} gap-8`}>
        <If
          when={activeLocale() === "en"}
          else={
            <View onLayout={measureGreeting} class="flex-row items-center justify-center gap-3.5 px-6">
              <SucoMark height={30} />
              {/* Keep both clauses in one text run so the first comma retains its full advance. */}
              <Text class={`min-w-0 shrink text-center ${uiText(34)} text-foreground`}>
                {t(homeGreeting().greeting) + t(homeGreeting().message)}
              </Text>
            </View>
          }
        >
          <View onLayout={measureGreeting} class="flex-row flex-wrap items-center justify-center gap-y-1 gap-x-2 px-6">
            <View class="flex-row items-center gap-3.5">
              <SucoMark height={34} />
              <Text class={`${uiText(38)} text-foreground`}>{t(homeGreeting().greeting)}</Text>
            </View>
            <Text class={`min-w-0 shrink text-center ${uiText(28, 300)} text-muted-foreground`}>
              {t(homeGreeting().message)}
            </Text>
          </View>
        </If>
        <View class="gap-3">
          <If when={showConnectBanner()}>
            <View class="px-6" onLayout={({ bounds }) => banner.set(bounds.size.height)}>
              <View class="flex-row items-center justify-between gap-3 rounded-xl corner-squircle border border-primary/25 bg-primary/10 px-3.5 py-2.5">
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  <Icon name="terminal" size={16} class="text-primary" />
                  <Text class={`line-clamp-1 ${uiText("sm")} text-foreground`}>{t("onboarding.homeNoProvider")}</Text>
                </View>
                <BaseButton
                  accessibilityLabel={t("onboarding.homeConnectProvider")}
                  onPress={openOnboardingConnect}
                  class="flex-row items-center gap-1 rounded-md corner-squircle px-2 py-1 hover:bg-primary/15"
                >
                  <Text class={`${uiText("xs", 500)} text-primary`}>{t("onboarding.homeConnectProvider")}</Text>
                  <Icon name="chevronRight" size={12} class="text-primary" />
                </BaseButton>
              </View>
            </View>
          </If>
          <Composer thread={null} />
        </View>
        {/* Nothing under the composer until there is a conversation to go back to. */}
        <If when={recent().length > 0}>
          <View class="px-6">
            <Text class={`px-2 pb-0.5 ${uiText("xs")} text-faint`}>{t("home.recent")}</Text>
            <Each of={recent()} key={(item) => item.id}>
              {(thread) => (
                <BaseButton
                  accessibilityLabel={thread().title || untitledSession()}
                  onPressDown={() => prefetchConversation(thread().id)}
                  onPress={() => openThread(thread().id)}
                  style={rowDensity("list").style}
                  class="group flex-row items-center gap-2.5 rounded-lg corner-squircle px-2 hover:bg-accent"
                >
                  <Icon name="chat" size={16} class="text-faint group-hover:text-muted-foreground" />
                  <Text class={`line-clamp-1 flex-1 ${uiText("sm")} text-foreground`}>
                    {thread().title || untitledSession()}
                  </Text>
                  <Text class={`${uiText("xs")} text-faint`}>
                    {orchestration().activeTurns.has(thread().id)
                      ? t("sidebar.statusRunning")
                      : relativeTime(thread().createdAt, Date.now())}
                  </Text>
                </BaseButton>
              )}
            </Each>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
