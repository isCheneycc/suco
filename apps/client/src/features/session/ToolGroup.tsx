// Finished tool calls in a row, folded (`groupTools`, stores/toolGroups.ts): one line saying what they did;
// pressed, the calls (and the reasoning with them) inside a bounded scroll viewport.
import { uiText } from "../../platform/fonts.ts";
import { computed, effect, Scroll, Text, untracked, View, type ViewRef, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Chevron } from "../../components/index.ts";
import { type ConversationRow } from "../../stores/conversation.ts";
import { episodeBodyMaxHeight } from "../../stores/episodes.ts";
import { buildToolGroupWorkRows, hasHistoryWorkChunks } from "../../stores/historyWorkRows.ts";
import type { HistoryWorkRun } from "../../stores/historyWorkRuns.ts";
import { isToolsExpanded, setToolsExpanded } from "./expanded.ts";
import { historyWheel } from "./historyPaging.ts";
import { HistoryWorkList, type HistoryWorkRevealTarget, trackRevealEl } from "./HistoryWorkList.tsx";
import { ItemRow } from "./Message.tsx";

type Row = Extract<ConversationRow, { kind: "item" }>;

const rowKeys = (rows: readonly Row[]) => rows.map((row) => row.key);

function ToolGroupBodyScroll(props: {
  rows: readonly Row[];
  revealTarget: HistoryWorkRevealTarget | null;
  searchQuery?: string | null;
}) {
  const observeWheel = historyWheel();
  const rowEls = new Map<string, ViewRef>();
  let pendingReveal: HistoryWorkRevealTarget | null = null;
  let revealedSeq = -1;

  const tryReveal = (target: HistoryWorkRevealTarget) => {
    if (revealedSeq === target.seq) return;
    const node = rowEls.get(target.key);
    if (!node) {
      pendingReveal = target;
      return;
    }
    pendingReveal = null;
    revealedSeq = target.seq;
    node.reveal({ vertical: "center", animated: false });
  };

  const registerRevealEl = (key: string, node: ViewRef) => {
    rowEls.set(key, node);
    if (pendingReveal?.key === key) tryReveal(pendingReveal);
  };

  const unregisterRevealEl = (key: string, node: ViewRef) => {
    if (rowEls.get(key) === node) rowEls.delete(key);
  };

  effect(() => {
    const target = props.revealTarget;
    if (!target) {
      pendingReveal = null;
      return;
    }
    tryReveal(target);
  });

  return (
    <Scroll
      onWheel={observeWheel}
      style={{ maxHeight: episodeBodyMaxHeight(windowSize().height) }}
      class="-mx-1.5"
      contentClass="gap-1.5 px-1.5"
    >
      <Each of={props.rows} key={(row) => row.key}>
        {(row) => (
          <View ref={trackRevealEl(() => row().key, registerRevealEl, unregisterRevealEl)}>
            <ItemRow
              item={row().item}
              liveOutput={row().liveOutput}
              approval={row().approval}
              searchQuery={props.searchQuery}
              searchActive={props.revealTarget?.key === row().key}
            />
          </View>
        )}
      </Each>
    </Scroll>
  );
}

export function ToolGroup(props: {
  rows: readonly Row[];
  summary: string;
  historyWorkRuns?: readonly HistoryWorkRun[];
  revealTarget?: HistoryWorkRevealTarget | null;
  searchQuery?: string | null;
}) {
  const open = () => isToolsExpanded(rowKeys(props.rows));
  const groupKey = () => props.rows[0]?.key ?? "";
  const threadId = () => props.rows[0]?.item.threadId ?? props.historyWorkRuns?.[0]?.threadId ?? "";
  const workRows = computed(() => {
    if (!open()) return null;
    const runs = props.historyWorkRuns;
    if (!runs || runs.length === 0) return null;
    const built = buildToolGroupWorkRows(props.rows, runs);
    return hasHistoryWorkChunks(built) ? built : null;
  });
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
        {/* Key-isolate the native scroll container by the group's first row key so virtual `<List>` cell recycling never
            leaks scroll offset across groups; negative horizontal margin matches inner hover pills. */}
        <Each of={[`${threadId()}:${groupKey()}`]} key={(k) => k}>
          {() => {
            const capturedGroupKey = untracked(groupKey);
            let latestRowKeys = untracked(() => rowKeys(props.rows));
            effect(() => {
              if (groupKey() === capturedGroupKey) latestRowKeys = rowKeys(props.rows);
            });
            const isFoldOpen = () => isToolsExpanded(latestRowKeys);
            return (
              <If
                when={workRows()}
                else={
                  <ToolGroupBodyScroll
                    rows={props.rows}
                    revealTarget={props.revealTarget ?? null}
                    searchQuery={props.searchQuery}
                  />
                }
              >
                {(rows) => (
                  <HistoryWorkList
                    threadId={threadId()}
                    foldKey={`tools:${threadId()}:${groupKey()}`}
                    rows={rows()}
                    revealTarget={props.revealTarget ?? null}
                    isFoldOpen={isFoldOpen}
                    renderOuter={(row, helpers) => (
                      <View ref={trackRevealEl(() => row().key, helpers.registerRevealEl, helpers.unregisterRevealEl)}>
                        <ItemRow
                          item={row().item}
                          liveOutput={row().liveOutput}
                          approval={row().approval}
                          searchQuery={props.searchQuery}
                          searchActive={props.revealTarget?.key === row().key}
                        />
                      </View>
                    )}
                  />
                )}
              </If>
            );
          }}
        </Each>
      </If>
    </View>
  );
}
