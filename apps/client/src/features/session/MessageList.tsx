// The conversation's message stream, oldest first: at its end it follows a reply as it streams; scrolled up
// it keeps what the user reads where it is (rows growing below or loading above never move it) and offers a way back
// to the end. Older pages load as the user scrolls up.
import { uiFont, uiText } from "../../platform/fonts.ts";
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
} from "../../components/index.ts";
import { type ModelSelection, type Turn } from "@suco/protocol";
import { describeFailure } from "../../services/host.ts";
import {
  type ConversationRow,
  findRows,
  type FindVisibility,
  rowContainsKey,
  sameModel,
} from "../../stores/conversation.ts";
import { createMessageRowCache, endMark, newMessageSince } from "../../stores/messageRows.ts";
import {
  type ConversationLoad,
  conversations,
  loadOlder,
  openConversation,
  retryConversation,
} from "../../stores/conversations.ts";
import {
  deviceCache,
  onOrchestrationEvent,
  onOrchestrationReset,
  liveItems,
  watchLive,
  orchestration,
} from "../../stores/host.ts";
import { registerMainList } from "./listActivity.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { locateStep } from "../../stores/delegations.ts";
import { savePosition } from "../../stores/workbench.ts";
import { shownTab, updateWorkbench, workbench } from "../../stores/workbenchState.ts";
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
import { EpisodeRow, WaitingDelegationsRow } from "./EpisodeRow.tsx";
import {
  isDelegationExpanded,
  isEpisodeExpanded,
  isToggled,
  isToolsExpanded,
  setEpisodeOpen,
  setToolsExpanded,
} from "./expanded.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { AssistantRow, invalidateFileMenu, ItemRow, LiveRow, TurnEnd } from "./Message.tsx";
import { ToolGroup } from "./ToolGroup.tsx";
import { QueuedMessage, QueueHeld } from "./Queued.tsx";
import { RequestCard } from "./RequestCard.tsx";
import { bindFocusedFindKeys, type Pane, registerPaneList } from "./panes.ts";
import { activeLocale, t } from "../../platform/i18n.ts";

/** Within this of the end (pt) the list follows the conversation as it grows; further up it stays where it is. */
const FOLLOW_WITHIN = 24;
/** With nothing at work, the way back to the end shows only this far up (pt): a little scroll is not reading back. */
const FAR = 200;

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

/**
 * One row. A recycled cell shows another row by key: its content is made again then, so what a row keeps of its
 * own (a form's values, an expanded block) never carries over to the next.
 */
function Row(props: { threadId: string; row: ConversationRow; found: boolean }) {
  return (
    <Each of={[props.row.key]} key={(key) => key}>
      {() => <RowContent threadId={props.threadId} row={props.row} found={props.found} />}
    </Each>
  );
}

