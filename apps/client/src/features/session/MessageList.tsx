import { createHistoryDetails, HistoryDetails } from "./historyDetails.ts";
import { type BrowseOptions, createHistoryPaging, HISTORY_SCROLL_INTERVAL, historyWheel } from "./historyPaging.ts";
import { watchOutputs } from "../resources/outputs.ts";
// The conversation's message stream, oldest first: at its end it follows a reply as it streams; scrolled up
// it keeps what the user reads where it is (rows growing below or loading above never move it) and offers a way back
// to the end. Warm slots keep their native `<List>` mounted while hidden for zero-op switching; older pages load
// unidirectionally as the user scrolls up or jumps via ⌘F / ⌘K.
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
  type WheelEvent,
} from "nsh";
import { Input } from "nsh/base";
import { Button, ErrorState, Hint, Icon, IconButton, isAppForeground, TooltipText } from "../../components/index.ts";
import { type ModelSelection, type ResourceRef, type Task, THREAD_SEARCH_QUERY_MAX } from "@suco/protocol/client";
import { connection, describeFailure } from "../../services/host.ts";
import {
  EPISODE_DELEGATION_PREVIEW_LIMIT,
  findEpisodeMatchKey,
  findRows,
  type FindVisibility,
  hasAssistantContent,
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
  DEFAULT_LIST_ESTIMATED_ITEM_SIZE,
  mainReadingPositions,
  sideFollowEndTracker,
} from "../../stores/readingPosition.ts";
import {
  createMessageRowCache,
  EMPTY_ROW_SNAPSHOT,
  type EndMark,
  endMark,
  type MessageRowSnapshot,
  newMessageSince,
} from "../../stores/messageRows.ts";
import { findRowAfterWindowChange } from "../../stores/historyAnchor.ts";
import { STALLED_HISTORY } from "../../stores/historyLoader.ts";
import { createHistoryReader } from "../../stores/historyReader.ts";
import { type ConversationLoad, onConversationInvalidated } from "../../stores/conversations.ts";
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
  invalidateRemoteFind,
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
import { shownTab } from "../../stores/workbenchState.ts";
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
import { type AssistantMessageItem } from "../../stores/episodes.ts";
import { type MarkdownDocument } from "../../stores/fileLinks.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { threadWorkspacePath } from "../../stores/orchestrationState.ts";
import { cachedReplyDocument } from "../markdown/documentCache.ts";
import { deriveMarkdownImageGroups } from "../markdown/imageGroups.ts";
import { cachedMarkdownDocument, hasCachedMarkdownDocument, markdownExtensionsVersion } from "../markdown/index.ts";
import { invalidateFileMenu } from "../workbench/fileMenu.ts";
import {
  bindFocusedFindKeys,
  cancelPaneSendIntent,
  markPaneSendEvent,
  type Pane,
  registerPaneList,
  type ScrollToEndOptions,
} from "./panes.ts";
import { MINIMAP_ANCHOR_RATIO } from "../../stores/turnMinimap.ts";
import { createPositionReveal, createViewportFollow } from "./viewportFollow.ts";
import { createMinimapViewport } from "./minimapTracking.ts";
import { ConversationRowHost, type LivePresentationHooks } from "./rowRegistry.tsx";
import { sendFlightScope } from "./SendFlightOverlay.tsx";
import { TurnMinimap } from "./TurnMinimap.tsx";
import { shouldShowUserBubbleTail } from "./UserBubble.tsx";
import { activeLocale, t } from "../../platform/i18n.ts";

const EPISODE_LABEL_OPTIONS = {
  modelName: (selection: Pick<ModelSelection, "provider" | "model">) => untracked(() => modelDisplayName(selection)),
};
const EMPTY_RESOURCES: readonly ResourceRef[] = Object.freeze([]);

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

const LIST_BOTTOM_PADDING_PT = 16;
const ANCHOR_POSITION_SETTLE_MS = 340;

interface PendingRemoteJump {
  readonly threadId: string;
  readonly itemId: string;
  readonly ordinal: number;
  readonly query: string;
  readonly seq: number;
  readonly error: unknown | null;
  readonly retryable: boolean;
}

function sameEndMark(a: EndMark, b: EndMark | undefined): boolean {
  return b !== undefined && a.message === b.message && a.row === b.row;
}

