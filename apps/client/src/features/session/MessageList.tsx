import { createHistoryPaging, HISTORY_SCROLL_INTERVAL } from "./historyPaging.ts";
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
  FOLLOW_END_POSITION,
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
  beginHistoryNavigation,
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
import {
  liveItemsOf,
  liveResetVersion,
  onOrchestrationEvent,
  orchestration,
  orchestrationSync,
  watchLive,
} from "../../stores/host.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import {
  activeFindIndex,
  beginRemoteFind,
  completeRemoteFind,
  createFindNavState,
  EMPTY_REMOTE_FIND_STATE,
  failRemoteFind,
  type FindNavState,
  isRemoteQueryTooLong,
  type LocalFindMatch,
  type MergedThreadFindResult,
  mergeThreadFindMatches,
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
};

interface PendingRemoteJump {
  readonly threadId: string;
  readonly itemId: string;
  readonly ordinal: number;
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
  onReset: () => {
    rowCache.clear();
    mainReadingPositions.clear();
    sideFollowEndTracker.clear();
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

/** `pane`: where it shows (the main view, or the side panel); its find bar and keys are its own. */
export function MessageList(props: { threadId: string; pane: Pane }) {
  const active = contentVisible();
  watchOutputs(() => props.threadId);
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
    isEpisodeOpen: isEpisodeExpanded,
    isEpisodeDelegationsOpen: isEpisodeDelegationsExpanded,
    isToolsOpen: isToolsExpanded,
    isToolOpen: (id) => isToggled(`tool:${id}`),
    isCommandGroupOpen: (groupKey) => isToggled(groupKey),
    isReasoningOpen: (id) => isToggled(`reasoning:${id}`),
    isCodeBlockOpen: (key) => isToggled(key),
    isDelegationOpen: isDelegationExpanded,
    isChecklistSnapshotOpen: (turnId) => isToggled(`checklist:${turnId}`),
  };
  const computeLocalMatches = (query: string): LocalFindMatch[] => {
    const all = rows();
    const turns = state()?.turns;
    return findRows(all, query, findVisibility)
      .toReversed()
      .map((rowIndex) => {
        const row = all[rowIndex]!;
        const ordinal = rowOrdinal(row, turns);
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
  const foundEpisodeTarget = computed<{ rowKey: string; target: EpisodeRevealTarget } | null>(() => {
    const f = finding();
    const entry = activeEntry();
    if (!f || !entry || entry.kind !== "local") return null;
    const row = rows()[entry.rowIndex];
    if (!row || row.kind !== "episode") return null;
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
      pendingRemoteJump.set(null);
      return;
    }
    if (action.kind === "focus_local") {
      pendingRemoteJump.set(null);
      list?.scrollToIndex({ index: action.entry.rowIndex, animated: false, viewPosition: 0.5 });
      return;
    }
    if (action.kind === "jump_remote") {
      beginHistoryNavigation(props.threadId, action.entry.ordinal);
      recordConversationTrimBaseline(props.threadId, untracked(state)?.oldestOrdinal ?? null);
      pendingRemoteJump.set({
        threadId: props.threadId,
        itemId: action.entry.itemId,
        ordinal: action.entry.ordinal,
        query: f.query,
        seq,
        error: null,
      });
      return;
    }
    // M9: at tail of current remote page while more pages exist -> fetch next page without wrapping modulo.
    pendingRemoteJump.set(null);
    const current = untracked(state);
    if (!current) {
      findNav.set({ ...nextNav, pendingStep: null });
      return;
    }
    const nextParams = nextRemotePageParams({
      remote: untracked(remoteFind),
      query: f.query,
      hasMoreHistory: current.hasMore,
      oldestLoadedOrdinal: current.oldestOrdinal,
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

  // Debounced initial Host `thread.search` for unloaded older history: runs once per query when `hasMore` is true
  // and `query.length <= THREAD_SEARCH_QUERY_MAX` (S3), discarding stale responses via monotonic sequence tracking.
  const hasMoreHistory = computed(() => state()?.hasMore === true);
  effect(() => {
    if (!active()) return;
    const query = activeFindQuery();
    const hasMore = hasMoreHistory();
    if (!query || !hasMore || isRemoteQueryTooLong(query)) {
      untracked(() => {
        if (remoteFind().status !== "idle" || remoteFind().query !== "") {
          remoteFind.set(resetRemoteFind(remoteFind()));
        }
      });
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled || !untracked(active)) return;
      const current = untracked(state);
      const currentFinding = untracked(finding);
      if (!current || !currentFinding) return;
      const requestParams = shouldQueryRemoteHistory({
        query: currentFinding.query,
        hasMore: current.hasMore,
        oldestLoadedOrdinal: current.oldestOrdinal,
      });
      if (!requestParams) {
        remoteFind.set(resetRemoteFind(untracked(remoteFind)));
        return;
      }
      // Avoid duplicating an initial request already dispatched immediately by a user `go()` step.
      const curRemote = untracked(remoteFind);
      if (curRemote.query === requestParams.query && curRemote.hasRequested) return;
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

  // On-demand loader for an explicitly chosen remote `⌘F` match: fetches only up to `pending.ordinal`,
  // expands its enclosing fold if needed, validates `threadId + query + seq` on async landing, and reconciles
  // the stable key/ordinal cursor (M8 #1/#2 + M9).
  effect(() => {
    if (!active()) return;
    const pending = pendingRemoteJump();
    if (!pending || pending.error !== null) return;
    const currentFinding = finding();
    if (
      !currentFinding ||
      currentFinding.query !== pending.query ||
      currentFinding.seq !== pending.seq ||
      props.threadId !== pending.threadId
    ) {
      untracked(() => pendingRemoteJump.set(null));
      return;
    }
    const step = locateStep(load(), pending.ordinal);
    if (step.kind === "wait") return;
    untracked(() => {
      if (step.kind === "loadOlder") {
        recordConversationTrimBaseline(props.threadId, untracked(state)?.oldestOrdinal ?? null);
        void loadOlder(props.threadId);
        return;
      }
      if (step.kind === "failed") {
        pendingRemoteJump.set({ ...pending, error: step.error });
        return;
      }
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
          const rowIndex = untracked(rows).findIndex((r) => r.key === targetRowKey);
          if (rowIndex >= 0) {
            cancelAutoScroll({ releaseTracker: true });
            list?.scrollToIndex({ index: rowIndex, animated: false, viewPosition: 0.5 });
          }
        }
      }, 0);
    });
  });

  // Unified lightweight reading position shared across main and side/child message lists.
  // For side panels, owner and tab id are captured before teardown so a late unmount cannot write into another stack.
  const stack = props.pane === "side" ? untracked(workbench) : null;
  const id = stack?.activeTabId;
  const readingThread = props.threadId;
  const followEndStore = props.pane === "main" ? mainReadingPositions : sideFollowEndTracker;
  let seenFollowEndSeq = followEndStore.followEndSeq(readingThread);
  const initialPosition: ReadingPosition =
    props.pane === "main"
      ? mainReadingPositions.get(readingThread)
      : readingPositionFromSaved(id != null ? stack?.positions.get(id) : undefined, readingThread);
  let readingOffsetY: number | null = initialPosition.mode === "reading" ? initialPosition.offsetY : null;
  let readingAnchor: ScrollAnchor | null = initialPosition.mode === "reading" ? initialPosition.anchor : null;

  const initRows = untracked(() => (state() !== null ? rows() : []));
  const initialPlan = resolveInitialListScroll(initialPosition, initRows, initRows.length > 0);
  let restored = !initialPlan.needsRestore;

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

  const currentReadingPosition = (): ReadingPosition => {
    if (!untracked(away)) return FOLLOW_END_POSITION;
    if (readingAnchor === null && readingOffsetY === null) return FOLLOW_END_POSITION;
    return {
      mode: "reading",
      anchor: readingAnchor,
      offsetY: readingOffsetY,
      far: untracked(far),
      fresh: untracked(fresh),
      endMark: end,
    };
  };
  const persistReadingPosition = () => {
    if (!restored) return;
    if (followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq) return;
    if (props.pane === "main") {
      mainReadingPositions.set(readingThread, currentReadingPosition());
    }
  };
  const resolveListMountPlan = () =>
    untracked(() => {
      const position: ReadingPosition = restored ? currentReadingPosition() : initialPosition;
      const currentRows = rows();
      return resolveInitialListScroll(position, currentRows, state() !== null && currentRows.length > 0);
    });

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
    clearRemoteJumpScroll();
    pendingRemoteJump.set(null);
    findNav.set(createFindNavState());
    remoteFind.set(resetRemoteFind(untracked(remoteFind)));
    finding.set(null);
    if (!untracked(away)) {
      flushTrimIfSafe();
    }
    return true;
  };
  effect(() => {
    if (away()) {
      untracked(() => pauseConversationTrim(props.threadId));
    }
  });
  // ⌘F and Esc reach the find bar through the pane router (`panes.ts`): the side panel's bar is not the main one's.
  let findField: InputRef | undefined;
  effect(() => {
    if (!active()) {
      closeFind();
      if (props.pane === "main" && !untracked(away)) untracked(flushTrimIfSafe);
      if (untracked(locating)?.threadId === props.threadId) locating.set(null);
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
            recordConversationTrimBaseline(props.threadId, untracked(state)?.oldestOrdinal ?? null);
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
    if (!list || !restored || !untracked(active) || !untracked(away)) return;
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
        if (disposed || seq !== measureSeq || !untracked(active) || !untracked(away)) return;
        if (!pos || !Number.isFinite(pos.index) || !Number.isFinite(pos.offset)) return;
        const currentRows = untracked(rows);
        const prevRow = snapshotRows[pos.index];
        const curRow = currentRows[pos.index];
        if (!prevRow || !curRow || curRow.key !== prevRow.key) return;
        readingAnchor = { key: curRow.key, offset: pos.offset };
      },
      () => {
        if (seq === measureSeq) measureInFlight = false;
      },
    );
  };

  const applyScrollState = (isAway: boolean, isFar: boolean, offsetY: number, immediateAnchor = false) => {
    if (isAway !== untracked(away)) away.set(isAway);
    if (isFar !== untracked(far)) far.set(isFar);
    if (!isAway && untracked(endFailed)) endFailed.set(false);
    if (restored) {
      const prevOffsetY = readingOffsetY;
      readingOffsetY = isAway ? offsetY : null;
      if (!isAway) {
        invalidateAnchorMeasure();
        readingAnchor = null;
      } else if (reconcileTarget === null) {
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
    takeViewport("end");
    clearScrollTimers();
    resetAnchorState("following");
    restored = true;
    invalidateAnchorMeasure();
    readingAnchor = null;
    readingOffsetY = null;
    seenFollowEndSeq = followEndStore.followEndSeq(readingThread);
    away.set(false);
    far.set(false);
    endFailed.set(false);
    persistReadingPosition();
    if (!list) return;
    scrollTracker.expectEnd();
    armSettleTimer();
    list.scrollToEnd({ animated: false });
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
        if (readingOffsetY === null) jumpToEnd();
        return;
      }
      const snapshotRows = untracked(rows);
      if (!snapshotRows.some((r) => r.key === targetAnchor.key)) {
        reconcileTarget = null;
        if (readingOffsetY === null) jumpToEnd();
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
          const liveIndex = liveRows.findIndex((r) => r.key === targetAnchor.key);
          if (liveIndex < 0) {
            if (readingOffsetY === null) jumpToEnd();
            return;
          }
          readingAnchor = targetAnchor;
          const measuredKey =
            measured !== null && Number.isFinite(measured.index) ? snapshotRows[measured.index]?.key : undefined;
          const aligned =
            measured !== null &&
            measuredKey === targetAnchor.key &&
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
      if (untracked(active) && untracked(state) !== null) refreshLiveBaseline();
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
  cleanup(
    onOrchestrationEvent((event) => {
      if (disposed || !untracked(active)) return;
      if (!isPostReplayLiveEvent(event.sequence, untracked(orchestrationSync), baselineSyncGen)) return;
      const foreground = untracked(isAppForeground);
      if (event.type === "turn.requested" && event.payload.turn.threadId === props.threadId) {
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
      if (event.type === "thread.rolledBack" && event.payload.threadId === props.threadId) {
        cancelPendingSendIntent();
        resetAnchorState("following");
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
  if (stack && id != null) {
    const owner = stack.ownerThreadId;
    const workbenchSnapshot = () => {
      if (followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq || !untracked(away)) {
        return { targetThreadId: readingThread, y: null, anchor: null };
      }
      return {
        targetThreadId: readingThread,
        y: readingOffsetY,
        anchor: readingAnchor,
        far: untracked(far),
        fresh: untracked(fresh),
        endMark: end,
      };
    };
    cleanup(registerWorkbenchReadingSnapshot(owner, id, workbenchSnapshot));
    cleanup(() => {
      if (followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq) return;
      const snap = workbenchSnapshot();
      updateWorkbench(
        (s) =>
          savePosition(s, id, snap.targetThreadId, snap.y, snap.anchor, {
            ...(snap.far !== undefined ? { far: snap.far } : {}),
            ...(snap.fresh !== undefined ? { fresh: snap.fresh } : {}),
            ...(snap.endMark !== undefined ? { endMark: snap.endMark } : {}),
          }),
        owner,
      );
    });
  }
  // Cold-mount reading-position restoration: aligns the saved row anchor (plus one delayed drift check)
  // or falls back to `offsetY` / `jumpToEnd` when history changed. Yields immediately to `locating`.
  effect(() => {
    if (!active() || restored) return;
    if (locating()?.threadId === props.threadId) {
      untracked(() => cancelAutoScroll({ releaseTracker: true }));
      return;
    }
    if (!state() || rows().length === 0 || !listReady() || !list) return;
    clearRestoreTimer();
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      if (disposed || restored || !untracked(active) || !list) return;
      if (untracked(locating)?.threadId === props.threadId) {
        cancelAutoScroll({ releaseTracker: true });
        return;
      }
      const currentRows = untracked(rows);
      if (currentRows.length === 0) return;
      clearDeferredScroll();
      clearSettleTimer();
      clearReconcileTimer();
      if (readingAnchor !== null) {
        const targetAnchor = readingAnchor;
        const targetIndex = currentRows.findIndex((r) => r.key === targetAnchor.key);
        if (targetIndex >= 0) {
          restored = true;
          scrollTracker.release();
          list.scrollToIndex({
            index: targetIndex,
            viewPosition: 0,
            viewOffset: -targetAnchor.offset,
            animated: false,
          });
          scheduleReconcile(60, targetAnchor);
          return;
        }
      }
      if (readingOffsetY !== null) {
        restored = true;
        scrollTracker.release();
        list.scrollToOffset({ offset: readingOffsetY, animated: false });
        return;
      }
      restored = true;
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
    if (untracked(draggingHistory) && Math.abs(lastScrollY - prevScrollY) > 1 && !paging.adjusting()) {
      if (!dragMoved) {
        dragMoved = true;
        scrollTracker.userScrollStart();
      }
      browseHistory(lastScrollY < prevScrollY);
    }
    paging.geometry();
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
        paging.upward();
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
  // Something new came while the user read further up: the way back says so. A new message, reply, request or
  // delegation is new; a reply growing, calls folding into one row and what waits in the queue are not.
  // Older pages loading at the top are not new: only a message that comes after the end there was (`newMessageSince`).
  effect(() => {
    if (!state()) return;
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
  let wasAtWork = false;
  effect(() => {
    const working = atWork();
    if (wasAtWork && !working && untracked(away)) far.set(true);
    wasAtWork = working;
  });
  const showBack = () => (anchorSuppressesAway(turnAnchor()) ? false : atWork() || endFailed() ? away() : far());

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
  let dragMoved = false;
  const paging = createHistoryPaging({
    threadId: readingThread,
    active,
    ready: listReady,
    load,
    rows,
    list: () => list,
    reading: away,
    window: () => ({
      top: lastScrollY,
      viewport: lastViewportHeight,
      content: lastContentHeight - Math.max(turnAnchor().footerHeight, paging.spacer()),
    }),
    navigating: () =>
      pendingRemoteJump()?.error === null ||
      (locating()?.threadId === readingThread && locating()?.phase === "loading") ||
      anchorOwnsScroll(turnAnchor()) ||
      findNav().pendingStep !== null,
    canTrim: () =>
      restored &&
      !finding() &&
      locating()?.threadId !== readingThread &&
      !anchorSuppressesAway(turnAnchor()) &&
      !draggingHistory() &&
      settleTimer() === null,
    settled: () => !scrollTracker.isSettling(),
    restore(index, offset) {
      list?.scrollToIndex({ index, viewPosition: 0, viewOffset: -offset, animated: false });
    },
  });

  // A page can still be shared after the originating view changed its mind. Only the latest
  // explicit operation may move this list. Keep the search results when cancelling a landing.
  function takeViewport(owner: "find" | "locate" | "read" | "end" | "send") {
    if (owner !== "read") {
      paging.cancel();
      paging.spacer.set(0);
    }
    const target = untracked(locating);
    if (
      owner !== "locate" &&
      props.pane === "main" &&
      target?.threadId === readingThread &&
      (owner !== "read" || target.phase === "loading")
    )
      dismissLocate();
    if (scroll !== undefined || unhighlight !== null) cancelLocate();
    clearRemoteJumpScroll();
    const jump = untracked(pendingRemoteJump);
    if (jump && (owner !== "read" || jump.error === null)) pendingRemoteJump.set(null);
    const nav = untracked(findNav);
    if (nav.pendingStep !== null) findNav.set({ ...nav, pendingStep: null });
  }

  const browseHistory = (up: boolean, explicit = false) => {
    if (!untracked(active)) return;
    takeViewport("read");
    clearRestoreTimer();
    clearReconcileTimer();
    invalidateAnchorMeasure();
    restored = true;
    if (!up) {
      paging.cancel();
      return;
    }
    cancelPendingSendIntent();
    pauseConversationTrim(readingThread);
    clearDeferredScroll();
    clearSettleTimer();
    clearTurnAnchorTimers();
    const next = releaseAnchorOnUserScroll(untracked(turnAnchor), currentScrollGeometry());
    if (next !== untracked(turnAnchor)) setTurnAnchorState(next);
    if (untracked(endFailed)) endFailed.set(false);
    scrollTracker.userWheelUp();
    paging.upward(explicit);
  };
  const continueHistory = () => browseHistory(true, true);

  let opened = false;
  effect(() => {
    if (!active()) {
      draggingHistory.set(false);
      if (opened) untracked(persistReadingPosition);
      clearScrollTimers();
      invalidateAnchorMeasure();
      resetAnchorState(untracked(away) ? "reading" : "following");
      entranceTracker.reset();
      if (untracked(endFailed)) endFailed.set(false);
      scrollTracker.deactivate();
      return;
    }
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
        if (away()) {
          clearDeferredScroll();
          clearSettleTimer();
          clearReconcileTimer();
          scrollTracker.release();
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
    const target = locating();
    if (!target || target.phase !== "loading" || target.threadId !== props.threadId) return;
    untracked(() => {
      takeViewport("locate");
      cancelPendingSendIntent();
      cancelLocate();
      cancelAutoScroll({ releaseTracker: true });
    });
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
      const mine = generation;
      scroll = setTimeout(() => {
        if (!active() || mine !== generation) return;
        const index = rows().findIndex((r) => rowContainsKey(r, key));
        if (index >= 0) {
          cancelAutoScroll({ releaseTracker: true });
          list?.scrollToIndex({ index, animated: !reduceMotion(), viewPosition: 0.5 });
        }
      }, 50);
    });
  });
  const findStatus = (): FindRemoteStatus => {
    const jump = pendingRemoteJump();
    if (jump) {
      return jump.error !== null ? { state: "jump_failed", error: describeFailure(jump.error) } : { state: "jumping" };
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
      beginHistoryNavigation(props.threadId, jump.ordinal, true);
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
              <List
                ref={(node) => {
                  const instanceChanged = node !== list;
                  const mounted = node !== undefined && instanceChanged;
                  if (instanceChanged) scrollTracker.resetGeometry();
                  list = node;
                  const ready = node !== undefined;
                  if (ready !== untracked(listReady)) listReady.set(ready);
                  if (mounted && mountPlan.initialScrollAtEnd) {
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
                each={rowSource()}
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
                    : {
                        autoscrollToBottomThreshold: FOLLOW_WITHIN,
                        animated: !reduceMotion(),
                      }
                }
                scrollEventThrottle={HISTORY_SCROLL_INTERVAL}
                onLayout={({ bounds }) => {
                  if (!untracked(active)) return;
                  lastViewportHeight = bounds.size.height;
                  paging.geometry();
                  const { shouldArmSettleCheck } = scrollTracker.setViewportHeight(bounds.size.height);
                  if (shouldArmSettleCheck) ensureSettleTimer();
                  requestAnchorGeometry();
                }}
                onWheel={(e) => {
                  if (!untracked(active)) return;
                  const dy = e.delta.y;
                  const dx = e.delta.x;
                  if (!(Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 0)) return;
                  browseHistory(dy < 0);
                }}
                onKeyDown={(e) => {
                  if (e.defaultPrevented) return;
                  if (["PageUp", "ArrowUp", "Home"].includes(e.key)) browseHistory(true);
                  if (["PageDown", "ArrowDown", "End"].includes(e.key)) browseHistory(false);
                }}
                onScroll={onScroll}
                onContentSizeChange={(e) => {
                  if (!untracked(active)) return;
                  const prevH = lastContentHeight;
                  lastContentHeight = e.size.height;
                  paging.geometry();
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
                onScrollDragStart={() => {
                  // macOS can report MayBegin without movement. Wait for a delta before taking over.
                  draggingHistory.set(true);
                  dragMoved = false;
                }}
                onScrollDragEnd={() => {
                  draggingHistory.set(false);
                  scrollTracker.userScrollEnd();
                  if (untracked(active) && untracked(away)) captureReadingAnchor(true);
                }}
                onScrollEnd={(e) => {
                  if (!untracked(active) || !restored) {
                    scrollTracker.userScrollEnd();
                    return;
                  }
                  lastScrollY = e.offset.y;
                  paging.geometry();
                  if (anchorSuppressesAway(untracked(turnAnchor))) {
                    scrollTracker.userScrollEnd();
                    return;
                  }
                  handleSettleDecision(scrollTracker.onScrollEnd(e.offset.y, Date.now()), true);
                }}
                onPrefetch={onPrefetch}
                onLoadMoreAtStart={paging.schedule}
                onViewableItemsChange={({ viewableItems }) => paging.visible(viewableItems[0])}
                empty={
                  <If when={!state()?.hasMore && orchestration().threads.get(props.threadId)?.origin === "side"}>
                    <Hint text={t("messageList.sideEmptyHint")} class="px-6 py-8 text-center" />
                  </If>
                }
                header={<OlderStatus load={load} paused={paging.paused} onContinue={continueHistory} />}
                footer={
                  <View
                    ref={(node) => {
                      anchorFooterRef = node;
                    }}
                    style={{ height: Math.max(turnAnchor().footerHeight, paging.spacer()), pointerEvents: "none" }}
                  />
                }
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
                  const rowSearchQuery = () => {
                    const q = activeFindQuery();
                    return q !== null && matchedLocalKeys().has(row().key) ? q : null;
                  };
                  return (
                    <ConversationRowHost
                      threadId={props.threadId}
                      row={row()}
                      found={row().key === foundKey() || row().key === highlighted()}
                      searchQuery={rowSearchQuery()}
                      revealTarget={revealTarget()}
                      highlightedTaskId={highlightedTaskId()}
                      livePresentation={livePresentation}
                    />
                  );
                }}
              </List>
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
  | { state: "jump_failed"; error: string }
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
      return t("messageList.olderLoadFailed", { error: props.status.error });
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

/** Shown above the oldest loaded row (the list's header). */
function OlderStatus(props: {
  load: () => ConversationLoad | undefined;
  paused: () => "limit" | "critical" | null;
  onContinue: () => void;
}) {
  const load = () => {
    const current = props.load();
    return current?.status === "ready" ? current : null;
  };
  // Reserve one fixed row across idle, loading, paused and done so the header cannot push content.
  const hadHistory = signal(false);
  effect(() => {
    if (load()?.state.hasMore) hadHistory.set(true);
  });
  return (
    <If when={hadHistory()}>
      <View class="h-10 flex-row items-center justify-center gap-2 px-4">
        <If when={!load()?.state.hasMore}>
          <Text class={`${uiText("xs")} text-faint`}>{t("messageList.historyStart")}</Text>
        </If>
        <If when={load()?.loadingOlder}>
          <Text class={`${uiText("xs")} text-faint`}>{t("messageList.loadingOlder")}</Text>
        </If>
        <If when={load()?.state.hasMore && !load()?.loadingOlder && load()?.olderError === null && props.paused()}>
          <If when={props.paused() === "critical"}>
            <Text class={`${uiText("xs")} text-faint`}>{t("messageList.historyMemoryHint")}</Text>
          </If>
          <Button label={t("messageList.loadOlder")} variant="ghost" size="sm" onPress={props.onContinue} />
        </If>
        <If when={load()?.olderError != null}>
          <Text class={`min-w-0 shrink line-clamp-2 ${uiText("xs")} text-destructive`}>
            {t("messageList.olderLoadFailed", { error: describeFailure(load()?.olderError) })}
          </Text>
          <Button label={t("common.retry")} variant="ghost" size="sm" onPress={props.onContinue} />
        </If>
      </View>
    </If>
  );
}
