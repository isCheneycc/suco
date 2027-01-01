// Layer 3 registry for conversation message rows (DIP): maps every `CellKind` (`stores/rowSpecs.ts`)
// to its Layer 4 row renderer while preserving NSH `<List>` in-place cell recycling (`keepWhile`) and
// wrapping every row in an isolated `<ErrorBoundary>` that auto-resets on `row.key` / `cellKind` change.
import {
  computed,
  effect,
  ErrorBoundary,
  type JSX,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import type { FlightRow } from "./SendFlightOverlay.tsx";
import type {
  ContentBlockEnvelope,
  FailedAssetBinding,
  ModelSelection,
  ResourceRef,
  Turn,
} from "@suco/protocol/client";
import { Button, Icon, ProviderIcon, RADIUS, ShimmerText, ThinkingOrb } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { describeFailure } from "../../services/host.ts";
import { type ConversationRow, sameModel } from "../../stores/conversation.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { type CellKind, rowCellKind, rowIsEmpty } from "../../stores/rowSpecs.ts";
import { isMinimapUserRow } from "../../stores/turnMinimap.ts";
import { conversationWidthClass } from "../../stores/ui.ts";
import type { MinimapRowRegistrar } from "./minimapTracking.ts";
import { CompactAgentRow } from "./CompactAgentRow.tsx";
import { ChecklistSnapshotRow } from "./dock/ChecklistSnapshotCard.tsx";
import { DelegationsRow, type EpisodeRevealTarget, EpisodeRow, WaitingDelegationsRow } from "./EpisodeRow.tsx";
import { AssistantRow, CompactionRow, ItemRow, LiveRow, Reasoning, TurnEnd } from "./Message.tsx";
import { QueuedMessage, QueueHeld } from "./Queued.tsx";
import { RequestCard } from "./RequestCard.tsx";
import { ActivityRow } from "./ActivityRow.tsx";
import { ToolGroup } from "./ToolGroup.tsx";

export interface LivePresentationHooks {
  readonly baselineVersion: () => number;
  readonly claimFreshLiveAssistant: (ownerId: string, streaming: boolean) => boolean;
  readonly seedOwnerBlocks: (ownerId: string, stableBlockKeys: readonly string[]) => void;
  readonly consumeUserEntrance: (itemId: string) => boolean;
  readonly consumeAssistantEntrance: (itemId: string, turnId: string, isFreshLive: boolean) => boolean;
  readonly consumeBlockEntrance: (ownerId: string, stableBlockKey: string, isLiveOwner: boolean) => boolean;
  readonly isFollowing: () => boolean;
  readonly onAssistantGrowth: (owner: string) => void;
  readonly onEpisodeSettled?: () => void;
}

export interface RowRenderContext {
  readonly flightRow?: FlightRow;
  readonly threadId: () => string;
  readonly row: () => ConversationRow;
  readonly found: () => boolean;
  readonly searchQuery: () => string | null;
  readonly revealTarget: () => EpisodeRevealTarget | null;
  readonly highlightedTaskId: () => string | null;
  readonly userBubbleTail: () => boolean;
  readonly livePresentation?: LivePresentationHooks;
}

export type RowRenderer = (ctx: RowRenderContext) => JSX.Element;

const rowOf = <K extends ConversationRow["kind"]>(row: ConversationRow, kind: K) =>
  row.kind === kind ? (row as Extract<ConversationRow, { kind: K }>) : null;

type AssistantRowData = {
  id: string;
  turnId: string;
  threadId: string;
  text: string;
  resources?: readonly ResourceRef[];
  presentedAssets?: readonly number[];
  assetTargets?: readonly string[];
  failedAssets?: readonly FailedAssetBinding[];
  assetBindingTruncated?: boolean;
  blocks?: readonly ContentBlockEnvelope[];
  partialSnapshot?: true;
  streaming: boolean;
  liveTruncated?: boolean;
  commentary: boolean;
  end?: Turn;
};

/**
 * Unifies streaming (`live`) and recorded (`item`) assistant messages under one persistent `<AssistantRow>` branch
 * so finishing a streamed commentary or reply never unmounts/remounts its native `<Markdown>` view.
 */
function assistantRowOf(row: ConversationRow): AssistantRowData | null {
  if (row.kind === "live" && row.live.kind === "assistant_message") {
    return {
      id: row.live.itemId,
      turnId: row.live.turnId,
      threadId: row.live.threadId,
      text: row.live.text,
      resources: undefined,
      presentedAssets: undefined,
      assetTargets: undefined,
      failedAssets: undefined,
      assetBindingTruncated: undefined,
      blocks: undefined,
      partialSnapshot: undefined,
      streaming: true,
      liveTruncated: row.live.truncated === true,
      commentary: row.live.phase === "commentary",
      end: undefined,
    };
  }
  if (row.kind === "item" && row.item.kind === "assistant_message") {
    return {
      id: row.item.id,
      turnId: row.item.turnId,
      threadId: row.item.threadId,
      text: row.item.text,
      resources: row.item.resources,
      presentedAssets: row.item.presentedAssets,
      assetTargets: row.item.assetTargets,
      failedAssets: row.item.failedAssets,
      assetBindingTruncated: row.item.assetBindingTruncated,
      blocks: row.item.blocks,
      partialSnapshot: row.item.partialSnapshot,
      streaming: false,
      liveTruncated: undefined,
      commentary: row.commentary === true,
      end: row.end,
    };
  }
  return null;
}

type ReasoningRowData = {
  id: string;
  text: string;
  streaming: boolean;
};

function reasoningRowOf(row: ConversationRow): ReasoningRowData | null {
  if (row.kind === "live" && row.live.kind === "reasoning") {
    return { id: row.live.itemId, text: row.live.text, streaming: true };
  }
  if (row.kind === "item" && row.item.kind === "reasoning") {
    return { id: row.item.id, text: row.item.text, streaming: false };
  }
  return null;
}

/** Keeps the last matched projection while a recycled cell's branch is disposing on a kind transition. */
function keepWhile<T, R>(source: () => T, extract: (value: T) => R | null): () => R {
  let last: R = extract(untracked(source))!;
  return () => {
    const next = extract(source());
    if (next !== null) last = next;
    return last;
  };
}

/**
 * The model at work before anything shows: the orb and a light sweeping across the words (the words alone with
 * reduced motion), as streaming reasoning's line (`Reasoning`), which takes its place.
 */
function Thinking() {
  return (
    <View class="h-7 flex-row items-center gap-2">
      <View class="w-4 shrink-0 items-center justify-center">
        <ThinkingOrb size={16} />
      </View>
      <If
        when={!reduceMotion()}
        else={<Text class={`${uiText("sm", 400, 20)} text-faint`}>{t("conversation.working")}</Text>}
      >
        <ShimmerText
          text={t("conversation.working")}
          class={`${uiText("sm", 400, 20)} text-faint`}
          lightClass={`${uiText("sm", 400, 20)} text-foreground`}
        />
      </If>
    </View>
  );
}

/** Where `/clear` started a new provider conversation. */
function Divider() {
  return (
    <View class="flex-row items-center gap-3 py-2">
      <View class="h-px flex-1 bg-border" />
      <Text class={`${uiText("xs")} text-faint`}>{t("messageList.contextClearedDivider")}</Text>
      <View class="h-px flex-1 bg-border" />
    </View>
  );
}

interface SwitchNoticeContent {
  moved: boolean;
  rest: string;
}

const modelLabel = (selection: ModelSelection) => modelDisplayName(selection);

/** Content for `SwitchNotice`: whether the model changed, plus any non-routine handoff note. */
function switchNoticeContent(
  turn: Turn,
  from: ModelSelection | null,
  otherConversation: boolean,
): SwitchNoticeContent | null {
  const moved = from !== null && !sameModel(from, turn.model);
  const handoff = turn.handoff;
  let rest = "";
  if (handoff?.uncertain) {
    rest = t("messageList.handoffUncertain");
  } else if (handoff?.fromParent) {
    rest = t("messageList.handoffFromParent");
  } else if (!moved && handoff?.mode === "full" && !otherConversation) {
    rest = t("messageList.contextRebuilt", { model: modelLabel(turn.model) });
  }
  if (!moved && rest === "") return null;
  return { moved, rest };
}

/** A model switch, and any non-routine handoff note. */
function SwitchNotice(props: { turn: Turn; from: ModelSelection | null; otherConversation: boolean }) {
  const content = () => switchNoticeContent(props.turn, props.from, props.otherConversation);
  return (
    <If when={content()}>
      {(notice) => (
        <View class="flex-row items-center gap-3 py-2">
          <View class="h-px flex-1 bg-border" />
          <View class="min-w-0 shrink flex-row flex-wrap items-center justify-center gap-x-1 gap-y-0.5">
            <If when={notice().moved}>
              <Text class={`shrink-0 ${uiText("xs")} text-faint`}>{t("messageList.switchedToPrefix").trim()}</Text>
              <View class="min-w-0 shrink flex-row items-center gap-1">
                <View class="shrink-0">
                  <ProviderIcon provider={props.turn.model.provider} size={12} />
                </View>
                <Text class={`min-w-0 shrink ${uiText("xs")} text-faint`}>
                  {`${modelLabel(props.turn.model)}${notice().rest ? t("checklist.listJoiner").trimEnd() : ""}`}
                </Text>
              </View>
            </If>
            <If when={notice().rest !== ""}>
              <Text class={`min-w-0 shrink text-center ${uiText("xs")} text-faint`}>{notice().rest}</Text>
            </If>
          </View>
          <View class="h-px flex-1 bg-border" />
        </View>
      )}
    </If>
  );
}

/** Abnormal handoff note for a guest turn; normal handoffs stay quiet so the header stays light. */
function guestHandoffText(turn: Turn): string | null {
  return turn.handoff?.uncertain ? t("messageList.handoffUncertain") : null;
}

/**
 * Who speaks in a guest's turn, above what it says: its logo and name, and whether the user sent it the
 * message ("仅本轮发言") or a model invited it. The conversation's model stays as it was, so no "已切换至".
 */
function GuestHeader(props: { turn: Turn }) {
  const guest = () => props.turn.guest!;
  const how = () => {
    const g = guest();
    if (g.invitedBy === "user") return t("messageList.guestOnceOnly");
    return g.inviter
      ? t("messageList.guestInvitedBy", { inviter: modelLabel(g.inviter) })
      : t("messageList.guestInvited");
  };
  return (
    <View class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5 pt-1">
      <View class="flex-row items-center gap-1.5">
        <ProviderIcon provider={guest().model.provider} size={16} />
        <Text class={`${uiText(13, 500)} text-foreground`}>{modelLabel(guest().model)}</Text>
      </View>
      <Text class={`${uiText("xs")} text-muted-foreground`}>{how()}</Text>
      <If when={guestHandoffText(props.turn)}>
        {(text) => <Text class={`${uiText("xs")} text-faint`}>{text()}</Text>}
      </If>
    </View>
  );
}

/** Compile-time exhaustive renderer registry for every `CellKind`. */
export const ROW_RENDERERS: { [K in CellKind]: RowRenderer } = {
  assistant: (ctx) => {
    const a = keepWhile(ctx.row, assistantRowOf);
    return (
      <AssistantRow
        id={a().id}
        turnId={a().turnId}
        threadId={a().threadId}
        text={a().text}
        resources={a().resources}
        presentedAssets={a().presentedAssets}
        assetTargets={a().assetTargets}
        failedAssets={a().failedAssets}
        assetBindingTruncated={a().assetBindingTruncated}
        blocks={a().blocks}
        partialSnapshot={a().partialSnapshot}
        streaming={a().streaming}
        liveTruncated={a().liveTruncated}
        commentary={a().commentary}
        end={a().end}
        searchQuery={ctx.searchQuery()}
        searchActive={ctx.found()}
        livePresentation={ctx.livePresentation}
      />
    );
  },
  reasoning: (ctx) => {
    const r = keepWhile(ctx.row, reasoningRowOf);
    return <Reasoning id={r().id} text={r().text} streaming={r().streaming} threadId={ctx.threadId()} />;
  },
  user: (ctx) => {
    const r = keepWhile(ctx.row, (value) => {
      const item = rowOf(value, "item");
      return item && item.item.kind === "user_message" ? item : null;
    });
    return (
      <ItemRow
        flightRow={ctx.flightRow}
        item={r().item}
        liveOutput={r().liveOutput}
        end={r().end}
        commentary={r().commentary}
        steeredInto={r().steered ? r().turn : undefined}
        approval={r().approval}
        turn={r().turn}
        steered={r().steered === true}
        tail={ctx.userBubbleTail()}
        searchQuery={ctx.searchQuery()}
        searchActive={ctx.found()}
        livePresentation={ctx.livePresentation}
      />
    );
  },
  tool_call: (ctx) => {
    const r = keepWhile(ctx.row, (value) => {
      const item = rowOf(value, "item");
      return item && item.item.kind === "tool_call" ? item : null;
    });
    return (
      <ItemRow
        item={r().item}
        liveOutput={r().liveOutput}
        end={r().end}
        commentary={r().commentary}
        steeredInto={r().steered ? r().turn : undefined}
        approval={r().approval}
        turn={r().turn}
        steered={r().steered === true}
      />
    );
  },
  compaction: (ctx) => {
    const r = keepWhile(ctx.row, (value) => {
      const item = rowOf(value, "item");
      return item && item.item.kind === "context_compaction"
        ? { item: item.item, superseded: item.compactionSuperseded === true }
        : null;
    });
    return <CompactionRow item={r().item} superseded={r().superseded} />;
  },
  live: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "live"));
    return <LiveRow live={r().live} />;
  },
  request: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "request"));
    return (
      <Each of={[r().key]} key={(key) => key}>
        {() => <RequestCard record={r().request} />}
      </Each>
    );
  },
  turnEnd: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "turnEnd"));
    return <TurnEnd turn={r().turn} />;
  },
  divider: () => <Divider />,
  switch: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "switch"));
    return <SwitchNotice turn={r().turn} from={r().from} otherConversation={r().otherConversation} />;
  },
  guest: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "guest"));
    return <GuestHeader turn={r().turn} />;
  },
  task: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "task"));
    return (
      <CompactAgentRow
        task={r().task}
        superseded={r().superseded}
        followups={0}
        highlighted={(ctx.highlightedTaskId() ?? null) === r().task.id}
      />
    );
  },
  waiting: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "waiting"));
    return <WaitingDelegationsRow count={r().count} />;
  },
  thinking: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "thinking"));
    return (
      <If when={r().turn}>
        <Thinking />
      </If>
    );
  },
  queued: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "queued"));
    return <QueuedMessage flightRow={ctx.flightRow} entry={r().entry} status={r().status} />;
  },
  queueHeld: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "queueHeld"));
    return <QueueHeld threadId={r().threadId} held={r().held} />;
  },
  activity: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "activity"));
    return <ActivityRow threadId={ctx.threadId()} row={r()} />;
  },
  tools: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "tools"));
    return (
      <ToolGroup
        rows={r().rows}
        summary={r().summary}
        historyWorkRuns={r().historyWorkRuns}
        revealTarget={ctx.revealTarget()}
        searchQuery={ctx.searchQuery()}
      />
    );
  },
  delegations: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "delegations"));
    return (
      <DelegationsRow
        threadId={ctx.threadId()}
        groupId={r().groupId}
        delegations={r().delegations}
        images={r().images}
        approvals={r().approvals}
        highlightedTaskId={ctx.highlightedTaskId()}
      />
    );
  },
  episode: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "episode"));
    return (
      <EpisodeRow
        threadId={ctx.threadId()}
        episodeId={r().episodeId}
        live={r().live}
        spinning={r().spinning}
        summary={r().summary}
        liveActivity={r().liveActivity}
        steps={r().steps}
        images={r().images}
        innerKeys={r().innerKeys}
        checklists={r().checklists}
        checklistFailed={r().checklistFailed}
        historyWorkRuns={r().historyWorkRuns}
        revealTarget={ctx.revealTarget()}
        searchQuery={ctx.searchQuery()}
        onSettled={ctx.livePresentation?.onEpisodeSettled}
        renderSwitch={(turn, from, otherConversation) => (
          <SwitchNotice turn={turn} from={from} otherConversation={otherConversation} />
        )}
      />
    );
  },
  checklistSnapshot: (ctx) => {
    const r = keepWhile(ctx.row, (value) => rowOf(value, "checklistSnapshot"));
    return (
      <ChecklistSnapshotRow
        threadId={ctx.threadId()}
        turnId={r().turnId}
        summary={r().summary}
        failedLabel={r().failedLabel}
        checklist={r().checklist}
      />
    );
  },
};