function isAnchoredTurnStillLatest(curState: ConversationState | null, anchoredTurnId: string | null): boolean {
  if (!curState || !anchoredTurnId) return false;
  const anchoredTurn = curState.turns.get(anchoredTurnId);
  if (!anchoredTurn) return false;
  for (const turn of curState.turns.values()) {
    if (turn.ordinal > anchoredTurn.ordinal) return false;
  }
  return true;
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
    else if (level === "high") rowCache.trim(4);
  },
});
onConversationInvalidated(({ evicted, trimmed }) => {
  for (const id of evicted) rowCache.forget(id);
  for (const id of trimmed) rowCache.forget(id);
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

  const readingThread = props.threadId;
  const flight = sendFlightScope();
  const cancelFlight = () => flight?.cancelThread(readingThread);
  cleanup(cancelFlight);
  const followEndStore = props.pane === "main" ? mainReadingPositions : sideFollowEndTracker;
  let seenFollowEndSeq = followEndStore.followEndSeq(readingThread);

  const initialLocate = props.pane === "main" ? untracked(locating) : null;
  const initialLocateActive = Boolean(initialLocate?.threadId === readingThread && initialLocate.phase === "loading");

  const locateReveal = createPositionReveal(active);
  const anchorReveal = createPositionReveal(active);
  if (initialLocateActive) locateReveal.hold();

  const reader = createHistoryReader(readingThread, active);
  const load = () => reader.load();
  const details = createHistoryDetails(readingThread, active, load);
  const failure = () => {
    const current = load();
    return current?.status === "failed" ? current : null;
  };
  const state = computed<ConversationState | null>(() => {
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
  const rowCacheKey = `${props.pane}:${readingThread}`;
  // Per-list WeakMap caching UI-derived grouped images on immutable recorded assistant messages so long
  // sessions never re-parse or re-walk historical replies across subsequent row rebuilds.
  const derivedImageCache = new WeakMap<
    AssistantMessageItem,
    {
      readonly workspacePath: string | null | undefined;
      readonly extVersion: number;
      readonly images: readonly ResourceRef[];
    }
  >();
  // Release cached row projections only when this slot is truly unmounted, never when hidden in a warm slot.
  cleanup(() => rowCache.releasePane(rowCacheKey));
  const rowSource = computed<MessageRowSnapshot>((previous) => {
    if (!active()) return previous ?? EMPTY_ROW_SNAPSHOT;
    const current = state();
    if (!current) return EMPTY_ROW_SNAPSHOT;
    // Project a reset snapshot in the same batch as the new motion baseline, before the deferred live flush.
    liveResetVersion();
    liveVersion();
    const o = orchestration();
    const { entries, source } = rowCache.get(current, rowCacheKey);
    const tasks = threadTasks();
    const pending = o.pendingRequests.get(props.threadId);
    const queue = o.queues.get(props.threadId);
    const clearPending = o.threads.get(props.threadId)?.contextClearPending === true;
    const canReadImages = connection.capabilities()?.actions.readImages !== false;
    const workspaces = o.workspaces;
    const fallbackWorkspacePath = threadWorkspacePath(o, props.threadId);
    const extVersion = markdownExtensionsVersion();
    return source(
      [
        current,
        tasks,
        pending,
        queue,
        clearPending,
        activeLocale(),
        canReadImages,
        workspaces,
        fallbackWorkspacePath,
        extVersion,
      ],
      current,
      () => ({
        state: current,
        entries,
        tasks,
        pending: pending ?? [],
        clearPending,
        queue: queue ?? [],
        labelOptions: EPISODE_LABEL_OPTIONS,
        derivedEmbeddedImages: canReadImages
          ? (item) => {
              const workspaceId = current.turns.get(item.turnId)?.workspaceId;
              const workspacePath = workspaceId ? workspaces.get(workspaceId)?.path : fallbackWorkspacePath;
              const cached = derivedImageCache.get(item);
              if (cached && cached.workspacePath === workspacePath && cached.extVersion === extVersion) {
                return cached.images;
              }
              const doc = cachedReplyDocument({ text: item.text, streaming: false });
              const { groups } = deriveMarkdownImageGroups(doc as MarkdownDocument, {
                sourceThreadId: item.threadId,
                threadId: item.threadId,
                turnId: item.turnId,
                workspacePath,
                recordedOnly: item.partialSnapshot === true,
                streaming: false,
                resources: item.resources,
                assetTargets: item.assetTargets,
                failedAssets: item.failedAssets,
                assetBindingTruncated: item.assetBindingTruncated,
              });
              const images =
                groups.length === 0
                  ? EMPTY_RESOURCES
                  : groups.flatMap((group) => group.map((entry) => entry.attachment));
              derivedImageCache.set(item, { workspacePath, extVersion, images });
              return images;
            }
          : undefined,
      }),
      liveItemsOf(props.threadId),
    );
  });
  const rows = () => rowSource().rows;
  const rowEnd = computed(() => {
    const all = rows();
    return { rows: all, end: endMark(all) };
  });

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

  function createLoadUntilDriver<T>() {
    let activeTarget: T | null = null;
    let inFlight = false;
    let token = 0;
    const settled = signal(0);

    const cancel = () => {
      if (!inFlight) return;
      token++;
      inFlight = false;
      activeTarget = null;
      reader.cancelLoadUntil();
    };

    const reset = () => {
      activeTarget = null;
    };

    const isFresh = (target: T) => activeTarget !== target;

    const start = (
      target: T,
      ordinal: number,
      handlers: {
        readonly onCancelled?: () => void;
        readonly onFailed: (failure: { readonly error: unknown; readonly retry: "history" | "older" | null }) => void;
      },
    ) => {
      activeTarget = target;
      inFlight = true;
      const mine = ++token;
      void reader.loadUntil(ordinal).then((result) => {
        if (mine !== token) return;
        inFlight = false;
        if (result === "cancelled") {
          handlers.onCancelled?.();
          return;
        }
        if (result === "limit") {
          handlers.onFailed({ error: STALLED_HISTORY, retry: null });
          return;
        }
        if (result === "failed") {
          const latest = untracked(load);
          if (latest?.status === "failed") {
            handlers.onFailed({
              error: latest.error ?? STALLED_HISTORY,
              retry: latest.forbidden ? null : "history",
            });
          } else {
            const err = latest?.status === "ready" ? latest.olderError : null;
            handlers.onFailed({ error: err ?? STALLED_HISTORY, retry: "older" });
          }
          return;
        }
        settled.set(untracked(settled) + 1);
      });
    };

    return {
      trackSettled: () => settled(),
      isInFlight: () => inFlight,
      isFresh,
      cancel,
      reset,
      start,
    };
  }

  const findLoader = createLoadUntilDriver<PendingRemoteJump>();
  const locateLoader = createLoadUntilDriver<NonNullable<ReturnType<typeof locating>>>();

  const executeFindAction = (
    f: { query: string; seq: number },
    nextNav: FindNavState,
    action: ThreadFindStepAction,
  ) => {
    clearRemoteJumpScroll();
    if (action.kind !== "none") {
      takeViewport("find");
      cancelAutoScroll({ releaseTracker: true });
    }
    const seq = nextRevealSeq();
    findNav.set(nextNav);
    finding.set({ query: f.query, seq });
    if (action.kind === "none") {
      findLoader.cancel();
      pendingRemoteJump.set(null);
      return;
    }
    if (action.kind === "focus_local") {
      findLoader.cancel();
      pendingRemoteJump.set(null);
      navigationList()?.scrollToIndex({ index: action.entry.rowIndex, animated: false, viewPosition: 0.5 });
      return;
    }
    if (action.kind === "jump_remote") {
      findLoader.cancel();
      pendingRemoteJump.set({
        threadId: props.threadId,
        itemId: action.entry.itemId,
        ordinal: action.entry.ordinal,
        query: f.query,
        seq,
        error: null,
        retryable: true,
      });
      return;
    }
    findLoader.cancel();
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

  // Debounced Host `thread.search` for unloaded older history: runs once per query when older history exists
  // and `query.length <= THREAD_SEARCH_QUERY_MAX`, or re-runs after rollback/reconnect invalidation.
  const hasUnloadedHistory = computed(() => {
    const current = state();
    return current !== null && current.hasMore;
  });
  effect(() => {
    if (!active()) return;
    const query = activeFindQuery();
    const hasUnloaded = hasUnloadedHistory();
    if (!query || !hasUnloaded || isRemoteQueryTooLong(query)) {
      untracked(() => {
        if (remoteFind().status !== "idle" || remoteFind().query !== "") {
          remoteFind.set(resetRemoteFind(remoteFind()));
        }
      });
      return;
    }
    const curRemote = remoteFind();
    if (curRemote.query === query && curRemote.hasRequested) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled || !untracked(active)) return;
      const current = untracked(state);
      const currentFinding = untracked(finding);
      if (!current || !currentFinding) return;
      const latestRemote = untracked(remoteFind);
      if (latestRemote.query === currentFinding.query.trim() && latestRemote.hasRequested) return;
      const requestParams = shouldQueryRemoteHistory({
        query: currentFinding.query,
        hasMore: current.hasMore,
        oldestLoadedOrdinal: current.oldestOrdinal,
      });
      if (!requestParams) {
        if (!latestRemote.hasRequested) remoteFind.set(resetRemoteFind(latestRemote));
        return;
      }
      dispatchRemoteSearch(requestParams);
    }, THREAD_FIND_DEBOUNCE_MS);
    cleanup(() => {
      cancelled = true;
      clearTimeout(timer);
    });
  });

  // Resume a saved navigation step once an in-flight remote page settles.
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

  // On-demand loader for an explicitly chosen remote `⌘F` match: extends older history via `reader.loadUntil(ordinal)`,
  // expands its enclosing fold if needed, validates `threadId + query + seq` on async landing, and reconciles
  // the stable key/ordinal cursor.
  effect(() => {
    if (!active()) return;
    findLoader.trackSettled();
    const pending = pendingRemoteJump();
    if (!pending || pending.error !== null) {
      if (!pending) findLoader.cancel();
      findLoader.reset();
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
        findLoader.cancel();
        pendingRemoteJump.set(null);
      });
      return;
    }
    const isFresh = findLoader.isFresh(pending);
    if (isFresh && findLoader.isInFlight()) {
      untracked(findLoader.cancel);
    }
    if (findLoader.isInFlight()) return;
    const currentLoad = load();
    const step = locateStep(currentLoad, pending.ordinal);
    if (step.kind === "wait") return;
    untracked(() => {
      const needsLoad = step.kind === "loadOlder" || (isFresh && step.kind === "failed" && step.retry === "older");
      if (needsLoad) {
        findLoader.start(pending, pending.ordinal, {
          onFailed: ({ error, retry }) => {
            pendingRemoteJump.set({ ...pending, error, retryable: retry !== null });
          },
        });
        return;
      }
      if (step.kind === "failed") {
        pendingRemoteJump.set({ ...pending, error: step.error, retryable: step.retry !== null });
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
        const drag = untracked(historyDrag);
        if (drag === "held" || drag === "awaitingEnd") return;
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
            highlighted.set(targetRowKey);
            if (unhighlight) clearTimeout(unhighlight);
            unhighlight = setTimeout(() => highlighted.set(null), 2000);
          }
          const latestRows = untracked(rows);
          const rowIndex = latestRows.findIndex((r) => r.key === targetRowKey);
          if (rowIndex >= 0) {
            cancelAutoScroll({ releaseTracker: true });
            navigationList()?.scrollToIndex({ index: rowIndex, animated: false, viewPosition: 0.5 });
          }
        }
      }, 0);
    });
  });

  const away = signal(false);
  const far = signal(false);
  const endFailed = signal(false);
  const fresh = signal(false);
  let lastEnd: EndMark | null = null;
  let hiddenRowEnd: ReturnType<typeof rowEnd> | null = null;

  const closeFind = () => {
    const hadFind = untracked(finding) !== null;
    if (!hadFind) return false;
    clearRemoteJumpScroll();
    findLoader.cancel();
    pendingRemoteJump.set(null);
    findNav.set(createFindNavState());
    remoteFind.set(resetRemoteFind(untracked(remoteFind)));
    finding.set(null);
    return true;
  };

  // Away from the end: past `FOLLOW_WITHIN` the list keeps what the user reads where it is instead of following (its
  // `maintainVisibleContentPosition`), and the way back shows; `far` is past `FAR` (where it shows with nothing at work).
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
  let disposed = false;

  const cancelPendingSendIntent = () => {
    cancelFlight();
    cancelPaneSendIntent(props.pane, props.threadId);
  };

  const clearTurnAnchorTimers = () => {
    if (untracked(active) || !anchorOwnsScroll(untracked(turnAnchor))) anchorReveal.release();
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
      navigationList()?.scrollToIndex({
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
    const baseline = untracked(baselineVersion);
    const mayAnimate = follow.takeHandoffMotion();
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
        if (disposed || !untracked(active) || !vp || !ft) return anchorReveal.release();
        const current = untracked(turnAnchor);
        if (current.generation !== gen || (current.phase !== "anchored" && current.phase !== "holding")) return;
        // A snapshot can replace the content without changing the anchor's
        // turn. Re-measure that new baseline before deciding to hand off.
        if (baseline !== untracked(baselineVersion)) return requestAnchorGeometry();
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
              const animate = mayAnimate() && !untracked(reduceMotion);
              scrollTracker.expectEnd();
              armSettleTimer();
              if (decision.overshootPx > 0) {
                navigationList()?.scrollToEnd({
                  animated: animate && decision.overshootPx >= lastViewportHeight * 0.25,
                });
              }
            }
            setTurnAnchorState(completeAnchorHandoff(latest, gen));
            anchorReveal.afterLayout();
          });
          return;
        }
        if (shouldReRun) requestAnchorGeometry();
        else anchorReveal.release();
      },
      () => {
        if (seq !== anchorGeoSeq) return;
        anchorGeoInFlight = false;
        anchorGeoQueued = false;
        anchorReveal.release();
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
  const clearScrollTimers = () => {
    clearDeferredScroll();
    clearSettleTimer();
  };
  const cancelAutoScroll = (options?: { readonly releaseTracker?: boolean }) => {
    clearScrollTimers();
    if (untracked(endFailed)) endFailed.set(false);
    if (options?.releaseTracker) {
      scrollTracker.release();
      resetAnchorState("reading");
    }
  };

  const applyScrollState = (isAway: boolean, isFar: boolean) => {
    if (isAway !== untracked(away)) away.set(isAway);
    if (isFar !== untracked(far)) far.set(isFar);
    if (!isAway && untracked(endFailed)) endFailed.set(false);
  };

  const handleSettleDecision = (decision: SettleDecision) => {
    switch (decision.kind) {
      case "retry_end":
        if (disposed || !untracked(active) || !list) {
          clearSettleTimer();
          return;
        }
        clearDeferredScroll();
        armSettleTimer();
        navigationList()?.scrollToEnd({ animated: false });
        return;
      case "apply":
        clearDeferredScroll();
        clearSettleTimer();
        if (decision.endFailed === true) endFailed.set(true);
        applyScrollState(decision.away, decision.far);
        return;
      case "settled_unchanged":
        clearSettleTimer();
        return;
      case "noop":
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

  const jumpToEnd = (owner: "end" | "resume" = "end") => {
    takeViewport(owner);
    clearScrollTimers();
    resetAnchorState("following");
    seenFollowEndSeq = followEndStore.followEndSeq(readingThread);
    away.set(false);
    far.set(false);
    fresh.set(false);
    endFailed.set(false);
    if (!list) return;
    scrollTracker.expectEnd();
    armSettleTimer();
    navigationList()?.scrollToEnd({ animated: false });
  };

  cleanup(() => {
    disposed = true;
    findLoader.cancel();
    locateLoader.cancel();
    locateReveal.release();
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
      cancelFlight();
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

  const armFlight = (messageId: string, waiting: boolean, topOffset: number | null) => {
    if (!flight || !list || untracked(finding) || untracked(locating)?.threadId === readingThread) return;
    flight.arm(readingThread, messageId, { list, topOffset, waiting });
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
        if (event.payload.message.kind !== "user_message") return;
        const msgId = event.payload.message.id;
        flight?.cancelStartedMessage(readingThread, msgId);
        if (event.payload.message.origin !== "user") return;
        const now = Date.now();
        const matchesIntent = markPaneSendEvent(props.pane, props.threadId, msgId);

        const userBusyReading =
          untracked(away) || untracked(finding) !== null || untracked(locating)?.threadId === props.threadId;
        // Auto-dequeued turns (no active matching send intent) must never hijack a user reading history or searching.
        if (!matchesIntent && userBusyReading) return;

        const reduced = untracked(reduceMotion) || !foreground;
        clearTurnAnchorTimers();
        const started = startTurnAnchor(untracked(turnAnchor), {
          turnId: event.payload.turn.id,
          userMessageId: msgId,
          viewportHeight: lastViewportHeight,
          contentHeight: lastContentHeight,
          reduceMotion: reduced,
        });
        if (matchesIntent) armFlight(msgId, false, started.activated ? started.state.topOffset : null);
        setTurnAnchorState(started.state);
        if (started.activated) {
          takeViewport("send");
          clearScrollTimers();
          scrollTracker.release();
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
      if (event.type === "queue.added" && event.payload.entry.threadId === props.threadId) {
        if (event.payload.entry.origin === "user") armFlight(event.payload.entry.id, true, null);
        return;
      }
      if (
        (event.type === "queue.removed" || event.type === "queue.edited") &&
        event.payload.threadId === props.threadId
      ) {
        flight?.cancelMessage(readingThread, event.payload.entryId);
        return;
      }
      if (event.type === "turn.steered" && event.payload.threadId === props.threadId) {
        if (event.payload.message.kind === "user_message") {
          flight?.cancelStartedMessage(readingThread, event.payload.message.id);
          if (event.payload.message.origin === "user") armFlight(event.payload.message.id, false, null);
        }
        invalidateRemoteFindForMutation(event.payload.message.ordinal, { itemId: event.payload.message.id });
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
        invalidateRemoteFindForMutation(event.payload.fromOrdinal, { dropHitsFrom: true });
        cancelPendingSendIntent();
        resetAnchorState("following");
      }
    }),
  );

  effect(() => {
    if (rows().length > 0 && active()) requestAnchorGeometry();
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
    onAssistantGrowth: (owner) => follow.presented(owner),
    isFollowing: () => active() && isAppForeground() && !away(),
    onEpisodeSettled: () => requestAnchorGeometry(),
  };

  const onScroll = (e: { offset: { y: number }; contentSize: { height: number }; size: { height: number } }) => {
    // Native scrolling can finish in a hidden warm slot. Keep geometry current for reactivation.
    const prevScrollY = lastScrollY;
    lastScrollY = e.offset.y;
    lastContentHeight = e.contentSize.height;
    lastViewportHeight = e.size.height;
    if (!active()) return;
    trackNativeDrag(lastScrollY);
    notifyGeometry();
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
        paging.browse();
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
        applyScrollState(decision.away, decision.far);
      }, STALE_GROWTH_DEFER_MS);
      return;
    }
    if (decision.endFailed === true) endFailed.set(true);
    applyScrollState(decision.away, decision.far);
  };

  const onPrefetch = ({ first, last }: { first: number; last: number }) => {
    if (!untracked(active)) return;
    for (const text of collectPrefetchMarkdown(untracked(rowSource), first, last)) {
      if (!hasCachedMarkdownDocument(text, true)) cachedMarkdownDocument(text, true);
    }
  };

  effect(() => {
    if (!active() || !state()) return;
    const current = rowEnd();
    if (untracked(away) && newMessageSince(current.rows, lastEnd, current.end)) fresh.set(true);
    lastEnd = current.end;
  });
  effect(() => {
    if (!away()) fresh.set(false);
  });

  const atWork = computed(() => {
    if (orchestration().activeTurns.has(props.threadId)) return true;
    const current = state();
    if (current) {
      for (const turn of current.turns.values()) {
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

  // NSH starts both thumb and trackpad gestures with ScrollDragStart. Keep page merges held
  // until a wheel event identifies a trackpad or the user lets go.
  const historyDrag = signal<"held" | "awaitingEnd" | "trackpad" | null>(null);
  function observeHistoryWheel(e: WheelEvent) {
    const drag = untracked(historyDrag);
    if (!drag || drag === "trackpad" || !e.delta.y || Math.abs(e.delta.x) > Math.abs(e.delta.y)) return;
    // A mouse notch at a boundary may leave the thumb grabbed. If it does
    // interrupt the grab, NSH sends ScrollEnd instead of ScrollDragEnd.
    if (e.deltaMode === "lines") {
      historyDrag.set("awaitingEnd");
      return;
    }
    historyDrag.set("trackpad");
    reader.holdPageMerges(false);
  }

  function endHistoryDrag() {
    if (!untracked(historyDrag)) return;
    historyDrag.set(null);
    reader.holdPageMerges(false);
    scrollTracker.userScrollEnd();
  }

  // An explicit native scroll interrupts a held thumb without emitting DragEnd.
  function navigationList() {
    if (untracked(historyDrag)) {
      paging.cancel();
      endHistoryDrag();
    }
    return list;
  }

  let dragStartY = 0;
  let dragY = 0;
  let dragMoved = false;
  function trackNativeDrag(y: number) {
    if (!untracked(historyDrag)) return;
    const delta = y - dragY;
    if (paging.adjusting()) {
      dragY = y;
      return;
    }
    if (Math.abs(delta) <= 1) return;
    dragY = y;
    if (!dragMoved) scrollTracker.userScrollStart();
    if (delta < 0) browseHistory({ discrete: !dragMoved });
    else stopBrowseDown();
    dragMoved = true;
  }

  const historyWindow = () => {
    const content = Math.max(0, lastContentHeight - Math.max(turnAnchor().footerHeight, paging.spacer()));
    return {
      top: lastScrollY,
      viewport: lastViewportHeight,
      content,
    };
  };

  const paging = createHistoryPaging({
    reader,
    active,
    ready: listReady,
    away,
    finding: () => finding() !== null,
    trackQuestions: props.pane === "main",
    load,
    rows,
    list: () => list,
    window: historyWindow,
    navigating: () =>
      pendingRemoteJump()?.error === null ||
      remoteJumpScrollTimer !== undefined ||
      (locating()?.threadId === readingThread && locating()?.phase === "loading") ||
      anchorOwnsScroll(turnAnchor()) ||
      findNav().pendingStep !== null,
    holdingThumb: () => historyDrag() === "held" || historyDrag() === "awaitingEnd",
    restore(index, offset) {
      navigationList()?.scrollToIndex({ index, viewPosition: 0, viewOffset: -offset, animated: false });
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
  });

  const positioning = () => locateReveal.pending() || anchorReveal.pending() || paging.filling();
  const follow = createViewportFollow({
    load,
    rowEnd,
    anchored: () => anchorOwnsScroll(turnAnchor()),
    requestAnchorGeometry,
    spacer: paging.spacer,
    away,
    canAnimate: () =>
      active() &&
      listReady() &&
      isAppForeground() &&
      !reduceMotion() &&
      !historyDrag() &&
      settleTimer() === null &&
      !positioning(),
  });

  // A page can still be shared after the originating view changed its mind. Only the latest
  // explicit operation may move this list. Keep the search results when cancelling a landing.
  function takeViewport(owner: "find" | "locate" | "read" | "end" | "resume" | "send") {
    if (owner === "read" || owner === "locate" || owner === "find") cancelFlight();
    if (owner !== "read") {
      endHistoryDrag();
      // Restoring the live tail on activation must not cancel that same activation’s opening pass.
      if (owner !== "resume") paging.cancel();
      paging.spacer.set(0);
    }
    if (owner !== "locate") locateReveal.release();
    const target = untracked(locating);
    if (
      owner !== "locate" &&
      props.pane === "main" &&
      target?.threadId === readingThread &&
      (owner !== "read" || target.phase === "loading")
    ) {
      locateLoader.cancel();
      dismissLocate();
    }
    if (scroll !== undefined || unhighlight !== null) cancelLocate();
    clearRemoteJumpScroll();
    const jump = untracked(pendingRemoteJump);
    if (jump && (owner !== "read" || jump.error === null)) {
      findLoader.cancel();
      pendingRemoteJump.set(null);
    }
    const nav = untracked(findNav);
    if (nav.pendingStep !== null) findNav.set({ ...nav, pendingStep: null });
  }

  const minimap =
    props.pane === "main"
      ? createMinimapViewport({
          list: () => list,
          scrollWindow: historyWindow,
        })
      : null;
  const notifyGeometry = () => {
    paging.geometry();
    minimap?.invalidate();
  };

  const browseHistory = (options?: BrowseOptions) => {
    if (!untracked(active)) return;
    takeViewport("read");
    cancelPendingSendIntent();
    clearDeferredScroll();
    clearSettleTimer();
    clearTurnAnchorTimers();
    const next = releaseAnchorOnUserScroll(untracked(turnAnchor), currentScrollGeometry());
    if (next !== untracked(turnAnchor)) setTurnAnchorState(next);
    if (untracked(endFailed)) endFailed.set(false);
    scrollTracker.userWheelUp();
    paging.browse(options);
  };
  const stopBrowseDown = () => {
    if (!untracked(active)) return;
    takeViewport("read");
    paging.cancel();
  };
  const retryOlder = () => browseHistory({ explicit: true, discrete: true });

  // ⌘F and Esc reach the find bar through the pane router (`panes.ts`): the side panel's bar is not the main one's.
  // Warm slots stay mounted while hidden: zero-op switch-back preserves exact scroll offset, measured heights, and thumb.
  let findField: InputRef | undefined;
  let opened = false;
  effect(() => {
    if (!active()) {
      cancelFlight();
      endHistoryDrag();
      closeFind();
      if (untracked(locating)?.threadId === props.threadId) {
        locateLoader.cancel();
        locating.set(null);
      }
      locateReveal.release();
      list?.clearSelection();
      clearScrollTimers();
      clearTurnAnchorTimers();
      const curAnchor = untracked(turnAnchor);
      const wasHandoff = curAnchor.phase === "handoff";
      if (curAnchor.phase === "positioning") {
        setTurnAnchorState(completeAnchorPositioning(curAnchor, curAnchor.generation));
      } else if (wasHandoff) {
        setTurnAnchorState(completeAnchorHandoff(curAnchor, curAnchor.generation));
      } else if (curAnchor.phase === "reading" && curAnchor.orphanFooterPendingClear) {
        const geo = currentScrollGeometry();
        if (geo) {
          const reclaimed = tryClearOrphanFooter(curAnchor, geo);
          if (reclaimed !== curAnchor) setTurnAnchorState(reclaimed);
        }
      }
      hiddenRowEnd = opened && !untracked(away) && !wasHandoff ? untracked(rowEnd) : null;
      entranceTracker.reset();
      if (untracked(endFailed)) endFailed.set(false);
      scrollTracker.deactivate();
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
          return resolveSendFollowRequest(untracked(turnAnchor), options.messageId) !== "ignore_stale_send";
        },
        toEnd: (threadId, options?: ScrollToEndOptions) => {
          if (threadId !== props.threadId) return;
          if (options?.reason === "send") {
            const decision = resolveSendFollowRequest(untracked(turnAnchor), options.messageId);
            if (decision === "ignore_stale_send") return;
            if (decision === "absorb_by_anchor") {
              // Consume follow-end sequence without clobbering the active turn anchor animation.
              seenFollowEndSeq = followEndStore.followEndSeq(readingThread);
              away.set(false);
              far.set(false);
              endFailed.set(false);
              return;
            }
          }
          jumpToEnd();
        },
      },
    );
    if (untracked(state) !== null) untracked(refreshLiveBaseline);
    cleanup(() => {
      cancelLocate();
      invalidateFileMenu();
    });
    if (opened) {
      const retained = hiddenRowEnd;
      hiddenRowEnd = null;
      untracked(() => {
        if (locating()?.threadId === props.threadId) {
          seenFollowEndSeq = followEndStore.followEndSeq(readingThread);
          cancelAutoScroll({ releaseTracker: true });
          return;
        }
        if (followEndStore.followEndSeq(readingThread) !== seenFollowEndSeq) {
          jumpToEnd("resume");
          return;
        }
        const curAnchor = turnAnchor();
        if (anchorOwnsScroll(curAnchor)) {
          if (isAnchoredTurnStillLatest(state(), curAnchor.turnId)) {
            // The native slot still has the old offset. Wait for its measured
            // footer before showing a reply that grew while this slot was hidden.
            if (rows() !== retained?.rows) anchorReveal.hold();
            requestAnchorGeometry();
            return;
          }
          resetAnchorState(away() ? "reading" : "following");
        } else if (curAnchor.orphanFooterPendingClear && !isAnchoredTurnStillLatest(state(), curAnchor.turnId)) {
          resetAnchorState(away() ? "reading" : "following");
        }
        if (away() || paging.filling()) return;
        // Hidden while following the end: only catch up if new messages arrived or a turn is actively streaming.
        if (!sameEndMark(rowEnd().end, retained?.end) || atWork()) {
          jumpToEnd("resume");
        }
      });
    }
    opened = true;
  });

  effect(() => {
    if (!active() || props.pane !== "main") return;
    locateLoader.trackSettled();
    const target = locating();
    if (!target || target.threadId !== props.threadId) {
      untracked(() => {
        locateLoader.cancel();
        if (scroll === undefined) locateReveal.release();
      });
      locateLoader.reset();
      return;
    }
    if (target.phase !== "loading") {
      untracked(() => {
        locateLoader.cancel();
        locateReveal.release();
      });
      locateLoader.reset();
      return;
    }
    const isFresh = locateLoader.isFresh(target);
    if (isFresh) {
      untracked(() => {
        locateLoader.cancel();
        takeViewport("locate");
        cancelPendingSendIntent();
        cancelLocate();
        cancelAutoScroll({ releaseTracker: true });
      });
    }
    if (locateLoader.isInFlight()) return;
    const currentLoad = load();
    const step = locateStep(currentLoad, target.ordinal);
    if (step.kind === "wait") return;
    if (step.kind === "show" && !listReady()) return;
    untracked(() => {
      const needsLoad = step.kind === "loadOlder" || (isFresh && step.kind === "failed" && step.retry === "older");
      if (needsLoad) {
        locateLoader.start(target, target.ordinal, {
          onCancelled: locateReveal.release,
          onFailed: ({ error, retry }) => {
            locateReveal.release();
            locating.set({ ...target, phase: "failed", error, retry });
          },
        });
        return;
      }
      if (step.kind === "failed") {
        locateReveal.release();
        locating.set({ ...target, phase: "failed", error: step.error, retry: step.retry });
        return;
      }
      const key = rowKeyOf(target.target);
      const matched = rows().find((r) => rowContainsKey(r, key));
      if (!matched) {
        locateReveal.release();
        locating.set({ ...target, phase: "notFound" });
        return;
      }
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
      const concealed = untracked(locateReveal.pending);
      scroll = setTimeout(() => {
        scroll = undefined;
        const drag = untracked(historyDrag);
        if (!active() || mine !== generation || drag === "held" || drag === "awaitingEnd") {
          locateReveal.release();
          return;
        }
        const latestRows = rows();
        const index = latestRows.findIndex((r) => rowContainsKey(r, key));
        if (index >= 0) {
          cancelAutoScroll({ releaseTracker: true });
          navigationList()?.scrollToIndex({
            index,
            animated: !reduceMotion() && !concealed,
            viewPosition: 0.5,
          });
          if (concealed) locateReveal.afterLayout();
        } else {
          locateReveal.release();
        }
      }, 50);
      locating.set(null);
    });
  });

  const findStatus = (): FindRemoteStatus => {
    const jump = pendingRemoteJump();
    if (jump) {
      return jump.error !== null
        ? { state: "jump_failed", error: describeFailure(jump.error), retryable: jump.retryable }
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
      if (!jump.retryable) return;
      takeViewport("find");
      cancelAutoScroll({ releaseTracker: true });
      findLoader.reset();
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
                : () => {
                    if (retryableLocateIn(props.threadId)) {
                      retryLocate();
                      return;
                    }
                    const jump = untracked(pendingRemoteJump);
                    if (jump !== null && jump.error !== null && jump.retryable) {
                      retryFind();
                      return;
                    }
                    reader.retry();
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
          const mountAtEnd = untracked(() => {
            const currentLocate = locating();
            return !(currentLocate?.threadId === props.threadId && currentLocate.phase === "loading");
          });
          cleanup(() => {
            list = undefined;
            scrollTracker.resetGeometry();
            if (untracked(listReady)) listReady.set(false);
            paging.visible(undefined);
            minimap?.setVisibleRange(null);
            minimap?.invalidate();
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
                        navigationList()?.scrollToIndex({ index: first.rowIndex, animated: false, viewPosition: 0.5 });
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
                  if (instanceChanged) {
                    endHistoryDrag();
                    scrollTracker.resetGeometry();
                  }
                  list = node;
                  if (instanceChanged) minimap?.invalidate();
                  const ready = node !== undefined;
                  if (ready !== untracked(listReady)) listReady.set(ready);
                  if (mounted && mountAtEnd) {
                    paging.beginOpening();
                    clearScrollTimers();
                    if (untracked(endFailed)) endFailed.set(false);
                    if (untracked(active)) {
                      scrollTracker.expectEnd();
                      armSettleTimer();
                    }
                  }
                }}
                each={rows()}
                keyExtractor={(row) => row.key}
                estimatedItemSize={DEFAULT_LIST_ESTIMATED_ITEM_SIZE}
                class="flex-1"
                style={{ opacity: positioning() ? 0 : 1 }}
                contentClass="py-4"
                initialScrollAtEnd={mountAtEnd}
                wheelMomentum
                maintainVisibleContentPosition={follow.maintainPosition()}
                accessibilityActions={[
                  { name: "decrement", label: t("messageList.historyScrollbarPageUpA11y") },
                  { name: "increment", label: t("messageList.historyScrollbarPageDownA11y") },
                ]}
                onAccessibilityAction={({ actionName }) => {
                  if (!untracked(active) || (actionName !== "decrement" && actionName !== "increment")) return;
                  const up = actionName === "decrement";
                  endHistoryDrag();
                  if (up) browseHistory({ discrete: true });
                  else stopBrowseDown();
                  const { top, content, viewport } = historyWindow();
                  const offset = Math.max(0, Math.min(content - viewport, top + (up ? -viewport : viewport)));
                  if (offset !== top) navigationList()?.scrollToOffset({ offset, animated: false });
                }}
                scrollEventThrottle={HISTORY_SCROLL_INTERVAL}
                onLayout={({ bounds }) => {
                  lastViewportHeight = bounds.size.height;
                  minimap?.setSize(bounds.size.width, bounds.size.height);
                  if (!untracked(active)) return;
                  notifyGeometry();
                  const { shouldArmSettleCheck } = scrollTracker.setViewportHeight(bounds.size.height);
                  if (shouldArmSettleCheck) ensureSettleTimer();
                  requestAnchorGeometry();
                }}
                onWheel={(e) => {
                  if (!untracked(active)) return;
                  observeHistoryWheel(e);
                  const dy = e.delta.y;
                  const dx = e.delta.x;
                  if (!(Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 0)) return;
                  if (dy < 0) browseHistory();
                  else stopBrowseDown();
                }}
                onKeyDown={(e) => {
                  if (e.defaultPrevented || e.modifiers.platform || e.modifiers.control || e.modifiers.alt) return;
                  const space = e.key === " ";
                  const up = space ? e.modifiers.shift : ["PageUp", "ArrowUp", "Home"].includes(e.key);
                  const down = !up && (space || ["PageDown", "ArrowDown", "End"].includes(e.key));
                  if (!up && !down) return;
                  // Page and line keys animate to ScrollEnd. Home/End reposition immediately.
                  if (e.key === "Home" || e.key === "End") endHistoryDrag();
                  else if (untracked(historyDrag) === "held") historyDrag.set("awaitingEnd");
                  if (up) browseHistory({ discrete: true });
                  else stopBrowseDown();
                }}
                onScroll={onScroll}
                onContentSizeChange={(e) => {
                  const prevH = lastContentHeight;
                  lastContentHeight = e.size.height;
                  if (!untracked(active)) return;
                  notifyGeometry();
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
                  if (!untracked(active)) return;
                  reader.holdPageMerges(true);
                  historyDrag.set("held");
                  dragStartY = offset.y;
                  dragY = offset.y;
                  dragMoved = false;
                }}
                onScrollDragEnd={({ offset }) => {
                  if (!untracked(historyDrag)) return;
                  // A quick drag may end before the first throttled onScroll arrives or during paging settle.
                  if (untracked(active)) {
                    lastScrollY = offset.y;
                    trackNativeDrag(offset.y);
                    if (!dragMoved && Math.abs(offset.y - dragStartY) > 1) {
                      takeViewport("read");
                    }
                    notifyGeometry();
                  }
                  endHistoryDrag();
                  paging.schedule();
                }}
                onScrollEnd={(e) => {
                  if (untracked(historyDrag) === "held") return;
                  endHistoryDrag();
                  lastScrollY = e.offset.y;
                  if (!untracked(active)) {
                    scrollTracker.userScrollEnd();
                    return;
                  }
                  notifyGeometry();
                  if (anchorSuppressesAway(untracked(turnAnchor))) {
                    scrollTracker.userScrollEnd();
                    return;
                  }
                  handleSettleDecision(scrollTracker.onScrollEnd(e.offset.y, Date.now()));
                }}
                onPrefetch={onPrefetch}
                onLoadMoreAtStart={paging.schedule}
                onViewableItemsChange={({ viewableItems }) => {
                  if (viewableItems.length === 0) {
                    paging.visible(undefined);
                    minimap?.setVisibleRange(null);
                    return;
                  }
                  let first = viewableItems[0]!;
                  let lastIndex = first.index;
                  for (let i = 1; i < viewableItems.length; i++) {
                    const token = viewableItems[i]!;
                    if (token.index < first.index) first = token;
                    if (token.index > lastIndex) lastIndex = token.index;
                  }
                  paging.visible({ key: first.item.key, index: first.index });
                  if (minimap) minimap.setVisibleRange({ first: first.index, last: lastIndex });
                }}
                empty={
                  <If when={!state()?.hasMore && orchestration().threads.get(props.threadId)?.origin === "side"}>
                    <Hint text={t("messageList.sideEmptyHint")} class="px-6 py-8 text-center" />
                  </If>
                }
                header={<OlderStatus load={load} showLoading={paging.showLoading} onRetry={retryOlder} />}
                footer={
                  <View
                    ref={(node) => {
                      anchorFooterRef = node;
                    }}
                    style={{ height: Math.max(turnAnchor().footerHeight, paging.spacer()), pointerEvents: "none" }}
                  />
                }
              >
                {(row, index) => {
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
                  const userBubbleTail = computed(() => shouldShowUserBubbleTail(row(), index(), rows));
                  return (
                    <historyWheel.Provider value={observeHistoryWheel}>
                      <HistoryDetails.Provider value={details}>
                        <ConversationRowHost
                          threadId={props.threadId}
                          flightScope={flight}
                          minimapRows={minimap}
                          row={row()}
                          found={row().key === foundKey() || row().key === highlighted()}
                          searchQuery={rowSearchQuery()}
                          revealTarget={revealTarget()}
                          highlightedTaskId={highlightedTaskId()}
                          userBubbleTail={userBubbleTail()}
                          livePresentation={livePresentation}
                        />
                      </HistoryDetails.Provider>
                    </historyWheel.Provider>
                  );
                }}
              </List>
              <If when={props.pane === "main"}>
                <TurnMinimap
                  active={active}
                  rows={rows}
                  viewport={minimap!}
                  onSelect={(turn) => {
                    takeViewport("read");
                    paging.cancel();
                    paging.spacer.set(0);
                    cancelPendingSendIntent();
                    cancelAutoScroll({ releaseTracker: true });
                    const targetList = navigationList();
                    if (!targetList) return;
                    const latest = untracked(rows);
                    const index =
                      latest[turn.rowIndex]?.key === turn.rowKey
                        ? turn.rowIndex
                        : latest.findIndex((r) => r.key === turn.rowKey);
                    if (index < 0) return;
                    targetList.scrollToIndex({
                      index,
                      animated: !untracked(reduceMotion),
                      viewPosition: MINIMAP_ANCHOR_RATIO,
                    });
                  }}
                />
              </If>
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
  | { state: "jump_failed"; error: string; retryable: boolean }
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
  const canRetry = () =>
    props.status.state === "remote_failed" || (props.status.state === "jump_failed" && props.status.retryable);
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
        <If when={canRetry() && props.query.trim() !== ""}>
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
function OlderStatus(props: {
  load: () => ConversationLoad | undefined;
  showLoading: () => boolean;
  onRetry: () => void;
}) {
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
        <If when={props.showLoading() && load()?.loadingOlder}>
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
