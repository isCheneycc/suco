// Archived conversations: those archived on their own (children archived with a parent come back with
// it), newest first, to open, restore or delete.
import { uiText } from "../../platform/fonts.ts";
import { Scroll, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Button, Hint } from "../../components/index.ts";
import { orchestration } from "../../stores/host.ts";
import { archivedEntries } from "../../stores/sidebarModel.ts";
import { openThread } from "../../stores/ui.ts";
import { relativeTime } from "../home/time.ts";
import { deleteThread, unarchiveThread } from "./actions.ts";
import { UNTITLED } from "./ThreadList.tsx";

const archived = () => archivedEntries(orchestration());
const place = (projectId: string | null) =>
  projectId === null ? "无项目" : (orchestration().projects.get(projectId)?.name ?? "");

export function ArchivedView(props: {
  leading?: import("nsh").JSX.Element;
  /** Under the top bar (the reconnect banner). */
  below?: import("nsh").JSX.Element;
}) {
  return (
    <View class="flex-1">
      <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-2 border-b border-border px-3">
        {props.leading}
        <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(15, 500)} text-foreground`}>已归档</Text>
      </View>
      {props.below}
      <Scroll class="flex-1" contentClass="items-center px-6 py-6">
        <View class="w-full max-w-[720px] gap-1">
          <If when={archived().length > 0} else={<Hint text="没有已归档的会话" class="px-2 py-1.5" />}>
            <Each of={archived()} key={(t) => t.id}>
              {(thread) => (
                <View class="group min-h-11 flex-row items-center gap-3 rounded-lg px-2 hover:bg-accent">
                  <BaseButton
                    accessibilityLabel={`打开「${thread().title || UNTITLED}」`}
                    onPress={() => openThread(thread().id)}
                    class="flex-1 gap-0.5 py-1.5"
                  >
                    <Text class={`line-clamp-1 ${uiText("sm")} text-foreground`}>{thread().title || UNTITLED}</Text>
                    <View class="flex-row gap-2">
                      <Text class={`${uiText("xs")} text-faint`}>{place(thread().projectId)}</Text>
                      <Text class={`${uiText("xs")} text-faint`}>
                        {`${relativeTime(thread().archivedAt ?? 0, Date.now())}归档`}
                      </Text>
                    </View>
                  </BaseButton>
                  <Button label="恢复" icon="undo" variant="ghost" onPress={() => void unarchiveThread(thread())} />
                  <Button
                    label="删除"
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
