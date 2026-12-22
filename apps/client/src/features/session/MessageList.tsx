// The conversation's message stream, oldest first: at its end it follows a reply as it streams; scrolled up
// it keeps what the user reads where it is (rows growing below or loading above never move it) and offers a way back
// to the end. Older pages load as the user scrolls up.
import { uiText } from "../../platform/fonts.ts";
import {
  cleanup,
  computed,
  effect,
  type InputRef,
  keymap,
  List,
  type ListRef,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Input } from "nsh/base";
import {
  Button,
  ErrorState,
  Hint,
  IconButton,
  ProviderIcon,
  ShimmerText,
  ThinkingOrb,
  TooltipText,
} from "../../components/index.ts";
import { type ModelSelection, type Task, type Turn } from "@suco/protocol/client";
import { describeFailure } from "../../services/host.ts";
import {
  type ConversationRow,
  EPISODE_DELEGATION_PREVIEW_LIMIT,
  findEpisodeMatchKey,
  findRows,
  type FindVisibility,
  orderEpisodeDelegations,
  rowContainsKey,
  sameModel,
} from "../../stores/conversation.ts";
import { collectPrefetchMarkdown } from "../../stores/messagePrefetch.ts";
import { createMessageScrollTracker, FOLLOW_WITHIN, STALE_GROWTH_DEFER_MS } from "../../stores/messageScroll.ts";
import {
  createMessageRowCache,
  EMPTY_ROW_SNAPSHOT,
  endMark,
  type MessageRowSnapshot,
  newMessageSince,
} from "../../stores/messageRows.ts";
import {
  type ConversationLoad,
  conversations,
  hasConversationTrimBaseline,
  loadOlder,
  onConversationInvalidated,
  openConversation,
  pauseConversationTrim,
  recordConversationTrimBaseline,
  retryConversation,
  trimConversation,
} from "../../stores/conversations.ts";
import { liveItemsOf, watchLive, orchestration } from "../../stores/host.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { registerMainList } from "./listActivity.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { locateStep } from "../../stores/delegations.ts";
import { savePosition } from "../../stores/workbench.ts";
import { registerWorkbenchReadingSnapshot, shownTab, updateWorkbench, workbench } from "../../stores/workbenchState.ts";
import { conversationWidthClass } from "../../stores/ui.ts";
import {
  dismissLocate,
  locating,
  locatingHere,
  locateLabel,
  retryableLocateIn,
  retryLocate,
  rowKeyOf,
} from "../delegations/locate.ts";
import { DelegationBlock } from "./DelegationBlock.tsx";
import { ChecklistSnapshotRow } from "./dock/ChecklistSnapshotCard.tsx";
import { DelegationsRow, type EpisodeRevealTarget, EpisodeRow, WaitingDelegationsRow } from "./EpisodeRow.tsx";
import {
  isDelegationExpanded,
  isEpisodeDelegationsExpanded,
  isEpisodeExpanded,
  isToggled,
  isToolsExpanded,
  setEpisodeDelegationsOpen,
  setEpisodeOpen,
  setToolsExpanded,
} from "./expanded.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { cachedMarkdownDocument, hasCachedMarkdownDocument } from "../markdown/index.ts";
import { invalidateFileMenu } from "../workbench/fileMenu.ts";
import { AssistantRow, ItemRow, LiveRow, Reasoning, TurnEnd } from "./Message.tsx";
import { ToolGroup } from "./ToolGroup.tsx";
import { QueuedMessage, QueueHeld } from "./Queued.tsx";
import { RequestCard } from "./RequestCard.tsx";
import { bindFocusedFindKeys, type Pane, registerPaneList } from "./panes.ts";
import { activeLocale, t } from "../../platform/i18n.ts";

const EPISODE_LABEL_OPTIONS = {
  modelName: (selection: Pick<ModelSelection, "provider" | "model">) => untracked(() => modelDisplayName(selection)),
};

const rowOf = <K extends ConversationRow["kind"]>(row: ConversationRow, kind: K) =>
  row.kind === kind ? (row as Extract<ConversationRow, { kind: K }>) : null;

