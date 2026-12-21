// The new-conversation page: greeting, the composer that starts a conversation, recent sessions.
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { computed, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, SucoMark } from "../../components/index.ts";
import { prefetchConversation } from "../../stores/conversations.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { needsHomeProviderConnect } from "../../stores/onboarding.ts";
import { untitledSession } from "../../stores/sidebarModel.ts";
import { conversationWidthClass, openThread, rowDensity } from "../../stores/ui.ts";
import { openOnboardingConnect } from "../onboarding/actions.ts";
import { Composer } from "../session/Composer.tsx";
import { relativeTime } from "./time.ts";

const RECENT = 5;

function greeting(hour: number) {
  if (hour < 11) return t("home.greetingMorning");
  if (hour < 14) return t("home.greetingNoon");
  if (hour < 18) return t("home.greetingAfternoon");
  return t("home.greetingEvening");
}

const recent = computed(() =>
  [...orchestration().threads.values()]
    .filter((item) => item.archivedAt === null && item.parentThreadId === null)
    .toSorted((a, b) => b.createdAt - a.createdAt)
    .slice(0, RECENT),
);

const showConnectBanner = computed(() =>
  needsHomeProviderConnect(providers(), orchestration().settings.disabledProviders),
);

export function HomeView() {
  return (
    <View class="flex-1 items-center justify-center pb-16">
      <View class={`w-full ${conversationWidthClass()} gap-8`}>
        <View class="flex-row items-center justify-center gap-3.5 px-6">
          <SucoMark height={34} />
          <Text class={`${uiText(38)} text-foreground`}>{greeting(new Date().getHours())}</Text>
        </View>
        <View class="gap-3">
          <If when={showConnectBanner()}>
            <View class="px-6">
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
    </View>
  );
}
