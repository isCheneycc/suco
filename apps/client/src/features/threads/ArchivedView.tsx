// Archived conversations: those archived on their own (children archived with a parent come back with
// it), newest first, to open, restore or delete.
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { Scroll, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Button, Hint } from "../../components/index.ts";
import { orchestration } from "../../stores/host.ts";
import { archivedEntries, untitledSession } from "../../stores/sidebarModel.ts";
import { openThread, rowDensity } from "../../stores/ui.ts";
import { relativeTime } from "../home/time.ts";
import { deleteThread, unarchiveThread } from "./actions.ts";

const archived = () => archivedEntries(orchestration());
const place = (projectId: string | null) =>
  projectId === null ? t("common.noProject") : (orchestration().projects.get(projectId)?.name ?? "");

export function ArchivedView(props: {
  leading?: import("nsh").JSX.Element;
  /** Under the top bar (the reconnect banner). */
  below?: import("nsh").JSX.Element;
}) {
  return (
    <View class="flex-1">
      <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-2 border-b border-border px-3">
        {props.leading}
        <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(15, 500)} text-foreground`}>{t("sidebar.archived")}</Text>
      </View>
      {props.below}
      <Scroll
        class="flex-1"
        contentClass="items-center px-6"
        contentStyle={{ paddingVertical: 24 - rowDensity("list").inset }}
      >
        <View class="w-full max-w-[720px]">
          <If when={archived().length > 0} else={<Hint text={t("threads.archivedEmpty")} class="px-2 py-1.5" />}>
            <Each of={archived()} key={(item) => item.id}>
              {(thread) => (
                <View
                  style={{ minHeight: rowDensity("list").detailHeight, marginVertical: rowDensity("list").inset }}
                  class="group flex-row items-center gap-3 rounded-lg px-2 hover:bg-accent"
                >
                  <BaseButton
                    accessibilityLabel={t("threads.openSessionLabel", { title: thread().title || untitledSession() })}
                    onPress={() => openThread(thread().id)}
                    class="flex-1 gap-0.5"
                    style={{ paddingVertical: rowDensity("list").padding }}
                  >
                    <Text class={`line-clamp-1 ${uiText("sm")} text-foreground`}>
                      {thread().title || untitledSession()}
                    </Text>
                    <View class="flex-row gap-2">
                      <Text class={`${uiText("xs")} text-faint`}>{place(thread().projectId)}</Text>
                      <Text class={`${uiText("xs")} text-faint`}>
                        {t("threads.archivedAt", { time: relativeTime(thread().archivedAt ?? 0, Date.now()) })}
                      </Text>
                    </View>
                  </BaseButton>
                  <Button
                    label={t("threads.restore")}
                    icon="undo"
                    variant="ghost"
                    onPress={() => void unarchiveThread(thread())}
                  />
                  <Button
                    label={t("threads.delete")}
                    icon="trash"
                    variant="ghost-destructive"
                    onPress={() => void deleteThread(thread())}
                  />
                </View>
              )}
            </Each>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