function RowErrorFallback(props: { error: unknown; reset: () => void; identity: () => string }) {
  const failedIdentity = untracked(props.identity);
  effect(() => {
    if (props.identity() !== failedIdentity) {
      props.reset();
    }
  });
  return (
    <View class={`flex-row items-center gap-2 ${RADIUS.lg} border border-destructive/30 bg-destructive/5 px-3 py-2`}>
      <Icon name="alertCircle" size={14} class="shrink-0 text-destructive" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`${uiText("xs", 500)} text-foreground`}>{t("messageList.rowRenderFailed")}</Text>
        <Text class={`line-clamp-2 ${uiText("xs")} text-muted-foreground`}>{describeFailure(props.error)}</Text>
      </View>
      <Button label={t("common.retry")} variant="ghost" size="sm" compact onPress={props.reset} />
    </View>
  );
}

/**
 * Generic row host: recycles cells in place by `CellKind`, delegates rendering to `ROW_RENDERERS`,
 * and isolates row/block render faults via `<ErrorBoundary>` with automatic cell-recycling reset.
 */
export function ConversationRowHost(props: {
  flightScope?: FlightRow["scope"] | null;
  minimapRows?: MinimapRowRegistrar | null;
  threadId: string;
  row: ConversationRow;
  found: boolean;
  searchQuery?: string | null;
  revealTarget?: EpisodeRevealTarget | null;
  highlightedTaskId?: string | null;
  userBubbleTail: boolean;
  livePresentation?: LivePresentationHooks;
}) {
  const row = () => props.row;
  const kind = computed(() => rowCellKind(props.row));
  const empty = () => rowIsEmpty(props.row);
  const minimapRows = untracked(() => props.minimapRows);
  let rowRef: ViewRef | undefined;
  const minimapNode = minimapRows ? signal<ViewRef | undefined>(undefined) : null;
  if (minimapRows && minimapNode) {
    const minimapKey = computed(() => (isMinimapUserRow(props.row) ? props.row.key : null));
    effect(() => {
      const key = minimapKey();
      if (key === null) return;
      const node = minimapNode();
      if (!node) return;
      minimapRows.register(key, node);
      return () => minimapRows.unregister(key, node);
    });
  }
  const ctx: RowRenderContext = {
    flightRow: props.flightScope ? { scope: props.flightScope, row: () => rowRef } : undefined,
    threadId: () => props.threadId,
    row,
    found: () => props.found,
    searchQuery: () => props.searchQuery ?? null,
    revealTarget: () => props.revealTarget ?? null,
    highlightedTaskId: () => props.highlightedTaskId ?? null,
    userBubbleTail: () => props.userBubbleTail,
    livePresentation: props.livePresentation,
  };
  return (
    <View
      ref={(node) => {
        rowRef = node;
        minimapNode?.set(node);
      }}
      class={`mx-auto w-full ${conversationWidthClass()} rounded-lg corner-squircle px-6 ${empty() ? "" : props.userBubbleTail ? "py-1.5" : "pt-1.5"} ${props.found ? "bg-primary/10" : ""}`}
    >
      <ErrorBoundary
        fallback={(error, reset) => (
          <RowErrorFallback error={error} reset={reset} identity={() => `${props.row.key}\0${kind()}`} />
        )}
      >
        {/* M3: native `<View>` restores dynamic `insert()` tracking inside NSH `<ErrorBoundary>` (`untracked_with`)
            so cross-type `<List>` cell recycling always switches `ROW_RENDERERS[kind()]` while keeping same-kind reuse. */}
        <View class="w-full">{(() => ROW_RENDERERS[kind()](ctx))()}</View>
      </ErrorBoundary>
    </View>
  );
}
