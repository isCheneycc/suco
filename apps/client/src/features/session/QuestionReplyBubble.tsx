import { computed, type JSX, Text, View } from "nsh";
import type { QuestionReplyEntry } from "@suco/shared";
import { Icon } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import {
  findPlainTextSearchRanges,
  MAX_TEXT_VIEW_SEARCH_MATCHES,
  type SearchTextRange,
} from "../../stores/textSearchRanges.ts";
import { UserBubble, userBubbleContentClass } from "./UserBubble.tsx";

export interface QuestionReplyBubbleItem extends QuestionReplyEntry {
  readonly secret?: boolean;
  readonly empty?: boolean;
}

interface Matches {
  ranges: SearchTextRange[];
  active: boolean;
}

function HighlightedText(props: { text: string; matches?: Matches; class: string }) {
  return (
    <Text class={props.class}>
      <If when={props.matches} else={props.text}>
        {(matches) => (
          <>
            <Each of={matches().ranges} key="index">
              {(range, index) => (
                <>
                  {props.text.slice(matches().ranges[index() - 1]?.end ?? 0, range().start)}
                  <Text class={matches().active && index() === 0 ? "bg-warning/60" : "bg-warning/25"}>
                    {props.text.slice(range().start, range().end)}
                  </Text>
                </>
              )}
            </Each>
            {props.text.slice(matches().ranges.at(-1)?.end ?? 0)}
          </>
        )}
      </If>
    </Text>
  );
}

/** Submitted user_input and message-attached questions share the same layout. */
export function QuestionReplyBubble(props: {
  items: readonly QuestionReplyBubbleItem[];
  waiting?: boolean;
  searchQuery?: string | null;
  searchActive?: boolean;
  footer?: JSX.Element;
}) {
  // One match budget and one current result for the whole message, in reading order.
  const highlights = computed(() => {
    const query = props.searchQuery?.trim();
    if (!query) return null;
    let remaining = MAX_TEXT_VIEW_SEARCH_MATCHES;
    const find = (text: string): Matches | undefined => {
      const ranges = findPlainTextSearchRanges(text, query, remaining);
      if (!ranges.length) return undefined;
      const active = !!props.searchActive && remaining === MAX_TEXT_VIEW_SEARCH_MATCHES;
      remaining -= ranges.length;
      return { ranges, active };
    };
    return props.items.map(({ question, answer }) => ({ question: find(question), answer: find(answer) }));
  });

  return (
    <View class="w-full min-w-0 items-end">
      <UserBubble waiting={props.waiting} class="px-3.5 py-2.5">
        <View selectable class={`min-w-0 ${userBubbleContentClass(props.waiting)}`}>
          <Each of={props.items} key="index">
            {(item, idx) => {
              const muted = () => item().empty === true || item().secret === true;
              const matches = () => highlights()?.[idx()];
              return (
                <View class={idx() > 0 ? "mt-2 border-t border-border/50 pt-2 gap-0.5" : "gap-0.5"}>
                  <If when={item().question !== ""}>
                    <HighlightedText
                      text={item().question}
                      matches={matches()?.question}
                      class={`${uiText("xs", 400, 16)} text-muted-foreground`}
                    />
                  </If>
                  <View class="flex-row items-center gap-1.5">
                    <If when={item().secret}>
                      <Icon name="lock" size={12} class="shrink-0 text-faint" />
                    </If>
                    <View class="min-w-0 shrink">
                      <HighlightedText
                        text={item().answer}
                        matches={matches()?.answer}
                        class={`${uiText(13.5, muted() ? 400 : 500, 19)} ${muted() ? "text-faint" : "text-foreground"}`}
                      />
                    </View>
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
        <If when={props.footer}>
          {(footer) => (
            <View class="mt-2 flex-row justify-end border-t border-border/50 pt-1.5" style={{ userSelect: "none" }}>
              {footer()}
            </View>
          )}
        </If>
      </UserBubble>
    </View>
  );
}
