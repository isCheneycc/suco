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
} from "nsh";
import { Input } from "nsh/base";
import { Button, ErrorState, Hint, Icon, IconButton, TooltipText } from "../../components/index.ts";
import { type ModelSelection, type Task, THREAD_SEARCH_QUERY_MAX } from "@suco/protocol/client";
import { connection, describeFailure } from "../../services/host.ts";
import {
  EPISODE_DELEGATION_PREVIEW_LIMIT,
  findEpisodeMatchKey,
  findRows,
  type FindVisibility,
  orderEpisodeDelegations,
  rowContainsKey,
} from "../../stores/conversation.ts";
import { rowOrdinal } from "../../stores/rowSpecs.ts";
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
import { bindFocusedFindKeys, type Pane, registerPaneList } from "./panes.ts";
import { ConversationRowHost } from "./rowRegistry.tsx";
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
    const seq = nextRevealSeq();
    findNav.set(nextNav);
    finding.set({ query: f.query, seq });
    if (action.kind === "none") {
      pendingRemoteJump.set(null);
      return;
    }
    if (action.kind === "focus_local") {
      pendingRemoteJump.set(null);
      clearDeferredScroll();
      scrollTracker.release();
      list?.scrollToIndex({ index: action.entry.rowIndex, animated: false, viewPosition: 0.5 });
      return;
    }
    if (action.kind === "jump_remote") {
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
            clearDeferredScroll();
            scrollTracker.release();
            list?.scrollToIndex({ index: rowIndex, animated: false, viewPosition: 0.5 });
          }
        }
      }, 0);
    });
  });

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
    clearRemoteJumpScroll();
    pendingRemoteJump.set(null);
    findNav.set(createFindNavState());
    remoteFind.set(resetRemoteFind(untracked(remoteFind)));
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
            remoteFind.set(resetRemoteFind(untracked(remoteFind)));
            pendingRemoteJump.set(null);
            findNav.set(createFindNavState());
            finding.set({ query: "", seq: nextRevealSeq() });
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
      pendingRemoteJump.set({ ...jump, error: null });
      void loadOlder(props.threadId);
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
                clearRemoteJumpScroll();
                pendingRemoteJump.set(null);
                const local = query.trim() === "" ? [] : computeLocalMatches(query);
                findNav.set(createFindNavState(local[0]));
                finding.set({ query, seq: nextRevealSeq() });
                const first = local[0];
                if (first !== undefined) {
                  clearDeferredScroll();
                  scrollTracker.release();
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
          smoothWheel
          maintainVisibleContentPosition={{ autoscrollToBottomThreshold: FOLLOW_WITHIN, animated: !reduceMotion() }}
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
