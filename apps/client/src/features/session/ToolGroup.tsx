// Finished tool calls in a row, folded (`groupTools`, stores/toolGroups.ts): one line saying what they did, and how
// many failed or were turned down; pressed, the calls (and the reasoning with them) as they show unfolded.
import { uiText } from "../../platform/fonts.ts";
import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Chevron } from "../../components/index.ts";
import { type ConversationRow, type ToolOutcome } from "../../stores/conversation.ts";
import { isToolsExpanded, setToolsExpanded } from "./expanded.ts";
import { ItemRow } from "./Message.tsx";
import { t, tp } from "../../platform/i18n.ts";

export const OUTCOME: Record<ToolOutcome["status"], { label: (n: number) => string; tone: string }> = {
  failed: { label: (n) => tp("session.outcomeFailed.one", "session.outcomeFailed.other", n), tone: "text-destructive" },
  // Turned down by the user, or cut off: outcomes as any, not warnings (as a call's own row says them).
  declined: { label: (n) => tp("session.outcomeDeclined.one", "session.outcomeDeclined.other", n), tone: "text-faint" },
  interrupted: {
    label: (n) => tp("session.outcomeInterrupted.one", "session.outcomeInterrupted.other", n),
    tone: "text-faint",
  },
};

type Row = Extract<ConversationRow, { kind: "item" }>;

const rowKeys = (rows: readonly Row[]) => rows.map((row) => row.key);

export function ToolGroup(props: { rows: readonly Row[]; summary: string; outcomes: readonly ToolOutcome[] }) {
  const open = () => isToolsExpanded(rowKeys(props.rows));
  const outcomes = () =>
    props.outcomes.map((o) => ({ text: OUTCOME[o.status].label(o.n), tone: OUTCOME[o.status].tone }));
  return (
    <View class="gap-1.5">
      <BaseButton
        accessibilityLabel={[props.summary, ...outcomes().map((o) => o.text)].join(t("checklist.listJoiner"))}
        expanded={open()}
        onPress={() => setToolsExpanded(rowKeys(props.rows), !open())}
        class="group h-7 max-w-full flex-row items-center gap-1.5 self-start"
      >
        <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" />
        <Text class={`line-clamp-1 shrink ${uiText("sm", 400, 20)} text-faint group-hover:text-foreground`}>
          {props.summary}
        </Text>
        <Each of={outcomes()}>{(o) => <Text class={`shrink-0 ${uiText("xs")} ${o().tone}`}>{o().text}</Text>}</Each>
      </BaseButton>
      <If when={open()}>
        <View class="gap-1.5">
          <Each of={props.rows} key={(row) => row.key}>
            {(row) => <ItemRow item={row().item} liveOutput={row().liveOutput} approval={row().approval} />}
          </Each>
        </View>
      </If>
    </View>
  );
}
