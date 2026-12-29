// Finished tool calls in a row, folded (`groupTools`, stores/toolGroups.ts): one line saying what they did;
// pressed, the calls (and the reasoning with them) inside a bounded scroll viewport.
import { uiText } from "../../platform/fonts.ts";
import { Scroll, Text, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Chevron } from "../../components/index.ts";
import { type ConversationRow } from "../../stores/conversation.ts";
import { episodeBodyMaxHeight } from "../../stores/episodes.ts";
import { isToolsExpanded, setToolsExpanded } from "./expanded.ts";
import { ItemRow } from "./Message.tsx";

type Row = Extract<ConversationRow, { kind: "item" }>;

const rowKeys = (rows: readonly Row[]) => rows.map((row) => row.key);

export function ToolGroup(props: { rows: readonly Row[]; summary: string }) {
  const open = () => isToolsExpanded(rowKeys(props.rows));
  const groupKey = () => props.rows[0]?.key ?? "";
  return (
    <View class="gap-1.5">
      <BaseButton
        accessibilityLabel={props.summary}
        expanded={open()}
        onPress={() => setToolsExpanded(rowKeys(props.rows), !open(), props.rows[0]?.item.threadId)}
        class="group h-7 max-w-full flex-row items-center gap-1.5 self-start"
      >
        <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" />
        <Text class={`line-clamp-1 shrink ${uiText("sm", 400, 20)} text-faint group-hover:text-foreground`}>
          {props.summary}
        </Text>
      </BaseButton>
      <If when={open()}>
        {/* Key-isolate the native `<Scroll>` by the group's first row key so virtual `<List>` cell recycling never
            leaks scroll offset across groups; negative horizontal margin matches inner hover pills. */}
        <Each of={[groupKey()]} key={(k) => k}>
          {() => (
            <Scroll
              // NSH routes wheel observations to the nearest listener. Leave native scrolling here.
              onWheel={() => {}}
              style={{ maxHeight: episodeBodyMaxHeight(windowSize().height) }}
              class="-mx-1.5"
              contentClass="gap-1.5 px-1.5"
            >
              <Each of={props.rows} key={(row) => row.key}>
                {(row) => <ItemRow item={row().item} liveOutput={row().liveOutput} approval={row().approval} />}
              </Each>
            </Scroll>
          )}
        </Each>
      </If>
    </View>
  );
}