type AssistantRowData = {
  id: string;
  threadId: string;
  text: string;
  streaming: boolean;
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
      threadId: row.live.threadId,
      text: row.live.text,
      streaming: true,
      commentary: row.live.phase === "commentary",
      end: undefined,
    };
  }
  if (row.kind === "item" && row.item.kind === "assistant_message") {
    return {
      id: row.item.id,
      threadId: row.item.threadId,
      text: row.item.text,
      streaming: false,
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

type CellKind =
  | "assistant"
  | "user"
  | "reasoning"
  | "tool_call"
  | "live"
  | "request"
  | "turnEnd"
  | "divider"
  | "switch"
  | "guest"
  | "task"
  | "waiting"
  | "thinking"
  | "queued"
  | "queueHeld"
  | "tools"
  | "delegations"
  | "episode"
  | "checklistSnapshot";

function cellKindOf(row: ConversationRow): CellKind {
  if (assistantRowOf(row) !== null) return "assistant";
  if (reasoningRowOf(row) !== null) return "reasoning";
  if (row.kind === "item") {
    return row.item.kind === "user_message" ? "user" : "tool_call";
  }
  return row.kind;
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
 * One row, recycled natively in place across rows of the same structural kind (per NSH `<List>` rules).
 * Stateful settled request cards remain key-isolated inside their own branch.
 */
function Row(props: {
  threadId: string;
  row: ConversationRow;
  found: boolean;
  revealTarget?: EpisodeRevealTarget | null;
  highlightedTaskId?: string | null;
}) {
  const row = () => props.row;
  const kind = computed(() => cellKindOf(props.row));
  // The row for the model at work when nothing is, or a same-model normal handoff with nothing to announce: of no height.
  const empty = () => {
    const r = row();
    if (r.kind === "thinking") return r.turn === null;
    if (r.kind === "switch") return switchNoticeContent(r.turn, r.from, r.otherConversation) === null;
    return false;
  };
  return (
    <View
      class={`mx-auto w-full ${conversationWidthClass()} rounded-lg corner-squircle px-6 ${empty() ? "" : "py-1.5"} ${props.found ? "bg-primary/10" : ""}`}
    >
      {(() => {
        switch (kind()) {
          case "assistant": {
            const a = keepWhile(row, assistantRowOf);
            return (
              <AssistantRow
                id={a().id}
                threadId={a().threadId}
                text={a().text}
                streaming={a().streaming}
                commentary={a().commentary}
                end={a().end}
              />
            );
          }
          case "reasoning": {
            const r = keepWhile(row, reasoningRowOf);
            return <Reasoning id={r().id} text={r().text} streaming={r().streaming} threadId={props.threadId} />;
          }
          case "user": {
            const r = keepWhile(row, (value) => {
              const item = rowOf(value, "item");
              return item && item.item.kind === "user_message" ? item : null;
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
          }
          case "tool_call": {
            const r = keepWhile(row, (value) => {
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
          }
          case "live": {
            const r = keepWhile(row, (value) => rowOf(value, "live"));
            return <LiveRow live={r().live} />;
          }
          case "request": {
            const r = keepWhile(row, (value) => rowOf(value, "request"));
            return (
              <Each of={[r().key]} key={(key) => key}>
                {() => <RequestCard record={r().request} />}
              </Each>
            );
          }
          case "turnEnd": {
            const r = keepWhile(row, (value) => rowOf(value, "turnEnd"));
            return <TurnEnd turn={r().turn} />;
          }
          case "divider":
            return <Divider />;
          case "switch": {
            const r = keepWhile(row, (value) => rowOf(value, "switch"));
            return <SwitchNotice turn={r().turn} from={r().from} otherConversation={r().otherConversation} />;
          }
          case "guest": {
            const r = keepWhile(row, (value) => rowOf(value, "guest"));
            return <GuestHeader turn={r().turn} />;
          }
          case "task": {
            const r = keepWhile(row, (value) => rowOf(value, "task"));
            return <DelegationBlock task={r().task} superseded={r().superseded} />;
          }
          case "waiting": {
            const r = keepWhile(row, (value) => rowOf(value, "waiting"));
            return <WaitingDelegationsRow count={r().count} />;
          }
          case "thinking": {
            const r = keepWhile(row, (value) => rowOf(value, "thinking"));
            return (
              <If when={r().turn}>
                <Thinking />
              </If>
            );
          }
          case "queued": {
            const r = keepWhile(row, (value) => rowOf(value, "queued"));
            return <QueuedMessage entry={r().entry} status={r().status} />;
          }
          case "queueHeld": {
            const r = keepWhile(row, (value) => rowOf(value, "queueHeld"));
            return <QueueHeld threadId={r().threadId} held={r().held} />;
          }
          case "tools": {
            const r = keepWhile(row, (value) => rowOf(value, "tools"));
            return <ToolGroup rows={r().rows} summary={r().summary} outcomes={r().outcomes} />;
          }
          case "delegations": {
            const r = keepWhile(row, (value) => rowOf(value, "delegations"));
            return (
              <DelegationsRow
                threadId={props.threadId}
                groupId={r().groupId}
                delegations={r().delegations}
                images={r().images}
                approvals={r().approvals}
                highlightedTaskId={props.highlightedTaskId}
              />
            );
          }
          case "episode": {
            const r = keepWhile(row, (value) => rowOf(value, "episode"));
            return (
              <EpisodeRow
                threadId={props.threadId}
                episodeId={r().episodeId}
                live={r().live}
                spinning={r().spinning}
                summary={r().summary}
                liveActivity={r().liveActivity}
                outcomes={r().outcomes}
                steps={r().steps}
                images={r().images}
                innerKeys={r().innerKeys}
                checklists={r().checklists}
                checklistFailed={r().checklistFailed}
                revealTarget={props.revealTarget}
                renderSwitch={(turn, from, otherConversation) => (
                  <SwitchNotice turn={turn} from={from} otherConversation={otherConversation} />
                )}
              />
            );
          }
          case "checklistSnapshot": {
            const r = keepWhile(row, (value) => rowOf(value, "checklistSnapshot"));
            return (
              <ChecklistSnapshotRow
                threadId={props.threadId}
                turnId={r().turnId}
                summary={r().summary}
                failedLabel={r().failedLabel}
                checklist={r().checklist}
              />
            );
          }
        }
      })()}
    </View>
  );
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
        else={<Text class={`${uiText("sm", 400, 20)} text-faint`}>{t("conversation.thinking")}</Text>}
      >
        <ShimmerText
          text={t("conversation.thinking")}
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
    // Being handed over, or never confirmed: the next message starts over with the whole conversation.
    rest = t("messageList.handoffUncertain");
  } else if (handoff?.fromParent) {
    // The first turn of a child conversation started with its parent's summary.
    rest = t("messageList.handoffFromParent");
  } else if (!moved && handoff?.mode === "full" && !otherConversation) {
    // The same model starting over: its conversation could not go on (gone, or too full for what it missed). Not
    // a model speaking as a guest (or back from one) in a conversation of its own: that one is just new.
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
          {/* The model switched to with its provider's logo: sibling flex nodes keep icon, text, and lines centered. */}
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

const modelLabel = (selection: ModelSelection) => modelDisplayName(selection);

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

const rowCache = createMessageRowCache();
registerManagedCache({
  name: "session.messageRows",
  estimatedBytes: () => rowCache.size() * 64 * 1024,
  onThreadDeleted: (threadId) => rowCache.forget(threadId),
  onReset: rowCache.clear,
  onClear: rowCache.clear,
  trim(level) {
    if (level === "critical") rowCache.trim(1);
    else if (level === "high") rowCache.trim(2);
  },
});
onConversationInvalidated(({ evicted, trimmed }) => {
  for (const id of evicted) rowCache.forget(id);
  for (const id of trimmed) rowCache.forget(id);
});

/** `pane`: where it shows (the main view, or the side panel); its find bar and keys are its own. */
export function MessageList(props: { threadId: string; pane: Pane }) {
  const active = contentVisible();
  if (props.pane === "main") registerMainList(props.threadId);
  const liveVersion = signal(0);
  effect(() => {
    if (active()) cleanup(watchLive(props.threadId, liveVersion));
  });
  // Tracks the thread id only: a failed load must not retry by itself when it writes its state.
  effect(() => {
    const threadId = props.threadId;
    untracked(() => openConversation(threadId));
  });
  const load = computed<ConversationLoad | undefined>((previous) =>
    active() ? conversations().get(props.threadId) : previous,
  );
  const failure = () => {
    const current = load();
    return current?.status === "failed" ? current : null;
  };
  const state = computed(() => {
    const current = load();
    return current?.status === "ready" ? current.state : null;
  });
  const threadTasks = computed<readonly Task[]>((previous) => {
    if (!active()) return previous ?? [];
    const next: Task[] = [];
    for (const task of orchestration().tasks.values()) {
      if (task.requesterThreadId === props.threadId) next.push(task);
    }
    if (previous && previous.length === next.length && next.every((task, index) => task === previous[index])) {
      return previous;
    }
    return next;
  });
  const rowSource = computed<MessageRowSnapshot>((previous) => {
    if (!active()) return previous ?? EMPTY_ROW_SNAPSHOT;
    const current = state();
    if (!current) return EMPTY_ROW_SNAPSHOT;
    liveVersion();
    const o = orchestration();
    const { entries, source } = rowCache.get(current);
    const tasks = threadTasks();
    const pending = o.pendingRequests.get(props.threadId);
    const queue = o.queues.get(props.threadId);
    const clearPending = o.threads.get(props.threadId)?.contextClearPending === true;
    return source(
      [current, tasks, pending, queue, clearPending, activeLocale()],
      current,
      () => ({
        state: current,
        entries,
        tasks,
        pending: pending ?? [],
        clearPending,
        queue: queue ?? [],
        labelOptions: EPISODE_LABEL_OPTIONS,
      }),
      liveItemsOf(props.threadId),
    );
  });
  const rows = () => rowSource().rows;

  // ⌘F: find in the currently visible text of the loaded conversation, newest match first. Collapsed
  // work sections, tool outputs, and reasoning bodies are skipped unless manually expanded by the user.
  let list: ListRef | undefined;
  let revealSeq = 0;
  const nextRevealSeq = () => ++revealSeq;
  const finding = signal<{ query: string; at: number; seq: number } | null>(null);
  const findVisibility: FindVisibility = {
    isEpisodeOpen: isEpisodeExpanded,
    isEpisodeDelegationsOpen: isEpisodeDelegationsExpanded,
    isToolsOpen: isToolsExpanded,
    isToolOpen: (id) => isToggled(`tool:${id}`),
    isReasoningOpen: (id) => isToggled(`reasoning:${id}`),
    isCodeBlockOpen: (key) => isToggled(key),
    isDelegationOpen: isDelegationExpanded,
    isChecklistSnapshotOpen: (turnId) => isToggled(`checklist:${turnId}`),
  };
  const newestFirst = (query: string) => findRows(rows(), query, findVisibility).toReversed();
  const matches = computed(() => {
    const f = finding();
    return f ? newestFirst(f.query) : [];
  });
  const activeAt = () => {
    const f = finding();
    const n = matches().length;
    if (!f || n === 0) return null;
    return Math.min(f.at, n - 1);
  };
  const foundKey = () => {
    const at = activeAt();
    if (at === null) return null;
    const index = matches()[at];
    return index === undefined ? null : (rows()[index]?.key ?? null);
  };
  const foundEpisodeTarget = computed<{ rowKey: string; target: EpisodeRevealTarget } | null>(() => {
    const f = finding();
    const at = activeAt();
    if (!f || at === null) return null;
    const index = matches()[at];
    const row = index === undefined ? undefined : rows()[index];
    if (!row || row.kind !== "episode") return null;
    const key = findEpisodeMatchKey(row, f.query, findVisibility);
    return key === null ? null : { rowKey: row.key, target: { key, seq: f.seq } };
  });
  const go = (step: number) => {
    const f = finding();
    const n = matches().length;
    if (!f || n === 0) return;
    const current = Math.min(f.at, n - 1);
    const at = (current + step + n) % n;
    finding.set({ ...f, at, seq: nextRevealSeq() });
    clearDeferredScroll();
    scrollTracker.release();
    list?.scrollToIndex({ index: matches()[at]!, animated: false, viewPosition: 0.5 });
  };
  // Store only the last reading offset & row anchor, never answer fields or a list instance. The owner and tab id
  // are captured before teardown so a late unmount cannot write into another owner's stack.
  const stack = props.pane === "side" ? untracked(workbench) : null;
  const id = stack?.activeTabId;
  const readingThread = props.threadId;
  const previous = id != null ? stack?.positions.get(id) : undefined;
  let reading: number | null = previous?.targetThreadId === readingThread ? previous.y : null;
  let readingAnchor: { key: string; offset: number } | null =
    previous?.targetThreadId === readingThread && previous.anchorKey !== undefined
      ? { key: previous.anchorKey, offset: previous.anchorOffset ?? 0 }
      : null;
  const restoreY = reading;
  const restoreAnchor = readingAnchor;
  let restored = restoreY === null;

  // Start `away` as `true` when restoring a saved scrolled-up side-chat reading position so the initial
  // baseline effect never trims the anchor away before `scrollToIndex` runs (R3-S1).
  const away = signal(restoreY !== null);
  const far = signal(false);
  // Pre-search / pre-locate baselines live in `conversations.ts` (`TrimBaselineTracker`) so re-opening `⌘F`,
  // locating an already-loaded message, or unmounting mid-`loadOlder` all share one source of truth.
  const flushTrimIfSafe = () => {
    if (!restored) return;
    if (!hasConversationTrimBaseline(props.threadId)) return;
    if (untracked(locating)?.threadId === props.threadId) return;
    trimConversation(props.threadId);
  };
  const closeFind = () => {
    const hadFind = untracked(finding) !== null;
    if (!hadFind) return false;
    finding.set(null);
    if (!untracked(away) || (!untracked(active) && props.pane === "main")) {
      flushTrimIfSafe();
    }
    return true;
  };
  effect(() => {
    if (away()) {
      untracked(() => pauseConversationTrim(props.threadId));
    } else if (untracked(finding) === null) {
      untracked(flushTrimIfSafe);
    }
  });
  // ⌘F and Esc reach the find bar through the pane router (`panes.ts`): the side panel's bar is not the main one's.
  let findField: InputRef | undefined;
  effect(() => {
    if (!active()) {
      closeFind();
      if (props.pane === "main") untracked(flushTrimIfSafe);
      if (untracked(locating)?.threadId === props.threadId) locating.set(null);
      list?.clearSelection();
      return;
    }
    registerPaneList(
      untracked(() => props.pane),
      {
        find: () => {
          if (untracked(finding) === null) {
            recordConversationTrimBaseline(props.threadId, untracked(state)?.oldestOrdinal ?? null);
            finding.set({ query: "", at: 0, seq: nextRevealSeq() });
          } else findField?.focus();
        },
        findOpen: () => finding() !== null,
        dismissFind: () => closeFind(),
        toEnd: (threadId) => {
          if (threadId === props.threadId) jumpToEnd();
        },
      },
    );
  });

  // Away from the end: past `FOLLOW_WITHIN` the list keeps what the user reads where it is instead of following (its
  // `maintainVisibleContentPosition`), and the way back shows; `far` is past `FAR` (where it shows with nothing at work).
  const scrollTracker = createMessageScrollTracker();
  let deferredScroll: ReturnType<typeof setTimeout> | null = null;
  const clearDeferredScroll = () => {
    if (deferredScroll !== null) {
      clearTimeout(deferredScroll);
      deferredScroll = null;
    }
  };
  cleanup(clearDeferredScroll);
  const jumpToEnd = () => {
    clearDeferredScroll();
    away.set(false);
    far.set(false);
    if (!list) return;
    scrollTracker.expectEnd();
    list.scrollToEnd({ animated: false });
  };
  let measureSeq = 0;
  let disposed = false;
  cleanup(() => {
    disposed = true;
    measureSeq++;
  });
  if (stack && id != null) {
    const owner = stack.ownerThreadId;
    cleanup(
      registerWorkbenchReadingSnapshot(owner, id, () => ({
        targetThreadId: readingThread,
        y: reading,
        anchor: readingAnchor,
      })),
    );
    cleanup(() => updateWorkbench((s) => savePosition(s, id, readingThread, reading, readingAnchor), owner));
  }
  effect(() => {
    if (restored || restoreY === null || !state() || !rows().length) return;
    const timer = setTimeout(() => {
      restored = true;
      clearDeferredScroll();
      scrollTracker.release();
      if (restoreAnchor) {
        const index = untracked(rows).findIndex((r) => r.key === restoreAnchor.key);
        if (index >= 0) {
          list?.scrollToIndex({ index, viewPosition: 0, viewOffset: -restoreAnchor.offset, animated: false });
          return;
        }
      }
      list?.scrollToOffset({ offset: restoreY, animated: false });
    }, 0);
    cleanup(() => clearTimeout(timer));
  });
  const applyScrollState = (isAway: boolean, isFar: boolean, offsetY: number) => {
    if (restored) {
      reading = isAway ? offsetY : null;
      measureSeq++;
      // Drop any stale anchor immediately so a fast tab switch never pairs a new Y offset with an old anchor.
      readingAnchor = null;
      if (isAway && props.pane === "side" && list) {
        const seq = measureSeq;
        const snapshotRows = untracked(rows);
        void list.measureScrollPosition().then(
          (pos) => {
            if (disposed || seq !== measureSeq || !pos) return;
            if (untracked(rows) !== snapshotRows) return;
            const row = snapshotRows[pos.index];
            if (row) readingAnchor = { key: row.key, offset: pos.offset };
          },
          () => {},
        );
      }
    }
    if (isAway !== untracked(away)) away.set(isAway);
    if (isFar !== untracked(far)) far.set(isFar);
  };
  const onScroll = (e: { offset: { y: number }; contentSize: { height: number }; size: { height: number } }) => {
    if (!active() || !restored) return;
    const decision = scrollTracker.onScroll(
      { y: e.offset.y, contentHeight: e.contentSize.height, viewportHeight: e.size.height },
      untracked(away),
      Date.now(),
    );
    if (decision.kind === "ignore") return;
    clearDeferredScroll();
    if (decision.kind === "defer") {
      deferredScroll = setTimeout(() => {
        deferredScroll = null;
        if (!untracked(active)) return;
        applyScrollState(decision.away, decision.far, decision.offsetY);
      }, STALE_GROWTH_DEFER_MS);
      return;
    }
    applyScrollState(decision.away, decision.far, decision.offsetY);
  };
  const onPrefetch = ({ first, last }: { first: number; last: number }) => {
    if (!untracked(active)) return;
    for (const text of collectPrefetchMarkdown(untracked(rowSource), first, last)) {
      if (!hasCachedMarkdownDocument(text, true)) cachedMarkdownDocument(text, true);
    }
  };
  // Something new came while the user read further up: the way back says so. A new message, reply, request or
  // delegation is new; a reply growing, calls folding into one row and what waits in the queue are not.
  // Older pages loading at the top are not new: only a message that comes after the end there was (`newMessageSince`).
  const fresh = signal(false);
  let end: ReturnType<typeof endMark> | null = null;
  effect(() => {
    const all = rows();
    if (untracked(away) && newMessageSince(all, end)) fresh.set(true);
    end = endMark(all);
  });
  effect(() => {
    if (!away()) fresh.set(false);
  });
  const atWork = computed(() => {
    const current = state();
    if (!current) return false;
    for (const turn of current.turns.values()) if (turn.status === "pending" || turn.status === "running") return true;
    return false;
  });
  // The content grows below what the user reads without a scroll, so `far` is as of the last scroll: away from the
  // end when a turn finishes, the reply grew past where the user stopped, and the way back stays (the next scroll
  // measures again).
  let wasAtWork = false;
  effect(() => {
    const working = atWork();
    if (wasAtWork && !working && untracked(away)) far.set(true);
    wasAtWork = working;
  });
  const showBack = () => (atWork() ? away() : far());

  // "定位到主对话" (the delegations Tab) and a message ⌘K found: older pages load until the task's block or the
  // message is in, then it scrolls into view and is highlighted a moment. A failure or a target not there stops it;
  // the Tab says so for a block, the bar over the conversation for a message.
  const highlighted = signal<string | null>(null);
  const locatedEpisodeTarget = signal<{ rowKey: string; target: EpisodeRevealTarget } | null>(null);
  const locatedDelegation = signal<{ rowKey: string; taskId: string } | null>(null);
  let unhighlight: ReturnType<typeof setTimeout> | null = null;
  let scroll: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const cancelLocate = () => {
    generation++;
    clearTimeout(scroll);
    if (unhighlight) clearTimeout(unhighlight);
    highlighted.set(null);
    locatedEpisodeTarget.set(null);
    locatedDelegation.set(null);
  };
  let opened = false;
  effect(() => {
    if (!active()) {
      clearDeferredScroll();
      scrollTracker.deactivate();
      // Reset retained main-pane indicators while hidden so revisiting never plays a fade-out flash.
      if (props.pane === "main") {
        away.set(false);
        far.set(false);
      }
      return;
    }
    cleanup(() => {
      cancelLocate();
      invalidateFileMenu();
    });
    // New lists already use initialScrollAtEnd. Only a retained main list resets to the end on revisit;
    // retained side/child tabs keep their live reading position across tab switches.
    if (props.pane === "main" && opened && untracked(locating)?.threadId !== props.threadId) {
      jumpToEnd();
    }
    opened = true;
  });
  effect(() => {
    if (!active() || props.pane !== "main") return;
    const target = locating();
    if (!target || target.phase !== "loading" || target.threadId !== props.threadId) return;
    untracked(cancelLocate);
    const step = locateStep(load(), target.ordinal);
    if (step.kind === "wait") return;
    untracked(() => {
      if (step.kind === "loadOlder") {
        recordConversationTrimBaseline(props.threadId, untracked(state)?.oldestOrdinal ?? null);
        return void loadOlder(props.threadId);
      }
      if (step.kind === "failed")
        return locating.set({ ...target, phase: "failed", error: step.error, retry: step.retry });
      const key = rowKeyOf(target.target);
      const matched = rows().find((r) => rowContainsKey(r, key));
      if (!matched) return locating.set({ ...target, phase: "notFound" });
      locating.set(null);
      let revealInEpisode = false;
      let delegationHighlightId: string | null = null;
      if (matched.kind === "delegations") {
        const locatedTaskId = target.target.kind === "task" ? target.target.taskId : null;
        if (locatedTaskId !== null && matched.delegations.some((entry) => entry.task.id === locatedTaskId)) {
          const ordered = orderEpisodeDelegations(matched.delegations);
          const pos = ordered.findIndex((entry) => entry.task.id === locatedTaskId);
          if (pos >= EPISODE_DELEGATION_PREVIEW_LIMIT) {
            setEpisodeDelegationsOpen(matched.groupId, true, props.threadId);
          }
          delegationHighlightId = locatedTaskId;
        }
      } else if (matched.kind === "episode") {
        setEpisodeOpen(matched.episodeId, true, props.threadId);
        revealInEpisode = key !== matched.key;
      } else if (matched.kind === "tools") {
        setToolsExpanded(
          matched.rows.map((r) => r.key),
          true,
          props.threadId,
        );
      }
      highlighted.set(delegationHighlightId === null ? matched.key : null);
      locatedDelegation.set(
        delegationHighlightId !== null ? { rowKey: matched.key, taskId: delegationHighlightId } : null,
      );
      locatedEpisodeTarget.set(
        matched.kind === "episode" && revealInEpisode
          ? { rowKey: matched.key, target: { key, seq: nextRevealSeq() } }
          : null,
      );
      unhighlight = setTimeout(() => {
        highlighted.set(null);
        locatedEpisodeTarget.set(null);
        locatedDelegation.set(null);
      }, 2000);
      // After the list has the pages just loaded.
      const mine = generation;
      scroll = setTimeout(() => {
        if (!active() || mine !== generation) return;
        const index = rows().findIndex((r) => rowContainsKey(r, key));
        if (index >= 0) {
          clearDeferredScroll();
          scrollTracker.release();
          list?.scrollToIndex({ index, animated: !reduceMotion(), viewPosition: 0.5 });
        }
      }, 50);
    });
  });
  // Auto-backfill when the latest page has older history (`hasMore`) but zero visible list rows
  // (e.g. only a dock-rendered pending approval after a tight 1 MiB page or rollback). Monotonic cursor guard
  // prevents infinite loops if a degenerate page fails to lower `oldestOrdinal`.
  let lastAutoBackfillCursor: number | null | undefined = undefined;
  effect(() => {
    if (!active()) return;
    const current = load();
    if (current?.status !== "ready") return;
    if (rows().length > 0 || !current.state.hasMore) {
      lastAutoBackfillCursor = undefined;
      return;
    }
    if (current.loadingOlder || current.olderError !== null) return;
    const cursor = current.state.oldestOrdinal;
    if (cursor === lastAutoBackfillCursor) return;
    lastAutoBackfillCursor = cursor;
    untracked(() => void loadOlder(props.threadId));
  });
  // Finding covers the whole conversation: older pages load until there are none, before "no results" shows.
  // A page that failed stops it there: the bar says so (with the error) and offers to go on.
  const older = (): OlderPages => {
    const current = load();
    if (finding() === null || current?.status !== "ready" || !current.state.hasMore) return { state: "done" };
    return current.olderError !== null
      ? { state: "failed", error: describeFailure(current.olderError) }
      : { state: "loading" };
  };
  effect(() => {
    if (!active()) return;
    const f = finding();
    const current = load();
    if (!f || f.query.trim() === "" || current?.status !== "ready") return;
    if (current.state.hasMore && !current.loadingOlder && current.olderError === null) {
      untracked(() => void loadOlder(props.threadId));
    }
  });
  return (
    <View class="flex-1">
      <If when={failure()}>
        {(failed) => (
          <ErrorState
            title={failed().forbidden ? t("messageList.noReadPermission") : t("messageList.loadHistoryFailed")}
            error={describeFailure(failed().error)}
            onRetry={
              failed().forbidden
                ? undefined
                : () => (retryableLocateIn(props.threadId) ? retryLocate() : retryConversation(props.threadId))
            }
          />
        )}
      </If>
      <If when={load()?.status === "loading"}>
        <Hint text={t("images.loading")} class="px-6 py-8 text-center" />
      </If>
      <MessageLocateStatus threadId={props.threadId} />
      <If when={load()?.status === "ready"}>
        <If when={finding()}>
          {(f) => (
            <FindBar
              pane={props.pane}
              fieldRef={(node) => (findField = node)}
              query={f().query}
              position={activeAt() === null ? null : activeAt()! + 1}
              total={matches().length}
              older={older()}
              onRetry={() => void loadOlder(props.threadId)}
              onQuery={(query) => {
                finding.set({ query, at: 0, seq: nextRevealSeq() });
                const first = newestFirst(query)[0];
                if (first !== undefined) {
                  clearDeferredScroll();
                  scrollTracker.release();
                  list?.scrollToIndex({ index: first, animated: false, viewPosition: 0.5 });
                }
              }}
              onStep={go}
              onClose={() => closeFind()}
            />
          )}
        </If>
        <List
          ref={(node) => {
            const mounted = node !== undefined && node !== list;
            list = node;
            if (mounted && restored) {
              clearDeferredScroll();
              scrollTracker.expectEnd();
            }
          }}
          each={rowSource()}
          keyExtractor={(row) => row.key}
          estimatedItemSize={200}
          class="flex-1"
          contentClass="py-4"
          initialScrollAtEnd
          maintainVisibleContentPosition={{ autoscrollToBottomThreshold: FOLLOW_WITHIN }}
          scrollEventThrottle={50}
          onScroll={onScroll}
          onScrollDragStart={() => {
            clearDeferredScroll();
            scrollTracker.userScrollStart();
          }}
          onScrollDragEnd={() => scrollTracker.userScrollEnd()}
          onScrollEnd={() => scrollTracker.userScrollEnd()}
          onPrefetch={onPrefetch}
          onLoadMoreAtStart={() => {
            if (active()) void loadOlder(props.threadId);
          }}
          empty={
            <If
              when={!state()?.hasMore}
              else={
                <View class="items-center gap-2 px-6 py-8">
                  <If
                    when={
                      load()?.status === "ready" &&
                      (load() as Extract<ConversationLoad, { status: "ready" }>).olderError !== null
                    }
                  >
                    <Text class={`${uiText("xs")} text-destructive`}>
                      {t("messageList.olderLoadFailed", {
                        error: describeFailure(
                          load()?.status === "ready"
                            ? (load() as Extract<ConversationLoad, { status: "ready" }>).olderError
                            : null,
                        ),
                      })}
                    </Text>
                    <Button label={t("common.retry")} variant="ghost" onPress={() => void loadOlder(props.threadId)} />
                  </If>
                  <If
                    when={
                      load()?.status === "ready" &&
                      (load() as Extract<ConversationLoad, { status: "ready" }>).olderError === null
                    }
                  >
                    <Hint text={t("messageList.loadingOlder")} class="text-center" />
                    <If when={!(load() as Extract<ConversationLoad, { status: "ready" }>).loadingOlder}>
                      <Button
                        label={t("common.retry")}
                        variant="ghost"
                        onPress={() => void loadOlder(props.threadId)}
                      />
                    </If>
                  </If>
                </View>
              }
            >
              <If when={orchestration().threads.get(props.threadId)?.origin === "side"}>
                <Hint text={t("messageList.sideEmptyHint")} class="px-6 py-8 text-center" />
              </If>
            </If>
          }
          header={<OlderStatus threadId={props.threadId} />}
        >
          {(row) => {
            const revealTarget = () => {
              const rowKey = row().key;
              const loc = locatedEpisodeTarget();
              if (loc?.rowKey === rowKey) return loc.target;
              const found = foundEpisodeTarget();
              if (found?.rowKey === rowKey) return found.target;
              return null;
            };
            const highlightedTaskId = () => {
              const loc = locatedDelegation();
              return loc?.rowKey === row().key ? loc.taskId : null;
            };
            return (
              <Row
                threadId={props.threadId}
                row={row()}
                found={row().key === foundKey() || row().key === highlighted()}
                revealTarget={revealTarget()}
                highlightedTaskId={highlightedTaskId()}
              />
            );
          }}
        </List>
        <BackToEnd shown={showBack()} fresh={fresh()} onPress={jumpToEnd} />
      </If>
    </View>
  );
}

/** Where going to a message ⌘K found stands, while it is under way or when it could not get there. */
function MessageLocateStatus(props: { threadId: string }) {
  // Only over the conversation it is in: not over the side panel's while the main one locates.
  const here = () => {
    // Keep loading, errors and retry visible after uncovering main closes the delegations drawer.
    const tab = shownTab();
    const listShown = tab?.kind === "delegations" && tab.inspectedChildId === null;
    const l = locatingHere("item") ?? (listShown ? null : locatingHere("task"));
    return l?.threadId === props.threadId ? l : null;
  };
  return (
    <If when={here()}>
      {(l) => (
        <View class={`mx-auto w-full ${conversationWidthClass()} flex-row items-center gap-2 px-6 pt-2`}>
          <View class="min-w-0 flex-1 flex-row items-center gap-2 rounded-lg corner-squircle border border-border bg-card px-3 py-1.5">
            <Text
              class={`min-w-0 flex-1 ${uiText("xs")} ${l().phase === "failed" ? "text-destructive" : "text-muted-foreground"}`}
            >
              {locateLabel(l())}
            </Text>
            <If
              when={(() => {
                const c = l();
                return c.phase === "failed" && c.retry !== null;
              })()}
            >
              <Button label={t("common.retry")} variant="ghost" onPress={retryLocate} />
            </If>
            <IconButton icon="close" label={t("delegations.dismissNotice")} size="xs" onPress={dismissLocate} />
          </View>
        </View>
      )}
    </If>
  );
}

/** Whether older pages are still to be searched: loading, stopped by a failure, or all searched. */
type OlderPages = { state: "loading" } | { state: "failed"; error: string } | { state: "done" };

/**
 * The find bar over the conversation: Enter goes to the next (older) match, ⇧Enter back, Esc closes (through the
 * pane router, which closes the bar of the pane with the focus before it stops anything).
 */
function FindBar(props: {
  pane: Pane;
  fieldRef: (node: InputRef) => void;
  query: string;
  position: number | null;
  total: number;
  /** While older pages are not all searched, no result (or the count) is not final yet. */
  older: OlderPages;
  onRetry: () => void;
  onQuery: (query: string) => void;
  onStep: (step: number) => void;
  onClose: () => void;
}) {
  // The query field keeps Escape and ⇧Tab to itself: while it has the focus (and no input method composes in it),
  // they go to this pane's router; ⇧Enter goes back a match.
  const focused = signal(false);
  const composing = signal(false);
  const active = () => focused() && !composing();
  bindFocusedFindKeys(
    untracked(() => props.pane),
    active,
  );
  effect(() => {
    if (!active()) return;
    cleanup(keymap.bind("shift+enter", () => props.onStep(-1), { when: "always", overFocused: true }));
  });
  return (
    <View class="absolute right-6 top-2 z-10 flex-row items-center gap-1 rounded-lg corner-squircle border border-border bg-popover px-2 py-1 shadow-md">
      <Input
        ref={props.fieldRef}
        accessibilityLabel={t("messageList.findInSessionA11y")}
        placeholder={t("messageList.findPlaceholder")}
        autoFocus
        value={props.query}
        onChange={({ value }) => props.onQuery(value)}
        onSubmit={() => props.onStep(1)}
        onFocus={() => focused.set(true)}
        onBlur={() => {
          focused.set(false);
          composing.set(false);
        }}
        onCompositionChange={({ composing: on }) => composing.set(on)}
        class={`h-7 w-56 rounded-md corner-squircle px-2 ${uiText("sm")} text-foreground`}
      />
      <Text
        class={`w-14 text-center ${uiText("xs")} ${props.older.state === "failed" ? "text-destructive" : "text-faint"}`}
        tooltip={
          props.older.state === "failed" ? (
            <TooltipText text={t("messageList.olderLoadFailed", { error: props.older.error })} />
          ) : undefined
        }
      >
        {props.query.trim() === ""
          ? ""
          : props.position !== null
            ? `${props.position}/${props.total}${props.older.state === "done" ? "" : "+"}`
            : props.older.state === "loading"
              ? t("messageList.searching")
              : props.older.state === "failed"
                ? t("messageList.loadFailed")
                : t("messageList.noResults")}
      </Text>
      <If when={props.older.state === "failed" && props.query.trim() !== ""}>
        <Button label={t("common.retry")} variant="ghost" onPress={props.onRetry} />
      </If>
      <Button label={t("messageList.nextMatch")} variant="ghost" onPress={() => props.onStep(1)} />
      <IconButton icon="close" label={t("messageList.closeFind")} size="sm" onPress={props.onClose} />
    </View>
  );
}

/**
 * Back to the end of the conversation, over its bottom edge while the user reads further up; a dot when something new
 * came since. Always there, faded out when not wanted (so it fades out too); with reduced motion it only fades.
 */
function BackToEnd(props: { shown: boolean; fresh: boolean; onPress: () => void }) {
  return (
    <View class="absolute inset-x-0 bottom-3 items-center" style={{ pointerEvents: "box-none" }}>
      <View
        class={`transition duration-150 ease-out ${props.shown ? "opacity-100" : "pointer-events-none opacity-0 duration-100 motion-safe:translate-y-1.5 motion-safe:scale-[0.97]"}`}
      >
        <IconButton
          icon="arrowDown"
          label={props.fresh ? t("messageList.backToBottomFresh") : t("messageList.backToBottom")}
          tooltip
          onPress={props.onPress}
          class="rounded-full border border-border bg-popover shadow-md"
        />
        <If when={props.fresh}>
          <View class="pointer-events-none absolute right-0.5 top-0.5 size-2 rounded-full bg-primary" />
        </If>
      </View>
    </View>
  );
}

/** Shown above the oldest loaded row (the list's header). */
function OlderStatus(props: { threadId: string }) {
  const load = () => {
    const current = conversations().get(props.threadId);
    return current?.status === "ready" ? current : null;
  };
  return (
    <View class="items-center py-2">
      <If when={load()?.loadingOlder}>
        <Text class={`${uiText("xs")} text-faint`}>{t("messageList.loadingOlder")}</Text>
      </If>
      <If when={load()?.state.hasMore && !load()?.loadingOlder && load()?.olderError === null}>
        <Button label={t("messageList.loadOlder")} variant="ghost" onPress={() => void loadOlder(props.threadId)} />
      </If>
      <If when={load()?.olderError !== null && load()?.olderError !== undefined}>
        <View class="flex-row items-center gap-2">
          <Text class={`${uiText("xs")} text-destructive`}>
            {t("messageList.olderLoadFailed", { error: describeFailure(load()?.olderError) })}
          </Text>
          <Button label={t("common.retry")} variant="ghost" onPress={() => void loadOlder(props.threadId)} />
        </View>
      </If>
    </View>
  );
}
