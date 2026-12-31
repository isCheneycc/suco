import { createHistoryDetails, HistoryDetails } from "./historyDetails.ts";
import { createHistoryPaging, HISTORY_SCROLL_INTERVAL } from "./historyPaging.ts";
import { HistoryScrollbar } from "./HistoryScrollbar.tsx";
import { createHistoryScroll } from "./historyScroll.ts";
import { watchOutputs } from "../resources/outputs.ts";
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
  type ViewRef,
} from "nsh";
import { Input } from "nsh/base";
import { Button, ErrorState, Hint, Icon, IconButton, isAppForeground, TooltipText } from "../../components/index.ts";
import { type ModelSelection, type Task, THREAD_SEARCH_QUERY_MAX } from "@suco/protocol/client";
import { connection, describeFailure } from "../../services/host.ts";
import {
  EPISODE_DELEGATION_PREVIEW_LIMIT,
  findEpisodeMatchKey,
  findRows,
  type FindVisibility,
  hasAssistantContent,
  highestOrdinal,
  type ConversationState,
  orderEpisodeDelegations,
  rowContainsKey,
} from "../../stores/conversation.ts";
import { createLiveEntranceTracker, isPostReplayLiveEvent } from "../../stores/liveEntrance.ts";
import {
  anchorOwnsScroll,
  anchorSuppressesAway,
  applyFooterGeometry,
  completeAnchorHandoff,
  completeAnchorPositioning,
  detectAnchorExternalScrollUp,
  INITIAL_TURN_ANCHOR_STATE,
  onAnchoredTurnCompleted,
  releaseAnchorOnUserScroll,
  resetTurnAnchor,
  resolveSendFollowRequest,
  startTurnAnchor,
  tryClearOrphanFooter,
  type TurnAnchorState,
} from "../../stores/turnAnchor.ts";
import { rowOrdinal } from "../../stores/rowSpecs.ts";
import { collectPrefetchMarkdown } from "../../stores/messagePrefetch.ts";
import {
  createMessageScrollTracker,
  END_SETTLE_CHECK_DELAY_MS,
  FOLLOW_WITHIN,
  type SettleDecision,
  STALE_GROWTH_DEFER_MS,
} from "../../stores/messageScroll.ts";
import {
  decideDeferredReadingRestore,
  FOLLOW_END_POSITION,
  type LocateEndReason,
  mainReadingPositions,
  type ReadingPosition,
  readingPositionFromSaved,
  resolveInitialListScroll,
  type ScrollAnchor,
  shouldReconcileAnchor,
  sideFollowEndTracker,
} from "../../stores/readingPosition.ts";
import {
  createMessageRowCache,
  EMPTY_ROW_SNAPSHOT,
  endMark,
  type MessageRowSnapshot,
  newMessageSince,
} from "../../stores/messageRows.ts";
import {
  captureRowAnchor,
  expandedBoundaryRecovery,
  findNearestOrdinalRowIndex,
  findRowAfterWindowChange,
  needsAnchorSeek,
  resolveAnchorRowIndex,
  resolveMissingAnchorFallback,
  rowEntryOrdinalRange,
  stateHasNewer,
} from "../../stores/historyAnchor.ts";
import { canNativeListPreserveRow, historyNeedsTrim, type HistoryDirection } from "../../stores/historyPaging.ts";
import { createHistoryReader } from "../../stores/historyReader.ts";
import { type ConversationLoad, conversations, onConversationInvalidated } from "../../stores/conversations.ts";
import {
  liveItemsOf,
  liveResetVersion,
  onOrchestrationEvent,
  orchestration,
  orchestrationSync,
  watchLive,
} from "../../stores/host.ts";
import { getMemoryPressureLevel, registerManagedCache } from "../../stores/memoryGovernor.ts";
import {
  activeFindIndex,
  beginRemoteFind,
  completeRemoteFind,
  createFindNavState,
  EMPTY_REMOTE_FIND_STATE,
  failRemoteFind,
  type FindNavState,
  invalidateRemoteFind,
  isRemoteQueryTooLong,
  type LocalFindMatch,
  type MergedThreadFindResult,
  mergeThreadFindMatches,
  needsRemoteFindRefresh,
  needsRemoteTopRefresh,
  nextRemotePageParams,
  reconcileFindAfterRemoteLoad,
  type RemoteFindState,
  resetRemoteFind,
  resumePendingFindStep,
  shouldQueryRemoteHistory,
  stepThreadFind,
  THREAD_FIND_DEBOUNCE_MS,
  THREAD_FIND_REMOTE_LIMIT,
  type ThreadFindStepAction,
} from "../../stores/threadFind.ts";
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
import type { EpisodeRevealTarget } from "./EpisodeRow.tsx";
import {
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
import {
  bindFocusedFindKeys,
  cancelPaneSendIntent,
  markPaneSendEvent,
  type Pane,
  registerPaneList,
  type ScrollToEndOptions,
} from "./panes.ts";
import { ConversationRowHost, type LivePresentationHooks } from "./rowRegistry.tsx";
import { activeLocale, t } from "../../platform/i18n.ts";

const EPISODE_LABEL_OPTIONS = {
  modelName: (selection: Pick<ModelSelection, "provider" | "model">) => untracked(() => modelDisplayName(selection)),
};

const EMPTY_KEY_SET: ReadonlySet<string> = new Set();
const EMPTY_MERGED_FIND: MergedThreadFindResult = {
  entries: [],
  localCount: 0,
  remoteCount: 0,
  hasMoreMatches: false,
  canFetchNextRemotePage: false,
  queryTooLong: false,
  remoteStatus: "idle",
  remoteError: null,
  unqueriedRanges: [],
};

interface PendingRemoteJump {
  readonly threadId: string;
  readonly itemId: string;
  readonly ordinal: number;
  readonly direction: HistoryDirection;
  readonly query: string;
  readonly seq: number;
  readonly error: unknown | null;
}

const rowCache = createMessageRowCache();
registerManagedCache({
  name: "session.messageRows",
  estimatedBytes: () => rowCache.size() * 64 * 1024,
  onThreadDeleted: (threadId) => {
    rowCache.forget(threadId);
    mainReadingPositions.delete(threadId);
    sideFollowEndTracker.delete(threadId);
  },
  onReset: (liveThreadIds) => {
    rowCache.clear();
    mainReadingPositions.reset(liveThreadIds);
    sideFollowEndTracker.reset(liveThreadIds);
  },
  onClear: () => {
    rowCache.clear();
    mainReadingPositions.clear();
    sideFollowEndTracker.clear();
  },
  trim(level) {
    if (level === "critical") rowCache.trim(1);
    else if (level === "high") rowCache.trim(2);
  },
});
onConversationInvalidated(({ evicted, trimmed }) => {
  for (const id of evicted) rowCache.forget(id);
  for (const id of trimmed) rowCache.forget(id);
  if (evicted.length > 0 || trimmed.length > 0) {
    mainReadingPositions.invalidateOffsets([...evicted, ...trimmed]);
  }
});

function loadWithBounds(current: ConversationLoad | undefined) {
  return current?.status === "ready"
    ? { ...current, state: { ...current.state, newestOrdinal: highestOrdinal(current.state) } }
    : current;
}

function boundsKeyOf(current: ConversationLoad | undefined): string {
  if (current?.status !== "ready") return current?.status ?? "none";
  return `${current.state.hasMore}:${current.state.oldestOrdinal}:${stateHasNewer(current.state)}:${highestOrdinal(current.state)}`;
}

function sameLocateRequest(a: ReturnType<typeof locating>, b: ReturnType<typeof locating>): boolean {
  if (!a || !b) return false;
  return a.threadId === b.threadId && a.ordinal === b.ordinal && rowKeyOf(a.target) === rowKeyOf(b.target);
}

/** `pane`: where it shows (the main view, or the side panel); its find bar and keys are its own. */
export function MessageList(props: { threadId: string; pane: Pane }) {
  const active = contentVisible();
  watchOutputs(() => props.threadId);
  if (props.pane === "main") registerMainList(props.threadId);
  const liveVersion = signal(0);
  effect(() => {
    if (active()) cleanup(watchLive(props.threadId, liveVersion));
  });

  // Unified lightweight reading position shared across main and side/child message lists.
  // For side panels, owner and tab id are captured before teardown so a late unmount cannot write into another stack.
  const stack = props.pane === "side" ? untracked(workbench) : null;
  const tabId = stack?.activeTabId;
  const readingThread = props.threadId;
  const followEndStore = props.pane === "main" ? mainReadingPositions : sideFollowEndTracker;
  let seenFollowEndSeq = followEndStore.followEndSeq(readingThread);
  const initialPosition: ReadingPosition =
    props.pane === "main"
      ? mainReadingPositions.get(readingThread)
      : readingPositionFromSaved(tabId != null ? stack?.positions.get(tabId) : undefined, readingThread);
  let readingOffsetY: number | null = initialPosition.mode === "reading" ? initialPosition.offsetY : null;
  let readingAnchor: ScrollAnchor | null = initialPosition.mode === "reading" ? initialPosition.anchor : null;

  const initialLocate = props.pane === "main" ? untracked(locating) : null;
  const initialLocateActive = Boolean(initialLocate?.threadId === readingThread && initialLocate.phase === "loading");
  // When cold-mounting for an explicit locate, let the locate effect drive `reader.seek(ordinal)` (tagged `"explicit"`)
  // instead of a `"restore"` seek so dismissing locate can cancel it cleanly via `reader.cancelSeek()`.
  const initialReaderOrdinal = initialLocateActive
    ? null
    : initialPosition.mode === "reading"
      ? (initialPosition.anchor?.ordinal ?? null)
      : null;

  const reader = createHistoryReader(readingThread, active, initialReaderOrdinal, props.pane);
  const cancelReaderSeek = () => reader.cancelSeek();
  // A warm slot can retain the previous native list, but never a deep scan
  // that switched away before the idle trim. Save its anchor before release.
  const hiddenRowsReleased = signal(false);
  const load = computed<ConversationLoad | undefined>((previous) => {
    if (active()) return reader.load();
    return hiddenRowsReleased() ? undefined : previous;
  });
  const details = createHistoryDetails(readingThread, active, load);
  const failure = () => {
    const current = load();
    return current?.status === "failed" ? current : null;
  };
  const state = computed<ConversationState | null>(() => {
    const current = load();
    return current?.status === "ready" ? current.state : null;
  });
  const detached = computed(() => stateHasNewer(state()));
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
  const rowCacheKey = `${props.pane}:${readingThread}`;
  // An unmounted list must not keep an entire browsing window alive alongside
  // the small return slice stored by the reader.
  cleanup(() => rowCache.releasePane(rowCacheKey));
  const rowSource = computed<MessageRowSnapshot>((previous) => {
    if (!active()) return hiddenRowsReleased() ? EMPTY_ROW_SNAPSHOT : (previous ?? EMPTY_ROW_SNAPSHOT);
    const current = state();
    if (!current) return EMPTY_ROW_SNAPSHOT;
    const isDetached = stateHasNewer(current);
    if (!isDetached) liveVersion();
    const o = orchestration();
    const { entries, source } = rowCache.get(current, rowCacheKey);
    const tasks = threadTasks();
    const pending = isDetached ? undefined : o.pendingRequests.get(props.threadId);
    const queue = isDetached ? undefined : o.queues.get(props.threadId);
    const clearPending = !isDetached && o.threads.get(props.threadId)?.contextClearPending === true;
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
      isDetached ? [] : liveItemsOf(props.threadId),
    );
  });
  const rows = () => rowSource().rows;

  // ⌘F: searches loaded visible rows synchronously (0 ms, preserving collapsed/expanded visibility semantics)
  // and queries Host `thread.search` (debounced + paginated) for unloaded older history instead of eagerly loading
  // all pages. Older history pages are fetched on demand ONLY when the user explicitly steps to an unloaded remote hit.
  let list: ListRef | undefined;
  const listReady = signal(false);
  let revealSeq = 0;
  const nextRevealSeq = () => ++revealSeq;
  const finding = signal<{ query: string; seq: number } | null>(null);
  const findNav = signal<FindNavState>(createFindNavState());
  const remoteFind = signal<RemoteFindState>(EMPTY_REMOTE_FIND_STATE);
  const pendingRemoteJump = signal<PendingRemoteJump | null>(null);
  let remoteJumpScrollTimer: ReturnType<typeof setTimeout> | undefined;
  const clearRemoteJumpScroll = () => {
    if (remoteJumpScrollTimer !== undefined) {
      clearTimeout(remoteJumpScrollTimer);
      remoteJumpScrollTimer = undefined;
    }
  };
  cleanup(clearRemoteJumpScroll);

  const findVisibility: FindVisibility = {
    getWorkChunkItems: details.getWorkChunkItems,
    getToolOutput: details.getToolOutput,
    isEpisodeOpen: isEpisodeExpanded,
    isEpisodeDelegationsOpen: isEpisodeDelegationsExpanded,
    isToolsOpen: isToolsExpanded,
    isToolOpen: (id) => isToggled(`tool:${id}`),
    isCommandGroupOpen: (groupKey) => isToggled(groupKey),
    isReasoningOpen: (id) => isToggled(`reasoning:${id}`),
    isCodeBlockOpen: (key) => isToggled(key),
    isChecklistSnapshotOpen: (turnId) => isToggled(`checklist:${turnId}`),
  };
  const computeLocalMatches = (query: string): LocalFindMatch[] => {
    const all = rows();
    const turns = state()?.turns;
    return findRows(all, query, findVisibility)
      .toReversed()
      .map((rowIndex) => {
        const row = all[rowIndex]!;
        const ordinal = rowOrdinal(row, turns) ?? rowEntryOrdinalRange(row)?.max;
        return {
          kind: "local",
          rowIndex,
          rowKey: row.key,
          ...(ordinal !== undefined ? { ordinal } : {}),
        };
      });
  };
  const localMatches = computed<readonly LocalFindMatch[]>(() => {
    const f = finding();
    if (!f || f.query.trim() === "") return [];
    return computeLocalMatches(f.query);
  });
  const matchedLocalKeys = computed<ReadonlySet<string>>(() => {
    const matches = localMatches();
    if (matches.length === 0) return EMPTY_KEY_SET;
    return new Set(matches.map((entry) => entry.rowKey));
  });
  const activeFindQuery = computed<string | null>(() => {
    const f = finding();
    const q = f?.query.trim() ?? "";
    return q === "" ? null : q;
  });
  const mergedFind = computed<MergedThreadFindResult>(() => {
    const f = finding();
    const current = state();
    if (!f || !current || f.query.trim() === "") return EMPTY_MERGED_FIND;
    return mergeThreadFindMatches({
      query: f.query,
      localMatches: localMatches(),
      remote: remoteFind(),
      hasMoreHistory: current.hasMore,
      oldestLoadedOrdinal: current.oldestOrdinal,
      hasNewerHistory: stateHasNewer(current),
      newestLoadedOrdinal: highestOrdinal(current),
      loadedItemIds: current.items,
      dismissedRemoteIds: findNav().dismissedRemoteIds,
    });
  });
  const activeAt = () => {
    const f = finding();
    if (!f) return null;
    return activeFindIndex(findNav(), mergedFind().entries);
  };
  const activeEntry = () => {
    const at = activeAt();
    return at === null ? null : (mergedFind().entries[at] ?? null);
  };
  const foundKey = () => {
    const entry = activeEntry();
    return entry?.kind === "local" ? entry.rowKey : null;
  };
  const foundFoldTarget = computed<{ rowKey: string; target: EpisodeRevealTarget } | null>(() => {
    const f = finding();
    const entry = activeEntry();
    if (!f || !entry || entry.kind !== "local") return null;
    const row = rows()[entry.rowIndex];
    if (!row || (row.kind !== "episode" && row.kind !== "tools")) return null;
    const key = findEpisodeMatchKey(row, f.query, findVisibility);
    return key === null ? null : { rowKey: row.key, target: { key, seq: f.seq } };
  });

  const dispatchRemoteSearch = (params: { query: string; beforeOrdinal: number | undefined }) => {
    const targetThreadId = untracked(() => props.threadId);
    const started = beginRemoteFind(untracked(remoteFind), params.query, params.beforeOrdinal);
    remoteFind.set(started);
    void connection
      .request("thread.search", {
        threadId: targetThreadId,
        query: params.query,
        ...(params.beforeOrdinal !== undefined ? { beforeOrdinal: params.beforeOrdinal } : {}),
        limit: THREAD_FIND_REMOTE_LIMIT,
      })
      .then(
        (result) => {
          if (untracked(() => props.threadId) !== targetThreadId) return;
          remoteFind.set(completeRemoteFind(untracked(remoteFind), started.seq, params.query, result));
        },
        (error: unknown) => {
          if (untracked(() => props.threadId) !== targetThreadId) return;
          remoteFind.set(failRemoteFind(untracked(remoteFind), started.seq, params.query, error));
        },
      );
  };

  const executeFindAction = (
    f: { query: string; seq: number },
    nextNav: FindNavState,
    action: ThreadFindStepAction,
  ) => {
    // M9: every navigation immediately cancels any pending async landing timer before updating state.
    clearRemoteJumpScroll();
    if (action.kind !== "none") {
      takeViewport("find");
      cancelAutoScroll({ releaseTracker: true });
    }
    const seq = nextRevealSeq();
    findNav.set(nextNav);
    finding.set({ query: f.query, seq });
    if (action.kind === "none") {
      cancelFindSeek();
      pendingRemoteJump.set(null);
      return;
    }
    if (action.kind === "focus_local") {
      cancelFindSeek();
      pendingRemoteJump.set(null);
      list?.scrollToIndex({ index: action.entry.rowIndex, animated: false, viewPosition: 0.5 });
      return;
    }
    if (action.kind === "jump_remote") {
      cancelFindSeek();
      const current = untracked(state);
      const newest = current && highestOrdinal(current);
      const direction: HistoryDirection =
        current && stateHasNewer(current) && (newest === null || action.entry.ordinal > newest) ? "newer" : "older";
      pendingRemoteJump.set({
        threadId: props.threadId,
        itemId: action.entry.itemId,
        ordinal: action.entry.ordinal,
        direction,
        query: f.query,
        seq,
        error: null,
      });
      return;
    }
    // M9 / M4: fetch the next remote page or crossed unqueried gap without wrapping modulo.
    cancelFindSeek();
    pendingRemoteJump.set(null);
    const current = untracked(state);
    if (!current) {
      findNav.set({ ...nextNav, pendingStep: null });
      return;
    }
    if ("beforeOrdinal" in action) {
      dispatchRemoteSearch({ query: f.query.trim(), beforeOrdinal: action.beforeOrdinal });
      return;
    }
    const nextParams = nextRemotePageParams({
      remote: untracked(remoteFind),
      query: f.query,
      hasMoreHistory: current.hasMore,
      oldestLoadedOrdinal: current.oldestOrdinal,
      hasNewerHistory: stateHasNewer(current),
      newestLoadedOrdinal: highestOrdinal(current),
    });
    if (nextParams) {
      dispatchRemoteSearch(nextParams);
    } else {
      findNav.set({ ...nextNav, pendingStep: null });
    }
  };

  const go = (step: 1 | -1) => {
    const f = untracked(finding);
    if (!f || f.query.trim() === "") return;
    const outcome = stepThreadFind(untracked(findNav), untracked(mergedFind), step);
    executeFindAction(f, outcome.nav, outcome.action);
  };

  // Debounced Host `thread.search` for unloaded history (older and/or newer): runs once per query when
  // unloaded history exists and `query.length <= THREAD_SEARCH_QUERY_MAX` (S3), and refreshes top-down if a
  // previously attached search later detaches from the live tail (e.g. after `reader.seek`).
  const hasUnloadedHistory = computed(() => {
    const current = state();
    return current !== null && (current.hasMore || stateHasNewer(current));
  });
  const remoteRefreshNeeded = computed(() => {
    const query = activeFindQuery();
    const current = state();
    if (!query || !current) return false;
    return needsRemoteFindRefresh({
      remote: remoteFind(),
      query,
      hasMoreHistory: current.hasMore,
      hasNewerHistory: stateHasNewer(current),
    });
  });
  effect(() => {
    if (!active()) return;
    const query = activeFindQuery();
    const hasUnloaded = hasUnloadedHistory();
    const refreshNeeded = remoteRefreshNeeded();
    if (!query || !hasUnloaded || isRemoteQueryTooLong(query)) {
      untracked(() => {
        if (remoteFind().status !== "idle" || remoteFind().query !== "") {
          remoteFind.set(resetRemoteFind(remoteFind()));
        }
      });
      return;
    }
    if (!refreshNeeded && untracked(() => remoteFind().query === query && remoteFind().hasRequested)) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled || !untracked(active)) return;
      const current = untracked(state);
      const currentFinding = untracked(finding);
      if (!current || !currentFinding) return;
      const hasNewer = stateHasNewer(current);
      const curRemote = untracked(remoteFind);
      if (needsRemoteTopRefresh({ remote: curRemote, query: currentFinding.query, hasNewerHistory: hasNewer })) {
        dispatchRemoteSearch({ query: currentFinding.query.trim(), beforeOrdinal: undefined });
        return;
      }
      const requestParams =
        curRemote.query === currentFinding.query.trim() && curRemote.status === "idle" && curRemote.hasRequested
          ? nextRemotePageParams({
              remote: curRemote,
              query: currentFinding.query,
              hasMoreHistory: current.hasMore,
              oldestLoadedOrdinal: current.oldestOrdinal,
              hasNewerHistory: hasNewer,
              newestLoadedOrdinal: highestOrdinal(current),
            })
          : shouldQueryRemoteHistory({
              query: currentFinding.query,
              hasMore: current.hasMore,
              hasNewer,
              oldestLoadedOrdinal: current.oldestOrdinal,
            });
      if (!requestParams) {
        if (!curRemote.hasRequested) remoteFind.set(resetRemoteFind(curRemote));
        return;
      }
      // Avoid duplicating an initial request already dispatched immediately by a user `go()` step.
      if (curRemote.query === requestParams.query && curRemote.hasRequested && curRemote.status !== "idle") return;
      dispatchRemoteSearch(requestParams);
    }, THREAD_FIND_DEBOUNCE_MS);
    cleanup(() => {
      cancelled = true;
      clearTimeout(timer);
    });
  });

  // M9 / M8 Scenario 3 & 5: resume a saved navigation step as soon as an in-flight remote page settles
  // (advances into newly fetched hits, wraps only when confirmed exhausted, or clears intent on error without looping).
  effect(() => {
    if (!active()) return;
    const f = finding();
    if (!f) return;
    const nav = findNav();
    if (nav.pendingStep === null) return;
    const merged = mergedFind();
    if (merged.remoteStatus === "loading") return;
    untracked(() => {
      const outcome = resumePendingFindStep(untracked(findNav), merged);
      if (!outcome) return;
      executeFindAction(f, outcome.nav, outcome.action);
    });
  });

  // On-demand loader for an explicitly chosen remote `⌘F` match: jumps directly via `reader.seek(ordinal)`,
  // expands its enclosing fold if needed, validates `threadId + query + seq` on async landing, and reconciles
  // the stable key/ordinal cursor (M8 #1/#2 + M9 + S1).
  let findSeekTarget: PendingRemoteJump | null = null;
  let findSeekInFlight = false;
  let findSeekOwnsFailure = false;
  let findSeekToken = 0;
  let findSeekBoundsBefore: string | null = null;
  const findSeekSettled = signal(0);
  const cancelFindSeek = () => {
    if (!findSeekInFlight && !findSeekOwnsFailure) return;
    findSeekToken++;
    findSeekInFlight = false;
    findSeekOwnsFailure = false;
    findSeekTarget = null;
    findSeekBoundsBefore = null;
    cancelReaderSeek();
  };
  let locateSeekTarget: ReturnType<typeof locating> = null;
  let locateSeekInFlight = false;
  let locateSeekOwnsFailure = false;
  let locateSeekToken = 0;
  let locateSeekBoundsBefore: string | null = null;
  const locateSeekSettled = signal(0);
  let deferredRestorePosition: ReadingPosition | null = null;
  let deferredLocateOwner: ReturnType<typeof locating> = null;
  let observedRollbackFromOrdinal: number | null = null;
  let resumeDeferredReadingRestore: ((position: Extract<ReadingPosition, { mode: "reading" }>) => void) | null = null;
  const clearDeferredRestore = () => {
    deferredRestorePosition = null;
    deferredLocateOwner = null;
  };
  const cancelLocateSeek = (reason: LocateEndReason = "dismiss") => {
    const cancelledExplicitSeek = locateSeekInFlight || locateSeekOwnsFailure;
    if (cancelledExplicitSeek) {
      locateSeekToken++;
      locateSeekInFlight = false;
      locateSeekOwnsFailure = false;
      locateSeekTarget = null;
      locateSeekBoundsBefore = null;
      cancelReaderSeek();
    }
    if (deferredRestorePosition === null) return;
    const curLoad = untracked(load);
    const decision = decideDeferredReadingRestore({
      deferredPosition: deferredRestorePosition,
      reason,
      cancelledExplicitSeek,
      active: untracked(active),
      followEndRequested: followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq,
      forbidden: curLoad?.status === "failed" && curLoad.forbidden === true,
      rolledBackFromOrdinal: observedRollbackFromOrdinal,
    });
    if (decision.kind === "keep") return;
    clearDeferredRestore();
    if (decision.kind === "resume") {
      resumeDeferredReadingRestore?.(decision.position);
    }
  };
  effect(() => {
    if (!active()) return;
    findSeekSettled();
    const pending = pendingRemoteJump();
    if (!pending || pending.error !== null) {
      if (!pending) cancelFindSeek();
      findSeekTarget = null;
      findSeekBoundsBefore = null;
      return;
    }
    const currentFinding = finding();
    if (
      !currentFinding ||
      currentFinding.query !== pending.query ||
      currentFinding.seq !== pending.seq ||
      props.threadId !== pending.threadId
    ) {
      untracked(() => {
        cancelFindSeek();
        pendingRemoteJump.set(null);
      });
      return;
    }
    const isFresh = findSeekTarget !== pending;
    if (isFresh && (findSeekInFlight || findSeekOwnsFailure)) {
      untracked(cancelFindSeek);
    }
    if (findSeekInFlight) return;
    const currentLoad = load();
    const step = locateStep(loadWithBounds(currentLoad), pending.ordinal);
    if (step.kind === "wait") return;
    untracked(() => {
      const shouldSeek =
        step.kind === "seek" ||
        step.kind === "loadOlder" ||
        step.kind === "loadNewer" ||
        (isFresh && step.kind === "failed" && step.retry !== null);
      if (shouldSeek) {
        const curBounds = boundsKeyOf(currentLoad);
        if (isFresh || curBounds !== findSeekBoundsBefore) {
          findSeekTarget = pending;
          findSeekBoundsBefore = curBounds;
          findSeekInFlight = true;
          findSeekOwnsFailure = false;
          const token = ++findSeekToken;
          void reader.seek(pending.ordinal).then(() => {
            if (token !== findSeekToken) return;
            findSeekInFlight = false;
            findSeekOwnsFailure = untracked(load)?.status === "failed";
            findSeekSettled.set(untracked(findSeekSettled) + 1);
          });
          return;
        }
      }
      if (step.kind === "failed") {
        pendingRemoteJump.set({ ...pending, error: step.error });
        return;
      }
      findSeekOwnsFailure = false;
      const all = rows();
      const matched = all.find((r) => rowContainsKey(r, pending.itemId));
      pendingRemoteJump.set(null);
      if (matched) {
        if (matched.kind === "episode" && matched.key !== pending.itemId) {
          setEpisodeOpen(matched.episodeId, true, props.threadId);
        } else if (matched.kind === "tools" && matched.key !== pending.itemId) {
          setToolsExpanded(
            matched.rows.map((r) => r.key),
            true,
            props.threadId,
          );
        }
      }
      const targetRowKey = matched?.key ?? null;
      clearRemoteJumpScroll();
      remoteJumpScrollTimer = setTimeout(() => {
        remoteJumpScrollTimer = undefined;
        if (!untracked(active)) return;
        if (untracked(() => props.threadId) !== pending.threadId) return;
        const latestFinding = untracked(finding);
        if (!latestFinding || latestFinding.query !== pending.query || latestFinding.seq !== pending.seq) return;
        const reconciled = reconcileFindAfterRemoteLoad(untracked(findNav), untracked(mergedFind), {
          targetItemId: pending.itemId,
          targetOrdinal: pending.ordinal,
          resolvedRowKey: targetRowKey,
        });
        findNav.set(reconciled.nav);
        if (targetRowKey !== null) {
          if (reconciled.landedIndex < 0) {
            // Target row holds its match inside a collapsed/folded region; briefly highlight it after jumping.
            highlighted.set(targetRowKey);
            if (unhighlight) clearTimeout(unhighlight);
            unhighlight = setTimeout(() => highlighted.set(null), 2000);
          }
          const latestRows = untracked(rows);
          const rowIndex = latestRows.findIndex((r) => r.key === targetRowKey);
          if (rowIndex >= 0) {
            cancelAutoScroll({ releaseTracker: true });
            list?.scrollToIndex({ index: rowIndex, animated: false, viewPosition: 0.5 });
            readingAnchor = captureRowAnchor(latestRows, rowIndex, 0);
            reader.remember(readingAnchor?.ordinal ?? pending.ordinal);
          }
        }
      }, 0);
    });
  });

  const initState = untracked(state);
  const initRows = untracked(() => (initState !== null ? rows() : []));
  const initialPlan = resolveInitialListScroll(initialPosition, initRows, initRows.length > 0, {
    findIndex: (anchor) => resolveAnchorRowIndex(initRows, anchor),
    needsSeek: (anchor) => needsAnchorSeek(anchor, initState),
  });
  let restored = !initialPlan.needsRestore;
  if (initialLocateActive && initialPlan.needsRestore && initialPosition.mode === "reading") {
    deferredRestorePosition = initialPosition;
    deferredLocateOwner = initialLocate;
  }

  // Start `away` as `true` when restoring a saved scrolled-up reading position so the initial
  // baseline effect never trims the anchor away before `scrollToIndex` runs (R3-S1).
  const away = signal(initialPlan.initialAway);
  const far = signal(initialPlan.initialFar);
  const endFailed = signal(false);
  const fresh = signal(
    initialPlan.initialAway && initialPosition.mode === "reading" ? Boolean(initialPosition.fresh) : false,
  );
  let end: ReturnType<typeof endMark> | null =
    initialPlan.initialAway && initialPosition.mode === "reading" ? (initialPosition.endMark ?? null) : null;

  cleanup(
    onConversationInvalidated(({ evicted, trimmed }) => {
      if (evicted.includes(readingThread) || trimmed.includes(readingThread)) {
        readingOffsetY = null;
      }
    }),
  );

  let getFirstVisible: (() => { key: string; index: number } | undefined) | undefined;
  const effectiveAnchorForPersist = (): ScrollAnchor | null => {
    if (readingAnchor !== null) return readingAnchor;
    const visible = getFirstVisible ? untracked(getFirstVisible) : undefined;
    if (!visible) return null;
    const currentRows = untracked(rows);
    const idx =
      currentRows[visible.index]?.key === visible.key
        ? visible.index
        : currentRows.findIndex((r) => r.key === visible.key);
    return idx >= 0 ? captureRowAnchor(currentRows, idx, 0) : null;
  };
  const currentReadingPosition = (): ReadingPosition => {
    const isReading = untracked(away) || untracked(detached);
    if (!isReading) return FOLLOW_END_POSITION;
    const anchor = effectiveAnchorForPersist();
    if (anchor === null && readingOffsetY === null) return FOLLOW_END_POSITION;
    return {
      mode: "reading",
      anchor,
      offsetY: readingOffsetY,
      far: untracked(far) || untracked(detached),
      fresh: untracked(fresh),
      endMark: end,
    };
  };
  const syncReaderMemory = () => {
    if (!restored) return;
    if (followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq) return;
    if (!untracked(away) && !untracked(detached)) {
      reader.remember(null);
      return;
    }
    const anchor = effectiveAnchorForPersist();
    reader.remember(anchor?.ordinal ?? null);
  };
  const persistReadingPosition = () => {
    if (!restored || deferredRestorePosition !== null) return;
    if (followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq) return;
    syncReaderMemory();
    if (props.pane === "main") {
      mainReadingPositions.set(readingThread, currentReadingPosition());
    }
  };
  const resolveListMountPlan = () =>
    untracked(() => {
      const position: ReadingPosition = restored ? currentReadingPosition() : initialPosition;
      const currentState = state();
      const currentRows = rows();
      return resolveInitialListScroll(position, currentRows, currentState !== null && currentRows.length > 0, {
        findIndex: (anchor) => resolveAnchorRowIndex(currentRows, anchor),
        needsSeek: (anchor) => needsAnchorSeek(anchor, currentState),
      });
    });

  const closeFind = () => {
    const hadFind = untracked(finding) !== null;
    if (!hadFind) return false;
    clearRemoteJumpScroll();
    cancelFindSeek();
    pendingRemoteJump.set(null);
    findNav.set(createFindNavState());
    remoteFind.set(resetRemoteFind(untracked(remoteFind)));
    finding.set(null);
    return true;
  };
  // ⌘F and Esc reach the find bar through the pane router (`panes.ts`): the side panel's bar is not the main one's.
  let findField: InputRef | undefined;
  effect(() => {
    if (!active()) {
      closeFind();
      if (untracked(locating)?.threadId === props.threadId) {
        cancelLocateSeek("hidden");
        locating.set(null);
      } else {
        clearDeferredRestore();
      }
      list?.clearSelection();
      return;
    }
    registerPaneList(
      untracked(() => props.pane),
      {
        find: () => {
          takeViewport("find");
          cancelPendingSendIntent();
          cancelAutoScroll({ releaseTracker: true });
          if (untracked(finding) === null) {
            remoteFind.set(resetRemoteFind(untracked(remoteFind)));
            pendingRemoteJump.set(null);
            findNav.set(createFindNavState());
            finding.set({ query: "", seq: nextRevealSeq() });
          } else findField?.focus();
        },
        findOpen: () => finding() !== null,
        dismissFind: () => closeFind(),
        shouldFollowSend: (threadId, options) => {
          if (threadId !== props.threadId) return true;
          const decision = resolveSendFollowRequest(untracked(turnAnchor), {
            messageId: options.messageId,
            steer: options.steer,
          });
          return decision !== "ignore_stale_send";
        },
        toEnd: (threadId, options?: ScrollToEndOptions) => {
          if (threadId !== props.threadId) return;
          if (options?.reason === "send") {
            const decision = resolveSendFollowRequest(untracked(turnAnchor), {
              messageId: options.messageId,
              steer: options.steer,
            });
            if (decision === "ignore_stale_send") return;
            if (decision === "absorb_by_anchor") {
              clearDeferredRestore();
              if (untracked(detached)) reader.latest();
              reader.remember(null);
              // Consume follow-end sequence & persist state without clobbering the active turn anchor animation.
              seenFollowEndSeq = followEndStore.followEndSeq(readingThread);
              away.set(false);
              far.set(false);
              endFailed.set(false);
              persistReadingPosition();
              return;
            }
          }
          jumpToEnd();
        },
      },
    );
  });

  // Away from the end: past `FOLLOW_WITHIN` the list keeps what the user reads where it is instead of following (its
  // `maintainVisibleContentPosition`), and the way back shows; `far` is past `FAR` (where it shows with nothing at work).
  const ANCHOR_MEASURE_THROTTLE_MS = 200;
  const LIST_BOTTOM_PADDING_PT = 16;
  const ANCHOR_POSITION_SETTLE_MS = 340;
  const scrollTracker = createMessageScrollTracker();
  const turnAnchor = signal<TurnAnchorState>(INITIAL_TURN_ANCHOR_STATE);
  const entranceTracker = createLiveEntranceTracker();
  const baselineVersion = signal(0);
  let anchorFooterRef: ViewRef | undefined;
  let lastViewportHeight = 0;
  let lastContentHeight = 0;
  let lastScrollY = 0;
  let pendingFooterDelta = 0;
  let anchorPosRaf: number | null = null;
  let anchorPosSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let anchorGeoRaf: number | null = null;
  let anchorGeoSeq = 0;
  let anchorGeoInFlight = false;
  let anchorGeoQueued = false;
  let anchorHandoffRaf: number | null = null;
  let deferredScroll: ReturnType<typeof setTimeout> | null = null;
  const settleTimer = signal<ReturnType<typeof setTimeout> | null>(null);
  let restoreTimer: ReturnType<typeof setTimeout> | null = null;
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  let anchorMeasureTimer: ReturnType<typeof setTimeout> | null = null;
  let reconcileSeq = 0;
  let reconcileTarget: ScrollAnchor | null = null;
  let measureSeq = 0;
  let measureInFlight = false;
  let lastAnchorMeasureAt = 0;
  let disposed = false;

  const cancelPendingSendIntent = () => {
    cancelPaneSendIntent(props.pane, props.threadId);
  };

  const clearTurnAnchorTimers = () => {
    if (anchorPosRaf !== null) {
      cancelAnimationFrame(anchorPosRaf);
      anchorPosRaf = null;
    }
    if (anchorPosSettleTimer !== null) {
      clearTimeout(anchorPosSettleTimer);
      anchorPosSettleTimer = null;
    }
    if (anchorGeoRaf !== null) {
      cancelAnimationFrame(anchorGeoRaf);
      anchorGeoRaf = null;
    }
    if (anchorHandoffRaf !== null) {
      cancelAnimationFrame(anchorHandoffRaf);
      anchorHandoffRaf = null;
    }
    anchorGeoSeq++;
    anchorGeoInFlight = false;
    anchorGeoQueued = false;
  };

  const setTurnAnchorState = (next: TurnAnchorState) => {
    const prev = untracked(turnAnchor);
    pendingFooterDelta += next.footerHeight - prev.footerHeight;
    turnAnchor.set(next);
  };

  const resetAnchorState = (nextPhase: "following" | "reading" = "following") => {
    clearTurnAnchorTimers();
    const cur = untracked(turnAnchor);
    if (cur.phase === nextPhase && cur.footerHeight === 0 && !cur.orphanFooterPendingClear && cur.turnId === null) {
      pendingFooterDelta = 0;
      return;
    }
    setTurnAnchorState(resetTurnAnchor(cur, nextPhase));
  };

  const currentScrollGeometry = () =>
    lastViewportHeight > 0
      ? { scrollTop: lastScrollY, viewportHeight: lastViewportHeight, contentHeight: lastContentHeight }
      : null;

  const scheduleAnchorPositioning = (gen: number, messageId: string, topOffset: number, attempt = 0) => {
    if (anchorPosRaf !== null) cancelAnimationFrame(anchorPosRaf);
    anchorPosRaf = requestAnimationFrame(() => {
      anchorPosRaf = null;
      if (disposed || !untracked(active)) return;
      const cur = untracked(turnAnchor);
      if (cur.generation !== gen || cur.phase !== "positioning") return;
      const idx = untracked(rows).findIndex((r) => r.key === messageId);
      if (!list || idx < 0) {
        if (attempt < 3) {
          scheduleAnchorPositioning(gen, messageId, topOffset, attempt + 1);
        } else {
          resetAnchorState("following");
        }
        return;
      }
      list.scrollToIndex({
        index: idx,
        viewPosition: 0,
        viewOffset: topOffset,
        animated: !untracked(reduceMotion),
      });
      if (anchorPosSettleTimer !== null) clearTimeout(anchorPosSettleTimer);
      anchorPosSettleTimer = setTimeout(() => {
        anchorPosSettleTimer = null;
        if (disposed || !untracked(active)) return;
        const latest = untracked(turnAnchor);
        if (latest.generation !== gen || latest.phase !== "positioning") return;
        setTurnAnchorState(completeAnchorPositioning(latest, gen));
        requestAnchorGeometry();
      }, ANCHOR_POSITION_SETTLE_MS);
    });
  };

  const runAnchorGeometryMeasure = () => {
    if (disposed || !untracked(active) || !list || !anchorFooterRef) return;
    const snap = untracked(turnAnchor);
    if (snap.phase !== "anchored" && snap.phase !== "holding") return;
    if (anchorGeoInFlight) {
      anchorGeoQueued = true;
      return;
    }
    const seq = ++anchorGeoSeq;
    anchorGeoInFlight = true;
    const gen = snap.generation;
    const turnId = snap.turnId;
    void Promise.all([list.measure(), anchorFooterRef.measure()]).then(
      ([vp, ft]) => {
        if (seq !== anchorGeoSeq) return;
        anchorGeoInFlight = false;
        const shouldReRun = anchorGeoQueued;
        anchorGeoQueued = false;
        if (disposed || !untracked(active) || !vp || !ft) return;
        const current = untracked(turnAnchor);
        if (current.generation !== gen || (current.phase !== "anchored" && current.phase !== "holding")) return;
        const turn = turnId ? untracked(state)?.turns.get(turnId) : undefined;
        const turnActive = turn?.status === "pending" || turn?.status === "running";
        const decision = applyFooterGeometry(current, {
          generation: gen,
          viewportBottom: vp.pagePosition.y + vp.bounds.size.height,
          footerTop: ft.pagePosition.y,
          bottomPadding: LIST_BOTTOM_PADDING_PT,
          turnActive,
        });
        if (decision.kind === "noop") {
          if (decision.state !== current) setTurnAnchorState(decision.state);
        } else if (decision.kind === "update_footer") {
          setTurnAnchorState(decision.state);
        } else if (decision.kind === "handoff") {
          setTurnAnchorState(decision.state);
          if (anchorHandoffRaf !== null) cancelAnimationFrame(anchorHandoffRaf);
          anchorHandoffRaf = requestAnimationFrame(() => {
            anchorHandoffRaf = null;
            if (disposed || !untracked(active) || !list) return;
            const latest = untracked(turnAnchor);
            if (latest.generation !== gen || latest.phase !== "handoff") return;
            if (!untracked(away)) {
              scrollTracker.expectEnd();
              armSettleTimer();
              if (decision.overshootPx > 0) {
                list.scrollToEnd({
                  animated: !untracked(reduceMotion) && decision.overshootPx >= lastViewportHeight * 0.25,
                });
              }
            }
            setTurnAnchorState(completeAnchorHandoff(latest, gen));
          });
          return;
        }
        if (shouldReRun) requestAnchorGeometry();
      },
      () => {
        if (seq !== anchorGeoSeq) return;
        anchorGeoInFlight = false;
        anchorGeoQueued = false;
      },
    );
  };

  const requestAnchorGeometry = () => {
    if (disposed || !untracked(active)) return;
    const phase = untracked(turnAnchor).phase;
    if (phase !== "anchored" && phase !== "holding") return;
    if (anchorGeoInFlight) {
      anchorGeoQueued = true;
      return;
    }
    if (anchorGeoRaf !== null) return;
    anchorGeoRaf = requestAnimationFrame(() => {
      anchorGeoRaf = null;
      runAnchorGeometryMeasure();
    });
  };

  const clearAnchorMeasureTimer = () => {
    if (anchorMeasureTimer !== null) {
      clearTimeout(anchorMeasureTimer);
      anchorMeasureTimer = null;
    }
  };
  const invalidateAnchorMeasure = () => {
    clearAnchorMeasureTimer();
    measureSeq++;
    measureInFlight = false;
  };

  const clearDeferredScroll = () => {
    if (deferredScroll !== null) {
      clearTimeout(deferredScroll);
      deferredScroll = null;
    }
  };
  const clearSettleTimer = () => {
    const timer = untracked(settleTimer);
    if (timer !== null) {
      clearTimeout(timer);
      settleTimer.set(null);
    }
  };
  const clearRestoreTimer = () => {
    if (restoreTimer !== null) {
      clearTimeout(restoreTimer);
      restoreTimer = null;
    }
  };
  const clearReconcileTimer = () => {
    reconcileSeq++;
    reconcileTarget = null;
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
  };
  const clearScrollTimers = () => {
    clearDeferredScroll();
    clearSettleTimer();
    clearRestoreTimer();
    clearReconcileTimer();
    clearAnchorMeasureTimer();
  };
  const cancelAutoScroll = (options?: { readonly releaseTracker?: boolean }) => {
    clearScrollTimers();
    invalidateAnchorMeasure();
    restored = true;
    if (untracked(endFailed)) endFailed.set(false);
    if (options?.releaseTracker) {
      scrollTracker.release();
      resetAnchorState("reading");
    }
  };

  const captureReadingAnchor = (immediate = false) => {
    if (!list || !restored || !untracked(active) || (!untracked(away) && !untracked(detached))) return;
    if (!immediate) {
      const remaining = ANCHOR_MEASURE_THROTTLE_MS - (Date.now() - lastAnchorMeasureAt);
      if (measureInFlight || remaining > 0) {
        if (anchorMeasureTimer === null) {
          anchorMeasureTimer = setTimeout(
            () => {
              anchorMeasureTimer = null;
              captureReadingAnchor(false);
            },
            Math.max(16, remaining),
          );
        }
        return;
      }
    }
    clearAnchorMeasureTimer();
    lastAnchorMeasureAt = Date.now();
    measureInFlight = true;
    const seq = ++measureSeq;
    const snapshotRows = untracked(rows);
    void list.measureScrollPosition().then(
      (pos) => {
        if (seq === measureSeq) measureInFlight = false;
        if (disposed || seq !== measureSeq || !untracked(active) || (!untracked(away) && !untracked(detached))) return;
        if (!pos || !Number.isFinite(pos.index) || !Number.isFinite(pos.offset)) return;
        const currentRows = untracked(rows);
        const prevRow = snapshotRows[pos.index];
        const curRow = currentRows[pos.index];
        if (!prevRow || !curRow || curRow.key !== prevRow.key) return;
        const captured = captureRowAnchor(currentRows, pos.index, pos.offset);
        if (!captured) return;
        readingAnchor = captured;
        reader.remember(captured.ordinal ?? null);
      },
      () => {
        if (seq === measureSeq) measureInFlight = false;
      },
    );
  };

  const applyScrollState = (isAway: boolean, isFar: boolean, offsetY: number, immediateAnchor = false) => {
    // Native cards can initially measure short enough for the entire history to fit.
    // A temporary bottom report must not erase the saved row before reconciliation.
    // A real gesture takes over in browseHistory() and clears the target first.
    if (reconcileTarget !== null) return;
    const isDetached = untracked(detached);
    const effectiveAway = isDetached ? true : isAway;
    const effectiveFar = isDetached ? true : isFar;
    if (effectiveAway !== untracked(away)) away.set(effectiveAway);
    if (effectiveFar !== untracked(far)) far.set(effectiveFar);
    if (!effectiveAway && untracked(endFailed)) endFailed.set(false);
    if (restored) {
      const prevOffsetY = readingOffsetY;
      readingOffsetY = effectiveAway ? offsetY : null;
      if (!effectiveAway) {
        invalidateAnchorMeasure();
        readingAnchor = null;
        reader.remember(null);
      } else {
        // Drop any stale anchor immediately when the offset moved so a fast switch never pairs a new Y with an old row.
        if (prevOffsetY === null || Math.abs(offsetY - prevOffsetY) > 1) {
          readingAnchor = null;
        }
        captureReadingAnchor(immediateAnchor);
      }
    }
  };

  const handleSettleDecision = (decision: SettleDecision, fromScrollEnd = false) => {
    switch (decision.kind) {
      case "retry_end":
        if (disposed || !untracked(active) || !list) {
          clearSettleTimer();
          return;
        }
        clearDeferredScroll();
        armSettleTimer();
        list.scrollToEnd({ animated: false });
        return;
      case "apply":
        clearDeferredScroll();
        clearSettleTimer();
        if (decision.endFailed === true) endFailed.set(true);
        applyScrollState(decision.away, decision.far, decision.offsetY, fromScrollEnd);
        return;
      case "settled_unchanged":
        clearSettleTimer();
        return;
      case "noop":
        if (fromScrollEnd && untracked(away)) captureReadingAnchor(true);
        return;
    }
  };

  const armSettleTimer = () => {
    clearSettleTimer();
    if (disposed || !untracked(active)) return;
    settleTimer.set(
      setTimeout(() => {
        settleTimer.set(null);
        if (disposed || !untracked(active)) return;
        handleSettleDecision(scrollTracker.onSettleTimeout(Date.now()));
      }, END_SETTLE_CHECK_DELAY_MS),
    );
  };
  const ensureSettleTimer = () => {
    if (untracked(settleTimer) === null) armSettleTimer();
  };

  const jumpToEnd = () => {
    const wasDetached = untracked(detached);
    clearDeferredRestore();
    takeViewport("end");
    clearScrollTimers();
    resetAnchorState("following");
    restored = true;
    invalidateAnchorMeasure();
    readingAnchor = null;
    readingOffsetY = null;
    seenFollowEndSeq = followEndStore.followEndSeq(readingThread);
    reader.latest();
    reader.remember(null);
    away.set(false);
    far.set(false);
    fresh.set(false);
    endFailed.set(false);
    persistReadingPosition();
    if (!list) return;
    scrollTracker.expectEnd();
    armSettleTimer();
    list.scrollToEnd({ animated: false });
    if (wasDetached) {
      queueMicrotask(() => {
        if (disposed || !untracked(active) || untracked(away) || !list) return;
        scrollTracker.expectEnd();
        armSettleTimer();
        list.scrollToEnd({ animated: false });
      });
    }
  };

  const scheduleReconcile = (delayMs: number, targetAnchor: ScrollAnchor | null) => {
    clearReconcileTimer();
    const seq = ++reconcileSeq;
    reconcileTarget = targetAnchor;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      if (disposed || seq !== reconcileSeq || !untracked(active) || !untracked(away) || !list) {
        if (seq === reconcileSeq) reconcileTarget = null;
        return;
      }
      if (untracked(locating)?.threadId === props.threadId) {
        reconcileTarget = null;
        return;
      }
      if (targetAnchor === null) {
        reconcileTarget = null;
        if (readingOffsetY === null && !untracked(detached)) jumpToEnd();
        return;
      }
      const snapshotRows = untracked(rows);
      if (resolveAnchorRowIndex(snapshotRows, targetAnchor) < 0) {
        reconcileTarget = null;
        if (readingOffsetY === null && !untracked(detached)) jumpToEnd();
        return;
      }
      void list.measureScrollPosition().then(
        (measured) => {
          if (disposed || seq !== reconcileSeq || !untracked(active) || !untracked(away) || !list) {
            if (seq === reconcileSeq) reconcileTarget = null;
            return;
          }
          if (untracked(locating)?.threadId === props.threadId) {
            reconcileTarget = null;
            return;
          }
          reconcileTarget = null;
          const liveRows = untracked(rows);
          const liveIndex = resolveAnchorRowIndex(liveRows, targetAnchor);
          if (liveIndex < 0) {
            if (readingOffsetY === null && !untracked(detached)) jumpToEnd();
            return;
          }
          const resolvedRow = liveRows[liveIndex]!;
          readingAnchor = captureRowAnchor(liveRows, liveIndex, targetAnchor.offset) ?? targetAnchor;
          const measuredKey =
            measured !== null && Number.isFinite(measured.index) ? snapshotRows[measured.index]?.key : undefined;
          const aligned =
            measured !== null &&
            (measuredKey === resolvedRow.key || measuredKey === targetAnchor.key) &&
            !shouldReconcileAnchor({ index: liveIndex, offset: measured.offset }, liveIndex, targetAnchor.offset);
          if (!aligned) {
            clearDeferredScroll();
            clearSettleTimer();
            scrollTracker.release();
            list.scrollToIndex({
              index: liveIndex,
              viewPosition: 0,
              viewOffset: -targetAnchor.offset,
              animated: false,
            });
          }
        },
        () => {
          if (seq === reconcileSeq) reconcileTarget = null;
        },
      );
    }, delayMs);
  };

  cleanup(() => {
    persistReadingPosition();
    disposed = true;
    invalidateAnchorMeasure();
    clearScrollTimers();
    clearTurnAnchorTimers();
    entranceTracker.reset();
  });

  // Live orchestration & stream presentation hooks:
  // - Grants one-shot entrance animations strictly for post-replay live turns/messages while active, foreground & following.
  // - Maintains a unified `baselineVersion` across cold mounts, `live.reset()` reconnect snapshots, retained list
  //   reactivation, and `reduceMotion` transitions so pre-existing streaming text & code blocks never replay.
  // - Activates anchored turn growth space on active user sends (never yanking readers on delayed auto-dequeue).
  const seedKnownAssistantIds = () => {
    const ids = new Set<string>();
    for (const r of untracked(rows)) {
      if (r.kind === "live" && r.live.kind === "assistant_message") ids.add(r.live.itemId);
      else if (r.kind === "item" && r.item.kind === "assistant_message") ids.add(r.item.id);
    }
    // Include raw `liveItemsOf` directly so reconnect `live.reset()` snapshots are seeded BEFORE `touchLive`'s 16ms flush.
    for (const item of liveItemsOf(props.threadId)) {
      if (item.kind === "assistant_message") ids.add(item.itemId);
    }
    entranceTracker.seedKnownAssistants(ids);
  };

  const refreshLiveBaseline = () => {
    seedKnownAssistantIds();
    baselineVersion.set(untracked(baselineVersion) + 1);
  };

  let baselineSyncGen = untracked(orchestrationSync).generation;
  effect(() => {
    const gen = orchestrationSync().generation;
    if (gen !== baselineSyncGen) {
      baselineSyncGen = gen;
      entranceTracker.reset();
      if (untracked(active)) {
        const curRemote = untracked(remoteFind);
        const invalidated = invalidateRemoteFind(curRemote, { fromOrdinal: 1 });
        if (invalidated !== curRemote) remoteFind.set(invalidated);
        if (untracked(state) !== null) refreshLiveBaseline();
      }
    }
  });
  let seenLiveReset = untracked(liveResetVersion);
  effect(() => {
    const nextReset = liveResetVersion();
    if (nextReset !== seenLiveReset) {
      seenLiveReset = nextReset;
      if (untracked(active) && untracked(state) !== null) {
        untracked(refreshLiveBaseline);
      }
    }
  });
  let prevReduceMotion = untracked(reduceMotion);
  effect(() => {
    const reduced = reduceMotion();
    if (reduced === prevReduceMotion) return;
    prevReduceMotion = reduced;
    untracked(() => {
      if (reduced) {
        entranceTracker.reset();
        resetAnchorState(away() ? "reading" : "following");
      } else if (active() && state() !== null) {
        // S1: restore baseline when Reduce Motion turns back off so subsequent new turns regain pacing & entrances.
        refreshLiveBaseline();
      }
    });
  });
  const invalidateRemoteFindForMutation = (
    fromOrdinal: number,
    options?: { dropHitsFrom?: boolean; itemId?: string },
  ) => {
    if (untracked(finding) === null) return;
    const curRemote = untracked(remoteFind);
    const nextRemote = invalidateRemoteFind(curRemote, {
      fromOrdinal,
      ...(options?.dropHitsFrom !== undefined ? { dropHitsFrom: options.dropHitsFrom } : {}),
      ...(options?.itemId !== undefined ? { itemId: options.itemId } : {}),
    });
    if (nextRemote !== curRemote) remoteFind.set(nextRemote);
  };
  cleanup(
    onOrchestrationEvent((event) => {
      if (disposed || !untracked(active)) return;
      if (!isPostReplayLiveEvent(event.sequence, untracked(orchestrationSync), baselineSyncGen)) return;
      const foreground = untracked(isAppForeground);
      if (event.type === "turn.requested" && event.payload.turn.threadId === props.threadId) {
        if (event.payload.message.kind === "user_message" || event.payload.message.kind === "assistant_message") {
          invalidateRemoteFindForMutation(event.payload.message.ordinal, { itemId: event.payload.message.id });
        }
        if (
          untracked(detached) &&
          (event.payload.message.kind === "user_message" || event.payload.message.kind === "assistant_message")
        ) {
          const msgId = event.payload.message.id;
          const matchesIntent =
            event.payload.message.kind === "user_message" &&
            event.payload.message.origin === "user" &&
            markPaneSendEvent(props.pane, props.threadId, msgId);
          if (matchesIntent) {
            jumpToEnd();
            return;
          }
          fresh.set(true);
          return;
        }
        if (event.payload.message.kind !== "user_message" || event.payload.message.origin !== "user") return;
        const now = Date.now();
        const msgId = event.payload.message.id;
        const matchesIntent = markPaneSendEvent(props.pane, props.threadId, msgId);

        const userBusyReading =
          untracked(away) || untracked(finding) !== null || untracked(locating)?.threadId === props.threadId;
        // Auto-dequeued turns (no active matching send intent) must never hijack a user reading history or searching.
        if (!matchesIntent && userBusyReading) return;

        const reduced = untracked(reduceMotion) || !foreground;
        // S3: invalidate any in-flight geometry measure from a previous turn anchor before replacing `generation`.
        clearTurnAnchorTimers();
        const started = startTurnAnchor(untracked(turnAnchor), {
          turnId: event.payload.turn.id,
          userMessageId: msgId,
          viewportHeight: lastViewportHeight,
          contentHeight: lastContentHeight,
          reduceMotion: reduced,
        });
        setTurnAnchorState(started.state);
        if (started.activated) {
          takeViewport("send");
          clearScrollTimers();
          scrollTracker.release();
          restored = true;
          readingAnchor = null;
          readingOffsetY = null;
          reader.remember(null);
          away.set(false);
          far.set(false);
          endFailed.set(false);
          if (!reduced) entranceTracker.grantUser(msgId, now);
          scheduleAnchorPositioning(started.state.generation, msgId, started.state.topOffset);
        } else if (!reduced && !untracked(away)) {
          entranceTracker.grantUser(msgId, now);
        }
        return;
      }
      if (event.type === "turn.steered" && event.payload.threadId === props.threadId) {
        invalidateRemoteFindForMutation(event.payload.message.ordinal, { itemId: event.payload.message.id });
        if (untracked(detached)) {
          fresh.set(true);
          return;
        }
        if (foreground && !untracked(reduceMotion) && !untracked(away)) {
          entranceTracker.grantUser(event.payload.message.id, Date.now());
        }
        return;
      }
      if (event.type === "turn.completed" && event.payload.threadId === props.threadId) {
        const cur = untracked(turnAnchor);
        const next = onAnchoredTurnCompleted(cur, event.payload.turnId);
        if (next !== cur) {
          setTurnAnchorState(next);
          if (next.phase === "anchored") requestAnchorGeometry();
        }
        return;
      }
      if (event.type === "item.recorded" && event.payload.item.threadId === props.threadId) {
        const item = event.payload.item;
        if (item.kind === "user_message" || item.kind === "assistant_message") {
          invalidateRemoteFindForMutation(item.ordinal, { itemId: item.id });
        }
        if (untracked(detached)) {
          if (item.kind === "user_message" || (item.kind === "assistant_message" && hasAssistantContent(item))) {
            fresh.set(true);
          }
          return;
        }
        if (
          item.kind === "assistant_message" &&
          hasAssistantContent(item) &&
          foreground &&
          !untracked(reduceMotion) &&
          !untracked(away)
        ) {
          entranceTracker.grantAssistant(item.id, item.turnId, Date.now());
        }
        return;
      }
      if (event.type === "request.opened" && event.payload.request.threadId === props.threadId) {
        if (untracked(detached)) fresh.set(true);
        return;
      }
      if (event.type === "task.created" && event.payload.task.requesterThreadId === props.threadId) {
        if (untracked(detached)) fresh.set(true);
        return;
      }
      if (event.type === "thread.rolledBack" && event.payload.threadId === props.threadId) {
        observedRollbackFromOrdinal =
          observedRollbackFromOrdinal === null
            ? event.payload.fromOrdinal
            : Math.min(observedRollbackFromOrdinal, event.payload.fromOrdinal);
        invalidateRemoteFindForMutation(event.payload.fromOrdinal, { dropHitsFrom: true });
        cancelPendingSendIntent();
        resetAnchorState("following");
        if (readingAnchor?.ordinal !== undefined && readingAnchor.ordinal >= event.payload.fromOrdinal) {
          clearDeferredRestore();
          readingAnchor = null;
          readingOffsetY = null;
          jumpToEnd();
        }
      }
    }),
  );

  effect(() => {
    const count = rows().length;
    if (count > 0 && active()) {
      const phase = untracked(turnAnchor).phase;
      if (phase === "anchored" || phase === "holding") {
        requestAnchorGeometry();
      }
    }
  });

  const livePresentation: LivePresentationHooks = {
    baselineVersion: () => baselineVersion(),
    claimFreshLiveAssistant: (ownerId, streaming) =>
      untracked(active) &&
      untracked(isAppForeground) &&
      !untracked(reduceMotion) &&
      !untracked(away) &&
      entranceTracker.claimFreshLiveAssistant(ownerId, streaming),
    seedOwnerBlocks: (ownerId, stableBlockKeys) => entranceTracker.seedOwnerBlocks(ownerId, stableBlockKeys),
    consumeUserEntrance: (itemId) =>
      untracked(active) &&
      untracked(isAppForeground) &&
      !untracked(reduceMotion) &&
      entranceTracker.consumeUser(itemId, Date.now()),
    consumeAssistantEntrance: (itemId, turnId, isFreshLive) => {
      if (!untracked(active) || !untracked(isAppForeground) || untracked(reduceMotion)) return false;
      const now = Date.now();
      if (entranceTracker.consumeAssistant(itemId, now)) return true;
      if (isFreshLive && !untracked(away)) {
        entranceTracker.grantAssistant(itemId, turnId, now);
        return entranceTracker.consumeAssistant(itemId, now);
      }
      return false;
    },
    consumeBlockEntrance: (ownerId, stableBlockKey, isLiveOwner) =>
      untracked(active) &&
      untracked(isAppForeground) &&
      !untracked(reduceMotion) &&
      !untracked(away) &&
      entranceTracker.consumeBlock(ownerId, stableBlockKey, isLiveOwner),
    isFollowing: () => active() && isAppForeground() && !away(),
    onEpisodeSettled: () => requestAnchorGeometry(),
  };
  if (stack && tabId != null) {
    const owner = stack.ownerThreadId;
    const workbenchSnapshot = () => {
      const isReading = untracked(away) || untracked(detached);
      if (followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq || !isReading) {
        return { targetThreadId: readingThread, y: null, anchor: null };
      }
      return {
        targetThreadId: readingThread,
        y: readingOffsetY,
        anchor: effectiveAnchorForPersist(),
        far: untracked(far) || untracked(detached),
        fresh: untracked(fresh),
        endMark: end,
      };
    };
    cleanup(registerWorkbenchReadingSnapshot(owner, tabId, workbenchSnapshot));
    cleanup(() => {
      if (followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq) return;
      const snap = workbenchSnapshot();
      reader.remember(snap.anchor?.ordinal ?? null);
      updateWorkbench(
        (s) =>
          savePosition(s, tabId, snap.targetThreadId, snap.y, snap.anchor, {
            ...(snap.far !== undefined ? { far: snap.far } : {}),
            ...(snap.fresh !== undefined ? { fresh: snap.fresh } : {}),
            ...(snap.endMark !== undefined ? { endMark: snap.endMark } : {}),
          }),
        owner,
      );
    });
  }
  // Cold-mount & reactivation reading-position restoration: seeks directly via `reader.seek` when a saved
  // anchor lies outside the loaded window (avoiding a flash to bottom), matches folded rows by real memberKey,
  // and handles rollback/missing anchors cleanly. Yields immediately to `locating`.
  let attemptedAnchorSeekOrdinal: number | null = null;
  let anchorSeekInFlight = false;
  const anchorSeekSettled = signal(0);
  resumeDeferredReadingRestore = (position) => {
    clearScrollTimers();
    invalidateAnchorMeasure();
    scrollTracker.release();
    readingAnchor = position.anchor;
    readingOffsetY = position.offsetY;
    away.set(true);
    far.set(position.far);
    fresh.set(Boolean(position.fresh));
    end = position.endMark ?? null;
    restored = false;
    attemptedAnchorSeekOrdinal = null;
    anchorSeekSettled.set(untracked(anchorSeekSettled) + 1);
  };
  effect(() => {
    anchorSeekSettled();
    if (!active() || restored) return;
    if (locating()?.threadId === props.threadId) {
      untracked(() => cancelAutoScroll({ releaseTracker: true }));
      return;
    }
    const currentState = state();
    if (!currentState || !listReady() || !list || anchorSeekInFlight) return;
    const currentRows = rows();
    if (currentRows.length === 0 && currentState.hasMore) return;
    clearRestoreTimer();
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      if (disposed || restored || !untracked(active) || !list || anchorSeekInFlight) return;
      if (untracked(locating)?.threadId === props.threadId) {
        cancelAutoScroll({ releaseTracker: true });
        return;
      }
      const latestState = untracked(state);
      const latestRows = untracked(rows);
      if (!latestState) return;
      clearDeferredScroll();
      clearSettleTimer();
      clearReconcileTimer();
      if (readingAnchor !== null) {
        const targetAnchor = readingAnchor;
        const targetIndex = resolveAnchorRowIndex(latestRows, targetAnchor);
        if (targetIndex >= 0) {
          restored = true;
          attemptedAnchorSeekOrdinal = null;
          scrollTracker.release();
          const resolvedAnchor = captureRowAnchor(latestRows, targetIndex, targetAnchor.offset) ?? targetAnchor;
          readingAnchor = resolvedAnchor;
          reader.remember(resolvedAnchor.ordinal ?? null);
          list.scrollToIndex({
            index: targetIndex,
            viewPosition: 0,
            viewOffset: -resolvedAnchor.offset,
            animated: false,
          });
          scheduleReconcile(60, resolvedAnchor);
          return;
        }
      }
      const allowSeek = readingAnchor?.ordinal !== undefined && attemptedAnchorSeekOrdinal !== readingAnchor.ordinal;
      const fallback = resolveMissingAnchorFallback(readingAnchor, latestRows, latestState, readingOffsetY, allowSeek);
      if (fallback.kind === "seek") {
        attemptedAnchorSeekOrdinal = fallback.ordinal;
        anchorSeekInFlight = true;
        void reader.seek(fallback.ordinal).then(() => {
          anchorSeekInFlight = false;
          anchorSeekSettled.set(untracked(anchorSeekSettled) + 1);
        });
        return;
      }
      if (fallback.kind === "nearest") {
        restored = true;
        attemptedAnchorSeekOrdinal = null;
        scrollTracker.release();
        readingAnchor = captureRowAnchor(latestRows, fallback.index, 0);
        readingOffsetY = null;
        reader.remember(readingAnchor?.ordinal ?? fallback.ordinal);
        list.scrollToIndex({ index: fallback.index, viewPosition: 0, viewOffset: 0, animated: false });
        scheduleReconcile(60, readingAnchor);
        return;
      }
      if (fallback.kind === "offset") {
        restored = true;
        attemptedAnchorSeekOrdinal = null;
        scrollTracker.release();
        list.scrollToOffset({ offset: fallback.offsetY, animated: false });
        return;
      }
      restored = true;
      attemptedAnchorSeekOrdinal = null;
      jumpToEnd();
    }, 0);
    cleanup(clearRestoreTimer);
  });
  const onScroll = (e: { offset: { y: number }; contentSize: { height: number }; size: { height: number } }) => {
    if (!active() || !restored) return;
    const prevScrollY = lastScrollY;
    lastScrollY = e.offset.y;
    lastContentHeight = e.contentSize.height;
    lastViewportHeight = e.size.height;
    trackNativeDrag(lastScrollY);
    updateGeometry();
    let anchorState = untracked(turnAnchor);
    let effectiveContentHeight = e.contentSize.height;

    if (anchorSuppressesAway(anchorState)) {
      if (
        detectAnchorExternalScrollUp(anchorState, {
          prevScrollY,
          scrollY: e.offset.y,
          viewportHeight: e.size.height,
          contentHeight: e.contentSize.height,
          followWithin: FOLLOW_WITHIN,
        })
      ) {
        paging.browse("older");
        // Non-wheel/non-drag upward scroll (e.g. macOS keyboard Page Up / Home / Arrow Up) releases the anchor.
        cancelPendingSendIntent();
        clearDeferredScroll();
        clearSettleTimer();
        clearTurnAnchorTimers();
        const released = releaseAnchorOnUserScroll(anchorState, {
          scrollTop: e.offset.y,
          viewportHeight: e.size.height,
          contentHeight: e.contentSize.height,
        });
        const removedFooter = anchorState.footerHeight - released.footerHeight;
        effectiveContentHeight = Math.max(0, e.contentSize.height - removedFooter);
        setTurnAnchorState(released);
        anchorState = released;
        scrollTracker.userWheelUp();
      } else {
        if (untracked(away)) away.set(false);
        if (untracked(far)) far.set(false);
        return;
      }
    }

    if (anchorState.orphanFooterPendingClear) {
      const reclaimed = tryClearOrphanFooter(anchorState, {
        scrollTop: e.offset.y,
        viewportHeight: e.size.height,
        contentHeight: effectiveContentHeight,
      });
      if (reclaimed !== anchorState) {
        const removedFooter = anchorState.footerHeight - reclaimed.footerHeight;
        effectiveContentHeight = Math.max(0, effectiveContentHeight - removedFooter);
        setTurnAnchorState(reclaimed);
      }
    }
    const decision = scrollTracker.onScroll(
      { y: e.offset.y, contentHeight: effectiveContentHeight, viewportHeight: e.size.height },
      untracked(away),
      Date.now(),
    );
    if (decision.kind === "ignore") {
      if (scrollTracker.isSettling()) armSettleTimer();
      return;
    }
    if (decision.kind === "retry_end") {
      handleSettleDecision(decision);
      return;
    }
    clearDeferredScroll();
    clearSettleTimer();
    if (decision.kind === "defer") {
      deferredScroll = setTimeout(() => {
        deferredScroll = null;
        if (!untracked(active)) return;
        if (decision.away) scrollTracker.release();
        applyScrollState(decision.away, decision.far, decision.offsetY);
      }, STALE_GROWTH_DEFER_MS);
      return;
    }
    if (decision.endFailed === true) endFailed.set(true);
    applyScrollState(decision.away, decision.far, decision.offsetY);
  };
  const onPrefetch = ({ first, last }: { first: number; last: number }) => {
    if (!untracked(active)) return;
    for (const text of collectPrefetchMarkdown(untracked(rowSource), first, last)) {
      if (!hasCachedMarkdownDocument(text, true)) cachedMarkdownDocument(text, true);
    }
  };
  // Real-tail `fresh` & `atWork`: when viewing a detached historical window (`hasNewer === true`),
  // newer messages and running turns are tracked from the global live tail, never confused with
  // historical pages loaded by `loadOlder` / `loadNewer`.
  const realTailMessageOrdinal = (): number | null => {
    const globalLoad = conversations().get(props.threadId);
    let maxOrd: number | null = null;
    if (globalLoad?.status === "ready") {
      for (const item of globalLoad.state.items.values()) {
        if (
          (item.kind === "user_message" || (item.kind === "assistant_message" && hasAssistantContent(item))) &&
          (maxOrd === null || item.ordinal > maxOrd)
        ) {
          maxOrd = item.ordinal;
        }
      }
      for (const req of globalLoad.state.requests.values()) {
        if (maxOrd === null || req.ordinal > maxOrd) maxOrd = req.ordinal;
      }
    }
    for (const task of threadTasks()) {
      if (maxOrd === null || task.ordinal > maxOrd) maxOrd = task.ordinal;
    }
    return maxOrd;
  };
  let seenTailOrdinal: number | null = untracked(realTailMessageOrdinal);
  effect(() => {
    if (!state()) return;
    const isDetached = detached();
    if (isDetached) {
      if (!untracked(away)) away.set(true);
      if (!untracked(far)) far.set(true);
      const latestTail = realTailMessageOrdinal();
      if (seenTailOrdinal !== null && latestTail !== null && latestTail > seenTailOrdinal) {
        fresh.set(true);
      }
      if (latestTail !== null) seenTailOrdinal = latestTail;
      return;
    }
    const all = rows();
    if (untracked(away) && newMessageSince(all, end)) fresh.set(true);
    end = endMark(all);
    seenTailOrdinal = realTailMessageOrdinal();
  });
  effect(() => {
    if (!away() && !detached()) {
      fresh.set(false);
      seenTailOrdinal = untracked(realTailMessageOrdinal);
    }
  });
  const atWork = computed(() => {
    if (orchestration().activeTurns.has(props.threadId)) return true;
    const globalLoad = conversations().get(props.threadId);
    if (globalLoad?.status === "ready") {
      for (const turn of globalLoad.state.turns.values()) {
        if (turn.status === "pending" || turn.status === "running") return true;
      }
    }
    return false;
  });
  let wasAtWork = false;
  effect(() => {
    const working = atWork();
    if (wasAtWork && !working && untracked(away)) far.set(true);
    wasAtWork = working;
  });
  const showBack = () =>
    anchorSuppressesAway(turnAnchor()) ? false : detached() || (atWork() || endFailed() ? away() : far());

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
    scroll = undefined;
    if (unhighlight) clearTimeout(unhighlight);
    unhighlight = null;
    highlighted.set(null);
    locatedEpisodeTarget.set(null);
    locatedDelegation.set(null);
  };
  const draggingHistory = signal(false);
  const usingScrollbar = signal(false);
  let dragY = 0;
  let dragMoved = false;
  function trackNativeDrag(y: number) {
    if (!untracked(draggingHistory)) return;
    const delta = y - dragY;
    if (paging.adjusting()) {
      dragY = y;
      return;
    }
    if (Math.abs(delta) <= 1) return;
    dragY = y;
    if (!dragMoved) scrollTracker.userScrollStart();
    browseHistory(delta < 0 ? "older" : "newer", { discrete: !dragMoved });
    dragMoved = true;
  }
  const historyWindow = () => {
    const content = Math.max(0, lastContentHeight - Math.max(turnAnchor().footerHeight, paging.spacer()));
    return {
      top: lastScrollY,
      bottom: Math.max(0, content - lastScrollY - lastViewportHeight),
      viewport: lastViewportHeight,
      content,
    };
  };
  const paging = createHistoryPaging({
    reader,
    active,
    ready: listReady,
    load,
    rows,
    list: () => list,
    window: historyWindow,
    navigating: () =>
      usingScrollbar() ||
      pendingRemoteJump()?.error === null ||
      remoteJumpScrollTimer !== undefined ||
      (locating()?.threadId === readingThread && locating()?.phase === "loading") ||
      anchorOwnsScroll(turnAnchor()) ||
      findNav().pendingStep !== null ||
      anchorSeekInFlight ||
      reconcileTarget !== null,
    canTrim: () =>
      restored &&
      locating()?.threadId !== readingThread &&
      !anchorSuppressesAway(turnAnchor()) &&
      !draggingHistory() &&
      settleTimer() === null,
    settled: () => !scrollTracker.isSettling(),
    foldVisibility: {
      isEpisodeOpen: isEpisodeExpanded,
      isToolsOpen: isToolsExpanded,
    },
    restore(index, offset) {
      list?.scrollToIndex({ index, viewPosition: 0, viewOffset: -offset, animated: false });
    },
    onFoldMerged(beforeRows, afterRows) {
      for (const row of beforeRows) {
        if (row.kind === "episode" && isEpisodeExpanded(row.episodeId, row.innerKeys)) {
          const nextIdx = findRowAfterWindowChange(row, afterRows);
          const next = nextIdx >= 0 ? afterRows[nextIdx] : undefined;
          if (next?.kind === "episode" && next.episodeId !== row.episodeId) {
            setEpisodeOpen(next.episodeId, true, props.threadId);
          }
        } else if (row.kind === "tools" && isToolsExpanded(row.rows.map((inner) => inner.key))) {
          const nextIdx = findRowAfterWindowChange(row, afterRows);
          const next = nextIdx >= 0 ? afterRows[nextIdx] : undefined;
          if (next?.kind === "tools" && next.key !== row.key) {
            setToolsExpanded(
              next.rows.map((inner) => inner.key),
              true,
              props.threadId,
            );
          }
        }
      }
    },
    onTrimmed(anchorRow, anchorIndex, anchorOffset, afterRows, headTrimmed, beforeRows) {
      if (!list) return;
      if (!untracked(away) && !untracked(detached)) {
        if (headTrimmed) {
          scrollTracker.expectEnd();
          armSettleTimer();
          list.scrollToEnd({ animated: false });
        }
        return;
      }
      const nextIndex = findRowAfterWindowChange(anchorRow, afterRows);
      if (nextIndex >= 0) {
        const updated = captureRowAnchor(afterRows, nextIndex, anchorOffset);
        if (updated) {
          readingAnchor = updated;
          reader.remember(updated.ordinal ?? null);
        }
        if (headTrimmed || nextIndex !== anchorIndex || afterRows[nextIndex]?.key !== anchorRow.key) {
          readingOffsetY = null;
          if (canNativeListPreserveRow(beforeRows, afterRows, anchorRow.key, anchorIndex)) return;
          clearDeferredScroll();
          clearSettleTimer();
          scrollTracker.release();
          list.scrollToIndex({ index: nextIndex, viewPosition: 0, viewOffset: -anchorOffset, animated: false });
        }
      }
    },
  });
  getFirstVisible = () => paging.firstVisible();

  const scrollbar = createHistoryScroll({
    threadId: readingThread,
    ready: listReady,
    active,
    state,
    reader,
    rows,
    first: paging.firstVisible,
    last: paging.lastVisible,
    window: historyWindow,
    begin() {
      takeViewport("read");
      paging.cancel();
      paging.spacer.set(0);
      cancelPendingSendIntent();
      cancelAutoScroll({ releaseTracker: true });
      usingScrollbar.set(true);
    },
    land(ordinal, atStart) {
      if (!list) return;
      const current = untracked(rows);
      const index = atStart ? 0 : findNearestOrdinalRowIndex(current, ordinal);
      if (index < 0) return;
      invalidateAnchorMeasure();
      away.set(true);
      far.set(true);
      readingOffsetY = null;
      readingAnchor = captureRowAnchor(current, index, 0);
      reader.remember(readingAnchor?.ordinal ?? ordinal);
      if (atStart) list.scrollToOffset({ offset: 0, animated: false });
      else list.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    },
    finish() {
      usingScrollbar.set(false);
    },
    jumpToEnd,
  });
  function updateGeometry() {
    paging.geometry();
    scrollbar.geometry();
  }

  // Recover trimmed entries when the user expands a truncated boundary `episode` / `tools` fold.
  // Bounded per expansion gesture and stops once the window hits budget or errors, preventing trim/refetch loops.
  const MAX_FOLD_RECOVERY_PAGES = 2;
  let activeFoldRecovery: { direction: HistoryDirection; pages: number; lastCursor: number | null } | null = null;
  let prevBoundaryExpanded = false;
  effect(() => {
    if (!active() || !listReady()) {
      activeFoldRecovery = null;
      prevBoundaryExpanded = false;
      return;
    }
    const currentLoad = load();
    if (currentLoad?.status !== "ready") return;
    const currentState = currentLoad.state;
    const recovery = expandedBoundaryRecovery(rows(), currentState, findVisibility);
    if (!recovery) {
      activeFoldRecovery = null;
      prevBoundaryExpanded = false;
      return;
    }
    const justExpanded = !prevBoundaryExpanded;
    prevBoundaryExpanded = true;
    const dir = recovery.direction;
    const dirLoading = dir === "older" ? currentLoad.loadingOlder : currentLoad.loadingNewer === true;
    const dirError = dir === "older" ? currentLoad.olderError : (currentLoad.newerError ?? null);
    if (dirLoading || dirError !== null) return;
    const cursor = dir === "older" ? currentState.oldestOrdinal : highestOrdinal(currentState);
    if (justExpanded) {
      activeFoldRecovery = { direction: dir, pages: 1, lastCursor: cursor };
      untracked(() => paging.recoverFold(dir));
      return;
    }
    if (
      activeFoldRecovery &&
      activeFoldRecovery.direction === dir &&
      activeFoldRecovery.pages < MAX_FOLD_RECOVERY_PAGES &&
      activeFoldRecovery.lastCursor !== cursor &&
      !historyNeedsTrim(currentState, getMemoryPressureLevel())
    ) {
      activeFoldRecovery = { direction: dir, pages: activeFoldRecovery.pages + 1, lastCursor: cursor };
      untracked(() => paging.recoverFold(dir));
    }
  });

  // A page can still be shared after the originating view changed its mind. Only the latest
  // explicit operation may move this list. Keep the search results when cancelling a landing.
  function takeViewport(owner: "find" | "locate" | "read" | "end" | "send") {
    scrollbar.cancel();
    if (owner !== "read") {
      paging.cancel();
      paging.spacer.set(0);
    }
    if (owner !== "locate") clearDeferredRestore();
    const target = untracked(locating);
    if (
      owner !== "locate" &&
      props.pane === "main" &&
      target?.threadId === readingThread &&
      (owner !== "read" || target.phase === "loading")
    ) {
      cancelLocateSeek(owner === "read" ? "scroll" : owner);
      dismissLocate();
    }
    if (scroll !== undefined || unhighlight !== null) cancelLocate();
    clearRemoteJumpScroll();
    const jump = untracked(pendingRemoteJump);
    if (jump && (owner !== "read" || jump.error === null)) {
      cancelFindSeek();
      pendingRemoteJump.set(null);
    }
    const nav = untracked(findNav);
    if (nav.pendingStep !== null) findNav.set({ ...nav, pendingStep: null });
  }

  const browseHistory = (dir: HistoryDirection, options?: { explicit?: boolean; discrete?: boolean }) => {
    if (!untracked(active)) return;
    takeViewport("read");
    clearRestoreTimer();
    clearReconcileTimer();
    invalidateAnchorMeasure();
    restored = true;
    if (dir === "newer") {
      if (!untracked(detached)) {
        paging.cancel();
        return;
      }
      if (untracked(endFailed)) endFailed.set(false);
      paging.browse("newer", options);
      return;
    }
    cancelPendingSendIntent();
    clearDeferredScroll();
    clearSettleTimer();
    clearTurnAnchorTimers();
    const next = releaseAnchorOnUserScroll(untracked(turnAnchor), currentScrollGeometry());
    if (next !== untracked(turnAnchor)) setTurnAnchorState(next);
    if (untracked(endFailed)) endFailed.set(false);
    scrollTracker.userWheelUp();
    paging.browse("older", options);
  };
  const retryOlder = () => browseHistory("older", { explicit: true, discrete: true });
  const retryNewer = () => browseHistory("newer", { explicit: true, discrete: true });

  let opened = false;
  effect(() => {
    if (!active()) {
      scrollbar.cancel();
      draggingHistory.set(false);
      if (opened) {
        untracked(persistReadingPosition);
        const parked = untracked(state);
        if (parked && historyNeedsTrim(parked, getMemoryPressureLevel())) {
          rowCache.releasePane(rowCacheKey);
          hiddenRowsReleased.set(true);
        }
      }
      clearScrollTimers();
      invalidateAnchorMeasure();
      resetAnchorState(untracked(away) ? "reading" : "following");
      entranceTracker.reset();
      if (untracked(endFailed)) endFailed.set(false);
      scrollTracker.deactivate();
      return;
    }
    if (untracked(hiddenRowsReleased)) hiddenRowsReleased.set(false);
    if (untracked(state) !== null) untracked(refreshLiveBaseline);
    cleanup(() => {
      cancelLocate();
      invalidateFileMenu();
    });
    if (opened) {
      untracked(() => {
        if (locating()?.threadId === props.threadId) {
          seenFollowEndSeq = followEndStore.followEndSeq(readingThread);
          cancelAutoScroll({ releaseTracker: true });
          return;
        }
        if (followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq) {
          jumpToEnd();
          return;
        }
        if (!restored) return;
        if (away() || detached()) {
          clearDeferredScroll();
          clearSettleTimer();
          clearReconcileTimer();
          scrollTracker.release();
          const currentRows = rows();
          if (readingAnchor !== null && resolveAnchorRowIndex(currentRows, readingAnchor) < 0) {
            // The restoration effect may already have run when active() changed.
            // Wake it explicitly even when the new window was served synchronously.
            restored = false;
            attemptedAnchorSeekOrdinal = null;
            anchorSeekSettled.set(untracked(anchorSeekSettled) + 1);
            return;
          }
          scheduleReconcile(0, readingAnchor);
        } else {
          jumpToEnd();
        }
      });
    }
    opened = true;
  });
  effect(() => {
    if (!active() || props.pane !== "main") return;
    locateSeekSettled();
    const target = locating();
    if (!target || target.threadId !== props.threadId) {
      untracked(() => cancelLocateSeek("dismiss"));
      locateSeekTarget = null;
      locateSeekBoundsBefore = null;
      return;
    }
    if (target.phase !== "loading") {
      if (target.phase !== "failed") untracked(() => cancelLocateSeek("succeeded"));
      locateSeekTarget = null;
      locateSeekBoundsBefore = null;
      return;
    }
    const isFresh = locateSeekTarget !== target;
    if (isFresh) {
      untracked(() => {
        const sameInitial = sameLocateRequest(deferredLocateOwner, target);
        cancelLocateSeek(sameInitial ? "retry" : "superseded");
        takeViewport("locate");
        cancelPendingSendIntent();
        cancelLocate();
        cancelAutoScroll({ releaseTracker: true });
      });
    }
    if (locateSeekInFlight) return;
    const currentLoad = load();
    const step = locateStep(loadWithBounds(currentLoad), target.ordinal);
    const coldSeek =
      isFresh && currentLoad?.status === "loading" && Number.isInteger(target.ordinal) && target.ordinal >= 1;
    if (step.kind === "wait" && !coldSeek) return;
    untracked(() => {
      const shouldSeek =
        coldSeek ||
        step.kind === "seek" ||
        step.kind === "loadOlder" ||
        step.kind === "loadNewer" ||
        (isFresh && step.kind === "failed" && step.retry !== null);
      if (shouldSeek) {
        const curBounds = boundsKeyOf(currentLoad);
        if (isFresh || curBounds !== locateSeekBoundsBefore) {
          locateSeekTarget = target;
          locateSeekBoundsBefore = curBounds;
          locateSeekInFlight = true;
          locateSeekOwnsFailure = false;
          const token = ++locateSeekToken;
          void reader.seek(target.ordinal).then(() => {
            if (token !== locateSeekToken) return;
            locateSeekInFlight = false;
            locateSeekOwnsFailure = untracked(load)?.status === "failed";
            locateSeekSettled.set(untracked(locateSeekSettled) + 1);
          });
          return;
        }
      }
      if (step.kind === "failed") {
        locating.set({ ...target, phase: "failed", error: step.error, retry: step.retry });
        return;
      }
      locateSeekOwnsFailure = false;
      clearDeferredRestore();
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
      } else if (matched.kind === "task") {
        if (target.target.kind === "task" && matched.task.id === target.target.taskId) {
          delegationHighlightId = matched.task.id;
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
      const mine = generation;
      scroll = setTimeout(() => {
        if (!active() || mine !== generation) return;
        const latestRows = rows();
        const index = latestRows.findIndex((r) => rowContainsKey(r, key));
        if (index >= 0) {
          cancelAutoScroll({ releaseTracker: true });
          list?.scrollToIndex({ index, animated: !reduceMotion(), viewPosition: 0.5 });
          readingAnchor = captureRowAnchor(latestRows, index, 0);
          reader.remember(readingAnchor?.ordinal ?? target.ordinal);
        }
      }, 50);
    });
  });
  const findStatus = (): FindRemoteStatus => {
    const jump = pendingRemoteJump();
    if (jump) {
      return jump.error !== null
        ? { state: "jump_failed", direction: jump.direction, error: describeFailure(jump.error) }
        : { state: "jumping" };
    }
    const merged = mergedFind();
    if (merged.queryTooLong) {
      return { state: "query_too_long" };
    }
    if (merged.remoteError !== null) {
      return { state: "remote_failed", error: describeFailure(merged.remoteError) };
    }
    if (merged.hasMoreMatches && (merged.remoteStatus === "idle" || merged.remoteStatus === "loading")) {
      return { state: "searching" };
    }
    return { state: "ready", hasMore: merged.hasMoreMatches };
  };

  const retryFind = () => {
    const jump = untracked(pendingRemoteJump);
    if (jump !== null && jump.error !== null) {
      takeViewport("find");
      cancelAutoScroll({ releaseTracker: true });
      findSeekTarget = null;
      findSeekBoundsBefore = null;
      pendingRemoteJump.set({ ...jump, error: null });
      return;
    }
    const f = untracked(finding);
    const current = untracked(state);
    if (!f || !current) return;
    const retryParams = nextRemotePageParams({
      remote: untracked(remoteFind),
      query: f.query,
      hasMoreHistory: current.hasMore,
      oldestLoadedOrdinal: current.oldestOrdinal,
      hasNewerHistory: stateHasNewer(current),
      newestLoadedOrdinal: highestOrdinal(current),
      retry: true,
    });
    if (retryParams) {
      dispatchRemoteSearch(retryParams);
    }
  };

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
                : () => {
                    if (retryableLocateIn(props.threadId)) {
                      retryLocate();
                      return;
                    }
                    const jump = untracked(pendingRemoteJump);
                    if (jump !== null && jump.error !== null) {
                      retryFind();
                      return;
                    }
                    if (!scrollbar.retry()) reader.retry();
                  }
            }
          />
        )}
      </If>
      <If when={load()?.status === "loading"}>
        <Hint text={t("images.loading")} class="px-6 py-8 text-center" />
      </If>
      <MessageLocateStatus threadId={props.threadId} />
      <If when={load()?.status === "ready"}>
        {() => {
          seedKnownAssistantIds();
          const mountPlan = resolveListMountPlan();
          cleanup(() => {
            list = undefined;
            scrollTracker.resetGeometry();
            if (untracked(listReady)) listReady.set(false);
          });
          return (
            <>
              <If when={finding()}>
                {(f) => (
                  <FindBar
                    pane={props.pane}
                    fieldRef={(node) => (findField = node)}
                    query={f().query}
                    position={activeAt() === null ? null : activeAt()! + 1}
                    total={mergedFind().entries.length}
                    status={findStatus()}
                    onRetry={retryFind}
                    onQuery={(query) => {
                      takeViewport("find");
                      if (query.trim() !== "") {
                        cancelPendingSendIntent();
                        cancelAutoScroll({ releaseTracker: true });
                      }
                      const local = query.trim() === "" ? [] : computeLocalMatches(query);
                      findNav.set(createFindNavState(local[0]));
                      finding.set({ query, seq: nextRevealSeq() });
                      const first = local[0];
                      if (first !== undefined) {
                        list?.scrollToIndex({ index: first.rowIndex, animated: false, viewPosition: 0.5 });
                      }
                    }}
                    onStep={go}
                    onClose={() => closeFind()}
                  />
                )}
              </If>
              <HistoryScrollbar
                metrics={scrollbar.metrics}
                onDragStart={scrollbar.start}
                onDrag={scrollbar.move}
                onDragEnd={scrollbar.release}
                onCancel={scrollbar.cancelDrag}
              >
                <List
                  ref={(node) => {
                    const instanceChanged = node !== list;
                    const mounted = node !== undefined && instanceChanged;
                    if (instanceChanged) scrollTracker.resetGeometry();
                    list = node;
                    const ready = node !== undefined;
                    if (ready !== untracked(listReady)) listReady.set(ready);
                    if (mounted && mountPlan.initialScrollAtEnd && !untracked(detached) && !untracked(usingScrollbar)) {
                      clearScrollTimers();
                      if (untracked(endFailed)) endFailed.set(false);
                      if (!restored) {
                        restored = true;
                        readingAnchor = null;
                        readingOffsetY = null;
                        away.set(false);
                        far.set(false);
                        persistReadingPosition();
                      }
                      if (untracked(active)) {
                        scrollTracker.expectEnd();
                        armSettleTimer();
                      }
                    }
                  }}
                  each={rows()}
                  scrollbar={!scrollbar.enabled()}
                  keyExtractor={(row) => row.key}
                  estimatedItemSize={200}
                  class="flex-1"
                  contentClass="py-4"
                  initialScrollAtEnd={mountPlan.initialScrollAtEnd}
                  initialScrollIndex={mountPlan.initialScrollIndex}
                  smoothWheel
                  maintainVisibleContentPosition={
                    anchorOwnsScroll(turnAnchor()) || paging.spacer() > 0
                      ? undefined
                      : detached() || away()
                        ? { animated: !reduceMotion() }
                        : {
                            autoscrollToBottomThreshold: FOLLOW_WITHIN,
                            // Remounting existing cards can add an entire viewport as they
                            // measure. Only animate new output in an active turn.
                            animated: atWork() && settleTimer() === null && !reduceMotion(),
                          }
                  }
                  scrollEventThrottle={HISTORY_SCROLL_INTERVAL}
                  onLayout={({ bounds }) => {
                    if (!untracked(active)) return;
                    lastViewportHeight = bounds.size.height;
                    updateGeometry();
                    const { shouldArmSettleCheck } = scrollTracker.setViewportHeight(bounds.size.height);
                    if (shouldArmSettleCheck) ensureSettleTimer();
                    requestAnchorGeometry();
                  }}
                  onWheel={(e) => {
                    if (!untracked(active)) return;
                    const dy = e.delta.y;
                    const dx = e.delta.x;
                    if (!(Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 0)) return;
                    browseHistory(dy < 0 ? "older" : "newer");
                  }}
                  onKeyDown={(e) => {
                    if (e.defaultPrevented) return;
                    if (["PageUp", "ArrowUp", "Home"].includes(e.key)) browseHistory("older", { discrete: true });
                    if (["PageDown", "ArrowDown", "End"].includes(e.key)) browseHistory("newer", { discrete: true });
                  }}
                  onScroll={onScroll}
                  onContentSizeChange={(e) => {
                    if (!untracked(active)) return;
                    const prevH = lastContentHeight;
                    lastContentHeight = e.size.height;
                    updateGeometry();
                    const anchorState = untracked(turnAnchor);
                    if (anchorState.phase === "anchored" || anchorState.phase === "holding") {
                      const contentDelta = e.size.height - prevH;
                      const expectedFooterDelta = pendingFooterDelta;
                      pendingFooterDelta = 0;
                      if (Math.abs(contentDelta - expectedFooterDelta) > 1.5) {
                        requestAnchorGeometry();
                      }
                      return;
                    }
                    pendingFooterDelta = 0;
                    const { shouldArmSettleCheck } = scrollTracker.onContentSizeChange(e.size.height);
                    if (shouldArmSettleCheck) ensureSettleTimer();
                  }}
                  onScrollDragStart={({ offset }) => {
                    // macOS can report MayBegin without movement. Wait for a delta before taking over.
                    draggingHistory.set(true);
                    dragY = offset.y;
                    dragMoved = false;
                  }}
                  onScrollDragEnd={({ offset }) => {
                    // A quick drag may end before the first throttled onScroll arrives.
                    if (untracked(active) && restored) {
                      trackNativeDrag(offset.y);
                      lastScrollY = offset.y;
                      updateGeometry();
                    }
                    draggingHistory.set(false);
                    scrollTracker.userScrollEnd();
                    if (untracked(active) && (untracked(away) || untracked(detached))) captureReadingAnchor(true);
                  }}
                  onScrollEnd={(e) => {
                    if (!untracked(active) || !restored) {
                      scrollTracker.userScrollEnd();
                      return;
                    }
                    lastScrollY = e.offset.y;
                    updateGeometry();
                    if (anchorSuppressesAway(untracked(turnAnchor))) {
                      scrollTracker.userScrollEnd();
                      return;
                    }
                    handleSettleDecision(scrollTracker.onScrollEnd(e.offset.y, Date.now()), true);
                  }}
                  onPrefetch={onPrefetch}
                  onLoadMoreAtStart={paging.schedule}
                  onLoadMore={paging.schedule}
                  onViewableItemsChange={({ viewableItems }) => paging.visible(viewableItems)}
                  empty={
                    <If
                      when={
                        !state()?.hasMore &&
                        !detached() &&
                        orchestration().threads.get(props.threadId)?.origin === "side"
                      }
                    >
                      <Hint text={t("messageList.sideEmptyHint")} class="px-6 py-8 text-center" />
                    </If>
                  }
                  header={<OlderStatus load={load} onRetry={retryOlder} />}
                  footer={
                    <View>
                      <NewerStatus load={load} onRetry={retryNewer} />
                      <View
                        ref={(node) => {
                          anchorFooterRef = node;
                        }}
                        style={{ height: Math.max(turnAnchor().footerHeight, paging.spacer()), pointerEvents: "none" }}
                      />
                    </View>
                  }
                >
                  {(row) => {
                    const revealTarget = () => {
                      const rowKey = row().key;
                      const loc = locatedEpisodeTarget();
                      if (loc?.rowKey === rowKey) return loc.target;
                      const found = foundFoldTarget();
                      if (found?.rowKey === rowKey) return found.target;
                      return null;
                    };
                    const highlightedTaskId = () => {
                      const loc = locatedDelegation();
                      return loc?.rowKey === row().key ? loc.taskId : null;
                    };
                    const rowSearchQuery = () => {
                      const q = activeFindQuery();
                      return q !== null && matchedLocalKeys().has(row().key) ? q : null;
                    };
                    return (
                      <HistoryDetails.Provider value={details}>
                        <ConversationRowHost
                          threadId={props.threadId}
                          row={row()}
                          found={row().key === foundKey() || row().key === highlighted()}
                          searchQuery={rowSearchQuery()}
                          revealTarget={revealTarget()}
                          highlightedTaskId={highlightedTaskId()}
                          livePresentation={livePresentation}
                        />
                      </HistoryDetails.Provider>
                    );
                  }}
                </List>
              </HistoryScrollbar>
              <BackToEnd shown={showBack()} fresh={fresh()} onPress={jumpToEnd} />
            </>
          );
        }}
      </If>
    </View>
  );
}