function RowContent(props: { threadId: string; row: ConversationRow; found: boolean }) {
  const row = () => props.row;
  // The row for the model at work when nothing is, or a same-model normal handoff with nothing to announce: of no height.
  const empty = () => {
    const r = row();
    if (r.kind === "thinking") return r.turn === null;
    if (r.kind === "switch") return switchNoticeContent(r.turn, r.from, r.otherConversation) === null;
    return false;
  };
  const nonAssistantItem = () => {
    const r = rowOf(row(), "item");
    return r && r.item.kind !== "assistant_message" ? r : null;
  };
  const nonAssistantLive = () => {
    const r = rowOf(row(), "live");
    return r && r.live.kind !== "assistant_message" ? r : null;
  };
  return (
    <View
      class={`mx-auto w-full ${conversationWidthClass()} rounded-lg px-6 ${empty() ? "" : "py-1.5"} ${props.found ? "bg-primary/10" : ""}`}
    >
      <If when={assistantRowOf(row())}>
        {(a) => (
          <AssistantRow
            id={a().id}
            threadId={a().threadId}
            text={a().text}
            streaming={a().streaming}
            commentary={a().commentary}
            end={a().end}
          />
        )}
      </If>
      <If when={nonAssistantItem()}>
        {(r) => (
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
        )}
      </If>
      <If when={rowOf(row(), "request")}>{(r) => <RequestCard record={r().request} />}</If>
      <If when={nonAssistantLive()}>{(r) => <LiveRow live={r().live} />}</If>
      <If when={rowOf(row(), "turnEnd")}>{(r) => <TurnEnd turn={r().turn} />}</If>
      <If when={row().kind === "divider"}>
        <Divider />
      </If>
      <If when={rowOf(row(), "switch")}>
        {(r) => <SwitchNotice turn={r().turn} from={r().from} otherConversation={r().otherConversation} />}
      </If>
      <If when={rowOf(row(), "guest")}>{(r) => <GuestHeader turn={r().turn} />}</If>
      <If when={rowOf(row(), "task")}>{(r) => <DelegationBlock task={r().task} />}</If>
      <If when={rowOf(row(), "waiting")}>{(r) => <WaitingDelegationsRow count={r().count} />}</If>
      <If when={rowOf(row(), "thinking")?.turn}>
        <Thinking />
      </If>
      <If when={rowOf(row(), "queued")}>{(r) => <QueuedMessage entry={r().entry} status={r().status} />}</If>
      <If when={rowOf(row(), "queueHeld")}>{(r) => <QueueHeld threadId={r().threadId} held={r().held} />}</If>
      <If when={rowOf(row(), "tools")}>
        {(r) => <ToolGroup rows={r().rows} summary={r().summary} outcomes={r().outcomes} />}
      </If>
      <If when={rowOf(row(), "episode")}>
        {(r) => (
          <EpisodeRow
            threadId={props.threadId}
            episodeId={r().episodeId}
            live={r().live}
            spinning={r().spinning}
            summary={r().summary}
            outcomes={r().outcomes}
            steps={r().steps}
            images={r().images}
            innerKeys={r().innerKeys}
            checklists={r().checklists}
            checklistFailed={r().checklistFailed}
            renderSwitch={(turn, from, otherConversation) => (
              <SwitchNotice turn={turn} from={from} otherConversation={otherConversation} />
            )}
          />
        )}
      </If>
      <If when={rowOf(row(), "checklistSnapshot")}>
        {(r) => (
          <ChecklistSnapshotRow
            turnId={r().turnId}
            summary={r().summary}
            failedLabel={r().failedLabel}
            checklist={r().checklist}
          />
        )}
      </If>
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
onOrchestrationReset(rowCache.clear);
deviceCache.onClear(rowCache.clear);
onOrchestrationEvent((event) => {
  if (event.type === "thread.deleted") rowCache.forget(event.payload.threadId);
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
  const load = computed<ConversationLoad | undefined>((previous: ConversationLoad | undefined) =>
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
  const rows = computed<ConversationRow[]>((previous: ConversationRow[] | undefined) => {
    if (!active()) return previous ?? [];
    const current = state();
    if (!current) return [];
    liveVersion();
    const o = orchestration();
    const { entries, memo } = rowCache.get(current);
    const pending = o.pendingRequests.get(props.threadId);
    const queue = o.queues.get(props.threadId);
    const clearPending = o.threads.get(props.threadId)?.contextClearPending === true;
    return memo(
      [current, o.tasks, pending, queue, clearPending, activeLocale()],
      current,
      () => ({
        state: current,
        entries,
        tasks: [...o.tasks.values()].filter((task) => task.requesterThreadId === props.threadId),
        pending: pending ?? [],
        clearPending,
        queue: queue ?? [],
      }),
      [...liveItems.values()],
    );
  });

  // ⌘F: find in the currently visible text of the loaded conversation, newest match first. Collapsed
  // work sections, tool outputs, and reasoning bodies are skipped unless manually expanded by the user.
  let list: ListRef | undefined;
  const finding = signal<{ query: string; at: number } | null>(null);
  const findVisibility: FindVisibility = {
    isEpisodeOpen: isEpisodeExpanded,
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
  const go = (step: number) => {
    const f = finding();
    const n = matches().length;
    if (!f || n === 0) return;
    const current = Math.min(f.at, n - 1);
    const at = (current + step + n) % n;
    finding.set({ ...f, at });
    list?.scrollToIndex({ index: matches()[at]!, animated: false, viewPosition: 0.5 });
  };
  // ⌘F and Esc reach the find bar through the pane router (`panes.ts`): the side panel's bar is not the main one's.
  let findField: InputRef | undefined;
  effect(() => {
    if (!active()) {
      finding.set(null);
      if (untracked(locating)?.threadId === props.threadId) locating.set(null);
      list?.clearSelection();
      return;
    }
    registerPaneList(
      untracked(() => props.pane),
      {
        find: () => {
          if (untracked(finding) === null) finding.set({ query: "", at: 0 });
          else findField?.focus();
        },
        findOpen: () => finding() !== null,
        dismissFind: () => {
          if (untracked(finding) === null) return false;
          finding.set(null);
          return true;
        },
        toEnd: (threadId) => {
          if (threadId === props.threadId) list?.scrollToEnd({ animated: false });
        },
      },
    );
  });

  // Away from the end: past `FOLLOW_WITHIN` the list keeps what the user reads where it is instead of following (its
  // `maintainVisibleContentPosition`), and the way back shows; `far` is past `FAR` (where it shows with nothing at work).
  const away = signal(false);
  const far = signal(false);
  // Store only the last reading offset, never answer fields or a list instance. The owner and tab id
  // are captured before teardown so a late unmount cannot write into another owner's stack.
  const stack = props.pane === "side" ? untracked(workbench) : null;
  const id = stack?.activeTabId;
  const readingThread = props.threadId;
  const previous = id != null ? stack?.positions.get(id) : undefined;
  let reading = previous?.targetThreadId === readingThread ? previous.y : null;
  if (stack && id != null) {
    const owner = stack.ownerThreadId;
    cleanup(() => updateWorkbench((s) => savePosition(s, id, readingThread, reading), owner));
  }
  const restoreY = reading;
  let restored = restoreY === null;
  effect(() => {
    if (restored || restoreY === null || !state() || !rows().length) return;
    const timer = setTimeout(() => {
      restored = true;
      list?.scrollToOffset({ offset: restoreY, animated: false });
    }, 0);
    cleanup(() => clearTimeout(timer));
  });
  const onScroll = (e: { offset: { y: number }; contentSize: { height: number }; size: { height: number } }) => {
    if (!active()) return;
    const distance = e.contentSize.height - e.size.height - e.offset.y;
    const isAway = distance > FOLLOW_WITHIN;
    if (restored) reading = isAway ? e.offset.y : null;
    if (isAway !== untracked(away)) away.set(isAway);
    const isFar = distance > FAR;
    if (isFar !== untracked(far)) far.set(isFar);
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
  let unhighlight: ReturnType<typeof setTimeout> | null = null;
  let scroll: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const cancelLocate = () => {
    generation++;
    clearTimeout(scroll);
    if (unhighlight) clearTimeout(unhighlight);
    highlighted.set(null);
  };
  let opened = false;
  effect(() => {
    if (!active()) return;
    cleanup(() => {
      cancelLocate();
      invalidateFileMenu();
    });
    // New lists already use initialScrollAtEnd. Only a retained main list needs a reset.
    if (opened && untracked(locating)?.threadId !== props.threadId) {
      away.set(false);
      far.set(false);
      list?.scrollToEnd({ animated: false });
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
      if (step.kind === "loadOlder") return void loadOlder(props.threadId);
      if (step.kind === "failed")
        return locating.set({ ...target, phase: "failed", error: step.error, retry: step.retry });
      const key = rowKeyOf(target.target);
      const matched = rows().find((r) => rowContainsKey(r, key));
      if (!matched) return locating.set({ ...target, phase: "notFound" });
      locating.set(null);
      if (matched.kind === "episode") setEpisodeOpen(matched.episodeId, true);
      else if (matched.kind === "tools")
        setToolsExpanded(
          matched.rows.map((r) => r.key),
          true,
        );
      highlighted.set(matched.key);
      unhighlight = setTimeout(() => highlighted.set(null), 2000);
      // After the list has the pages just loaded.
      const mine = generation;
      scroll = setTimeout(() => {
        if (!active() || mine !== generation) return;
        const index = rows().findIndex((r) => rowContainsKey(r, key));
        if (index >= 0) list?.scrollToIndex({ index, animated: !reduceMotion(), viewPosition: 0.5 });
      }, 50);
    });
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
                finding.set({ query, at: 0 });
                const first = newestFirst(query)[0];
                if (first !== undefined) list?.scrollToIndex({ index: first, animated: false, viewPosition: 0.5 });
              }}
              onStep={go}
              onClose={() => finding.set(null)}
            />
          )}
        </If>
        <List
          ref={(node) => (list = node)}
          each={rows()}
          keyExtractor={(row) => row.key}
          estimatedItemSize={200}
          class="flex-1"
          contentClass="py-4"
          initialScrollAtEnd
          maintainVisibleContentPosition={{ autoscrollToBottomThreshold: FOLLOW_WITHIN }}
          onScroll={onScroll}
          onLoadMoreAtStart={() => {
            if (active()) void loadOlder(props.threadId);
          }}
          empty={
            <If when={orchestration().threads.get(props.threadId)?.origin === "side"}>
              <Hint text={t("messageList.sideEmptyHint")} class="px-6 py-8 text-center" />
            </If>
          }
          header={<OlderStatus threadId={props.threadId} />}
        >
          {(row) => (
            <Row
              threadId={props.threadId}
              row={row()}
              found={row().key === foundKey() || row().key === highlighted()}
            />
          )}
        </List>
        <BackToEnd shown={showBack()} fresh={fresh()} onPress={() => list?.scrollToEnd({ animated: false })} />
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
          <View class="min-w-0 flex-1 flex-row items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5">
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
    <View class="absolute right-6 top-2 z-10 flex-row items-center gap-1 rounded-lg border border-border bg-popover px-2 py-1 shadow-md">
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
        class={`h-7 w-56 rounded-md px-2 ${uiText("sm")} text-foreground`}
      />
      <Text
        class={`w-14 text-center ${uiText("xs")} ${props.older.state === "failed" ? "text-destructive" : "text-faint"}`}
        tooltip={
          props.older.state === "failed" ? (
            <Text class={`${uiFont()} ${uiText("xs")}`}>
              {t("messageList.olderLoadFailed", { error: props.older.error })}
            </Text>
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
      <If when={load()?.olderError !== null && load()?.olderError !== undefined}>
        <Text class={`${uiText("xs")} text-destructive`}>
          {t("messageList.olderLoadFailed", { error: describeFailure(load()?.olderError) })}
        </Text>
      </If>
    </View>
  );
}
