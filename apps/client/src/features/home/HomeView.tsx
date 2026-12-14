// The new-conversation page: greeting, the composer that starts a conversation, recent sessions.
import { uiText } from "../../platform/fonts.ts";
import { computed, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, SucoMark } from "../../components/index.ts";
import { orchestration } from "../../stores/host.ts";
import { conversationWidthClass, openThread } from "../../stores/ui.ts";
import { Composer } from "../session/Composer.tsx";
import { UNTITLED } from "../threads/ThreadList.tsx";
import { relativeTime } from "./time.ts";

const RECENT = 5;

function greeting(hour: number) {
  if (hour < 11) return "早上好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

const recent = computed(() =>
  [...orchestration().threads.values()]
    .filter((t) => t.archivedAt === null && t.parentThreadId === null)
    .toSorted((a, b) => b.createdAt - a.createdAt)
    .slice(0, RECENT),
);

export function HomeView() {
  return (
    <View class="flex-1 items-center justify-center pb-16">
      <View class={`w-full ${conversationWidthClass()} gap-8`}>
        <View class="flex-row items-center justify-center gap-3.5 px-6">
          <SucoMark height={34} />
          <Text class={`${uiText(38)} text-foreground`}>{greeting(new Date().getHours())}</Text>
        </View>
        <Composer thread={null} />
        {/* Nothing under the composer until there is a conversation to go back to. */}
        <If when={recent().length > 0}>
          <View class="gap-1 px-6">
            <Text class={`px-2 ${uiText("xs")} text-faint`}>最近</Text>
            <Each of={recent()} key={(t) => t.id}>
              {(thread) => (
                <BaseButton
                  accessibilityLabel={thread().title || UNTITLED}
                  onPress={() => openThread(thread().id)}
                  class="group min-h-9 flex-row items-center gap-2.5 rounded-lg px-2 hover:bg-accent"
                >
                  <Icon name="chat" size={16} class="text-faint group-hover:text-muted-foreground" />
                  <Text class={`line-clamp-1 flex-1 ${uiText("sm")} text-foreground`}>
                    {thread().title || UNTITLED}
                  </Text>
                  <Text class={`${uiText("xs")} text-faint`}>
                    {orchestration().activeTurns.has(thread().id)
                      ? "运行中"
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