/** Where going to a message ⌘K found stands, while it is under way or when it could not get there. */
function MessageLocateStatus(props: { threadId: string }) {
  const here = () => {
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

type FindRemoteStatus =
  | { state: "searching" }
  | { state: "jumping" }
  | { state: "query_too_long" }
  | { state: "remote_failed"; error: string }
  | { state: "jump_failed"; direction: HistoryDirection; error: string }
  | { state: "ready"; hasMore: boolean };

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
  status: FindRemoteStatus;
  onRetry: () => void;
  onQuery: (query: string) => void;
  onStep: (step: 1 | -1) => void;
  onClose: () => void;
}) {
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
  const isError = () => props.status.state === "remote_failed" || props.status.state === "jump_failed";
  const statusTooltip = () => {
    if (props.status.state === "jump_failed") {
      return t(props.status.direction === "newer" ? "messageList.newerLoadFailed" : "messageList.olderLoadFailed", {
        error: props.status.error,
      });
    }
    if (props.status.state === "remote_failed") {
      return t("messageList.remoteSearchFailed", { error: props.status.error });
    }
    if (props.status.state === "query_too_long") {
      return t("messageList.findQueryTooLong", { max: THREAD_SEARCH_QUERY_MAX });
    }
    return null;
  };
  const counterText = () => {
    if (props.query.trim() === "") return "";
    if (props.status.state === "jumping") return t("messageList.searching");
    if (props.total > 0) {
      const plus =
        props.status.state === "searching" ||
        props.status.state === "remote_failed" ||
        props.status.state === "query_too_long" ||
        (props.status.state === "ready" && props.status.hasMore)
          ? "+"
          : "";
      return `${props.position ?? 0}/${props.total}${plus}`;
    }
    if (props.status.state === "searching") return t("messageList.searching");
    if (props.status.state === "jump_failed") return t("messageList.loadFailed");
    if (props.status.state === "remote_failed") return t("messageList.searchFailed");
    return t("messageList.noResults");
  };
  return (
    <View class="absolute right-6 top-2 z-10 max-w-[420px] gap-1 rounded-lg corner-squircle border border-border bg-popover px-2 py-1 shadow-md">
      <View class="flex-row items-center gap-1">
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
          class={`w-14 text-center ${uiText("xs")} tabular-nums ${isError() ? "text-destructive" : "text-faint"}`}
          tooltip={(() => {
            const tip = statusTooltip();
            return tip ? <TooltipText text={tip} /> : undefined;
          })()}
        >
          {counterText()}
        </Text>
        <If when={isError() && props.query.trim() !== ""}>
          <Button label={t("common.retry")} variant="ghost" onPress={props.onRetry} />
        </If>
        <Button label={t("messageList.nextMatch")} variant="ghost" onPress={() => props.onStep(1)} />
        <IconButton icon="close" label={t("messageList.closeFind")} size="sm" onPress={props.onClose} />
      </View>
      <If when={props.status.state === "query_too_long"}>
        <View class="flex-row items-center gap-1.5 border-t border-border/70 px-1.5 pb-0.5 pt-1">
          <Icon name="info" size={12} class="shrink-0 text-warning" />
          <Text class={`min-w-0 flex-1 ${uiText("xs")} text-muted-foreground`}>
            {t("messageList.findQueryTooLong", { max: THREAD_SEARCH_QUERY_MAX })}
          </Text>
        </View>
      </If>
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

/** Shown above the oldest loaded row (the list's header). No manual load button in normal browsing. */
function OlderStatus(props: { load: () => ConversationLoad | undefined; onRetry: () => void }) {
  const load = () => {
    const current = props.load();
    return current?.status === "ready" ? current : null;
  };
  // Reserve one fixed row across idle, loading and done so the header cannot push content.
  const hadHistory = signal(false);
  effect(() => {
    if (load()?.state.hasMore) hadHistory.set(true);
  });
  return (
    <If when={hadHistory()}>
      <View class="h-10 flex-row items-center justify-center gap-2 px-4">
        <If when={load()?.loadingOlder}>
          <Text class={`${uiText("xs")} text-faint`}>{t("messageList.loadingOlder")}</Text>
        </If>
        <If when={load()?.olderError != null}>
          <Text class={`min-w-0 shrink line-clamp-2 ${uiText("xs")} text-destructive`}>
            {t("messageList.olderLoadFailed", { error: describeFailure(load()?.olderError) })}
          </Text>
          <Button label={t("common.retry")} variant="ghost" size="sm" onPress={props.onRetry} />
        </If>
      </View>
    </If>
  );
}

/** Shown below the newest loaded row while fetching newer pages or recovering from a newer-page fetch error. */
function NewerStatus(props: { load: () => ConversationLoad | undefined; onRetry: () => void }) {
  const load = () => {
    const current = props.load();
    return current?.status === "ready" ? current : null;
  };
  const visible = () => Boolean(load()?.loadingNewer || load()?.newerError != null);
  return (
    <If when={visible()}>
      <View class="h-10 flex-row items-center justify-center gap-2 px-4">
        <If when={load()?.loadingNewer === true}>
          <Text class={`${uiText("xs")} text-faint`}>{t("messageList.loadingNewer")}</Text>
        </If>
        <If when={load()?.newerError != null}>
          <Text class={`min-w-0 shrink line-clamp-2 ${uiText("xs")} text-destructive`}>
            {t("messageList.newerLoadFailed", { error: describeFailure(load()?.newerError) })}
          </Text>
          <Button label={t("common.retry")} variant="ghost" size="sm" onPress={props.onRetry} />
        </If>
      </View>
    </If>
  );
}
