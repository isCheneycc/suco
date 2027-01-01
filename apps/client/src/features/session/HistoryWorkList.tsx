// Bounded virtualized detail browser for expanded folds backed by `HistoryWorkRun` intervals
// (`EpisodeRow` and `ToolGroup`). Keeps outer steps/checklists/endpoints in place while lazily hydrating
// small interior chunks via `requestThreadHistory` and evicting scrolled-out/hidden bodies under budget.
import type { Item } from "@suco/protocol/client";
import {
  cleanup,
  computed,
  effect,
  type JSX,
  List,
  type ListRef,
  type ScrollEvent,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
  windowSize,
} from "nsh";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { episodeBodyMaxHeight, type EpisodeFollowState, nextEpisodeFollowState } from "../../stores/episodes.ts";
import type { HistoryWorkChunkState } from "../../stores/historyWorkDetails.ts";
import {
  type EpisodeWorkOuterEntry,
  estimateChunkHeight,
  estimateWorkListHeight,
  findWorkRevealIndex,
  HISTORY_WORK_CHUNK_SIZE,
  type HistoryWorkChunkDescriptor,
  type HistoryWorkRow,
  type ToolGroupItemRow,
} from "../../stores/historyWorkRows.ts";
import { isToggled, rememberWorkPosition, workPosition } from "./expanded.ts";
import { useHistoryDetails } from "./historyDetails.ts";
import { historyWheel } from "./historyPaging.ts";
import { Reasoning, ToolCallRow } from "./Message.tsx";
import { HistoryDetailError, needsDeferredOutput } from "./ToolOutput.tsx";

export interface HistoryWorkRevealTarget {
  readonly key: string;
  readonly seq: number;
}

export interface HistoryWorkOuterHelpers {
  readonly registerRevealEl: (key: string, node: ViewRef) => void;
  readonly unregisterRevealEl: (key: string, node: ViewRef) => void;
}

/** Binds a `ViewRef` to a reactive reveal key so virtual list cell recycling always updates its registration cleanly. */
export function trackRevealEl(
  key: () => string | null,
  register?: (key: string, node: ViewRef) => void,
  unregister?: (key: string, node: ViewRef) => void,
): (node: ViewRef | undefined) => void {
  let el: ViewRef | undefined;
  let registeredKey: string | null = null;
  const sync = (nextKey: string | null, node: ViewRef | undefined) => {
    if (registeredKey !== null && el !== undefined && (registeredKey !== nextKey || el !== node)) {
      unregister?.(registeredKey, el);
      registeredKey = null;
    }
    el = node;
    if (nextKey !== null && node !== undefined && registeredKey !== nextKey) {
      registeredKey = nextKey;
      register?.(nextKey, node);
    }
  };
  effect(() => sync(key(), el));
  cleanup(() => sync(null, undefined));
  return (node) => sync(untracked(key), node);
}

const REVEAL_TOLERANCE_PT = 1;

function computeRevealViewOffset(
  listTop: number,
  viewportHeight: number,
  rowTop: number,
  targetTop: number,
  targetHeight: number,
): number | null {
  if (
    !Number.isFinite(listTop) ||
    !Number.isFinite(viewportHeight) ||
    !Number.isFinite(rowTop) ||
    !Number.isFinite(targetTop) ||
    !Number.isFinite(targetHeight) ||
    viewportHeight <= 0
  ) {
    return null;
  }
  const targetTopInViewport = targetTop - listTop;
  const targetBottomInViewport = targetTopInViewport + targetHeight;
  const targetTopInRow = targetTop - rowTop;

  if (targetHeight <= viewportHeight) {
    if (targetTopInViewport >= -REVEAL_TOLERANCE_PT && targetBottomInViewport <= viewportHeight + REVEAL_TOLERANCE_PT) {
      return null;
    }
    return (viewportHeight - targetHeight) / 2 - targetTopInRow;
  }

  // Ultra-tall target (taller than viewport): ensure header and output start stay visible near the top.
  const maxTopAllowance = Math.min(32, viewportHeight * 0.25);
  if (targetTopInViewport >= -REVEAL_TOLERANCE_PT && targetTopInViewport <= maxTopAllowance) {
    return null;
  }
  return -targetTopInRow;
}

interface PendingReveal {
  readonly target: HistoryWorkRevealTarget;
  readonly rowKey: string;
  readonly index: number;
  readonly token: number;
  scrolledToRow: boolean;
  measuring: boolean;
}

const asToolCall = (item: Item): Extract<Item, { kind: "tool_call" }> | null =>
  item.kind === "tool_call" ? item : null;

const asReasoning = (item: Item): Extract<Item, { kind: "reasoning" }> | null =>
  item.kind === "reasoning" ? item : null;

function HistoryWorkChunkCell(props: {
  chunk: HistoryWorkChunkDescriptor;
  compact: boolean;
  active: () => boolean;
  state: () => HistoryWorkChunkState;
  onMount: (chunk: HistoryWorkChunkDescriptor) => void;
  onUnmount: (key: string) => void;
  onRetry: (key: string) => void;
  registerRevealEl: (key: string, node: ViewRef) => void;
  unregisterRevealEl: (key: string, node: ViewRef) => void;
}) {
  let mountedKey: string | null = null;
  const release = () => {
    if (mountedKey !== null) {
      props.onUnmount(mountedKey);
      mountedKey = null;
    }
  };
  effect(() => {
    const chunk = props.active() ? props.chunk : null;
    const nextKey = chunk?.key ?? null;
    if (nextKey === mountedKey) return;
    release();
    if (chunk !== null) {
      mountedKey = chunk.key;
      props.onMount(chunk);
    }
  });
  cleanup(release);

  const readyState = () => {
    const s = props.state();
    return s.status === "ready" ? s : null;
  };
  const errorState = () => {
    const s = props.state();
    return s.status === "error" ? s : null;
  };

  return (
    <If
      when={readyState()}
      else={
        <If
          when={errorState()}
          else={
            <View
              class="justify-center px-1.5 py-2"
              style={{ minHeight: estimateChunkHeight(props.chunk.count, props.compact) }}
            >
              <Text class={`${uiText("xs")} text-faint`}>{t("common.loading")}</Text>
            </View>
          }
        >
          {(failed) => (
            <HistoryDetailError
              error={failed().error}
              forbidden={failed().forbidden}
              onRetry={() => props.onRetry(props.chunk.key)}
            />
          )}
        </If>
      }
    >
      {(ready) => (
        <View class="gap-1.5">
          <Each of={ready().items} key={(item) => item.id}>
            {(item) => (
              <View ref={trackRevealEl(() => item().id, props.registerRevealEl, props.unregisterRevealEl)}>
                <If
                  when={asToolCall(item())}
                  else={
                    <If when={asReasoning(item())}>
                      {(reasoning) => (
                        <Reasoning
                          compact={props.compact}
                          id={reasoning().id}
                          text={reasoning().text}
                          streaming={false}
                          threadId={reasoning().threadId}
                        />
                      )}
                    </If>
                  }
                >
                  {(tool) => <ToolCallRow compact={props.compact} item={tool()} liveOutput={null} />}
                </If>
              </View>
            )}
          </Each>
        </View>
      )}
    </If>
  );
}

/**
 * Shared virtualized list body for long compacted folds in `EpisodeRow` and `ToolGroup`.
 * Must be key-isolated by the owning fold id so outer `MessageList` cell recycling never leaks scroll state.
 */
export function HistoryWorkList<TOuter extends EpisodeWorkOuterEntry | ToolGroupItemRow>(props: {
  threadId: string;
  foldKey: string;
  rows: readonly HistoryWorkRow<TOuter>[];
  compact?: boolean;
  live?: boolean;
  revealTarget?: HistoryWorkRevealTarget | null;
  isFoldOpen?: () => boolean;
  renderOuter: (entry: () => TOuter, helpers: HistoryWorkOuterHelpers) => JSX.Element;
}) {
  const active = contentVisible();
  const compact = () => props.compact === true;
  const threadId = untracked(() => props.threadId);
  const foldKey = untracked(() => props.foldKey);
  const { store, version, getWorkChunkItems } = useHistoryDetails();
  const observeWheel = historyWheel();

  let lastSyncedRows = untracked(() => props.rows);
  untracked(() => store.syncRows(lastSyncedRows, foldKey));
  effect(() => {
    const nextRows = props.rows;
    if (nextRows === lastSyncedRows) return;
    lastSyncedRows = nextRows;
    store.syncRows(nextRows, foldKey);
  });

  let list: ListRef | undefined;
  const listReady = signal(false);
  let disposed = false;
  let follow: EpisodeFollowState = { pinned: untracked(() => props.live === true), lastOffsetY: 0 };
  let revealedSeq = -1;
  let revealToken = 0;
  let pendingReveal: PendingReveal | null = null;
  const rowEls = new Map<string, ViewRef>();
  const revealEls = new Map<string, ViewRef>();
  const restoring = signal<{ rowKey: string; offset: number } | null>(null);

  const cancelReveal = (markCurrentSeen: boolean) => {
    revealToken++;
    pendingReveal = null;
    if (markCurrentSeen) {
      restoring.set(null);
      const currentTarget = untracked(() => props.revealTarget ?? null);
      if (currentTarget) revealedSeq = currentTarget.seq;
    }
  };

  cleanup(() => {
    disposed = true;
    cancelReveal(false);
    const dropLoaded = props.isFoldOpen ? !untracked(props.isFoldOpen) : false;
    store.releaseFold(foldKey, dropLoaded);
  });

  const savedPosition = () => {
    if (props.live || props.revealTarget) return null;
    const saved = workPosition(foldKey);
    if (!saved) return null;
    const index = props.rows.findIndex((row) => row.key === saved.rowKey);
    return index < 0 ? null : { index, rowKey: saved.rowKey, offset: saved.offset };
  };
  const initialPosition = untracked(savedPosition);
  let measureSeq = 0;
  effect(() => {
    if (!active()) cancelReveal(false);
  });
  effect(() => {
    if (!active() || !listReady()) return;
    const position = untracked(savedPosition);
    if (position) {
      // A saved offset inside expanded output may span several placeholder rows.
      // Mount the original chunk first, without scrolling past its loading cell.
      const waitForChunk = position.offset > 0 && untracked(() => props.rows[position.index]?.kind === "chunk");
      if (waitForChunk) restoring.set(position);
      list?.scrollToIndex({ index: position.index, viewOffset: waitForChunk ? 0 : -position.offset, animated: false });
    }
    cleanup(() => {
      measureSeq++;
      restoring.set(null);
    });
  });

  effect(() => {
    const position = restoring();
    if (!position) return;
    const index = props.rows.findIndex((row) => row.key === position.rowKey);
    if (index < 0 || props.revealTarget || props.live || !active()) {
      restoring.set(null);
      return;
    }
    version();
    const state = store.getChunkState(position.rowKey);
    if (state.status === "idle" || state.status === "loading") return;
    if (state.status === "ready") {
      for (const item of state.items) {
        if (item.kind !== "tool_call" || !needsDeferredOutput(item, null) || !isToggled(`tool:${item.id}`)) continue;
        const output = store.getOutputState(item.id);
        if (output.status === "idle" || output.status === "loading") return;
        if (output.status === "error") {
          restoring.set(null);
          return;
        }
      }
    }
    // Reflow can shorten the chunk. Keep its start in view if the old offset would skip past it.
    const node = list;
    if (!node) return;
    const row = rowEls.get(position.rowKey);
    if (!row || state.status === "error") {
      restoring.set(null);
      return;
    }
    const finish = (height: number) => {
      if (disposed || untracked(restoring) !== position) return;
      restoring.set(null);
      if (
        position.offset >= height ||
        rowEls.get(position.rowKey) !== row ||
        node !== list ||
        !untracked(active) ||
        untracked(() => props.rows[index]?.key) !== position.rowKey
      )
        return;
      node.scrollToIndex({ index, viewOffset: -position.offset, animated: false });
    };
    void row.measure().then(
      (box) => finish(box?.bounds.size.height ?? 0),
      () => finish(0),
    );
  });

  const tryAlignPendingReveal = () => {
    const pending = pendingReveal;
    if (!pending || pending.measuring || disposed || !untracked(active)) return;
    const listNode = list;
    if (!listNode || !untracked(listReady)) return;
    const rowNode = rowEls.get(pending.rowKey);
    const targetNode = revealEls.get(pending.target.key);
    if (!rowNode || !targetNode) return;

    pending.measuring = true;
    const { target, rowKey, index, token } = pending;
    void Promise.all([listNode.measure(), rowNode.measure(), targetNode.measure()]).then(
      ([listBox, rowBox, targetBox]) => {
        if (pendingReveal === pending) pending.measuring = false;
        if (disposed || token !== revealToken || !untracked(active)) return;
        if (list !== listNode || !untracked(listReady)) return;
        const currentTarget = untracked(() => props.revealTarget ?? null);
        if (!currentTarget || currentTarget.seq !== target.seq || currentTarget.key !== target.key) return;
        const currentRows = untracked(() => props.rows);
        const currentIndex =
          currentRows[index]?.key === rowKey ? index : currentRows.findIndex((row) => row.key === rowKey);
        if (currentIndex < 0) return;
        if (rowEls.get(rowKey) !== rowNode || revealEls.get(target.key) !== targetNode) return;

        if (!listBox || !rowBox || !targetBox) {
          if (!pending.scrolledToRow) {
            pending.scrolledToRow = true;
            listNode.scrollToIndex({ index: currentIndex, viewPosition: 0.5, animated: false });
          }
          return;
        }

        const viewOffset = computeRevealViewOffset(
          listBox.pagePosition.y,
          listBox.bounds.size.height,
          rowBox.pagePosition.y,
          targetBox.pagePosition.y,
          targetBox.bounds.size.height,
        );
        if (viewOffset !== null) {
          listNode.scrollToIndex({ index: currentIndex, viewPosition: 0, viewOffset, animated: false });
        }
        revealedSeq = target.seq;
        if (pendingReveal === pending) pendingReveal = null;
      },
      () => {
        if (pendingReveal === pending) pending.measuring = false;
      },
    );
  };

  const registerRowEl = (key: string, node: ViewRef) => {
    rowEls.set(key, node);
    if (pendingReveal?.rowKey === key) tryAlignPendingReveal();
  };

  const unregisterRowEl = (key: string, node: ViewRef) => {
    if (rowEls.get(key) === node) rowEls.delete(key);
  };

  const helpers: HistoryWorkOuterHelpers = {
    registerRevealEl(key, node) {
      revealEls.set(key, node);
      if (pendingReveal?.target.key === key) tryAlignPendingReveal();
    },
    unregisterRevealEl(key, node) {
      if (revealEls.get(key) === node) revealEls.delete(key);
    },
  };

  effect(() => {
    const ready = listReady();
    const isActive = active();
    const target = props.revealTarget ?? null;
    const rows = props.rows;
    if (!target) {
      cancelReveal(false);
      return;
    }
    if (!ready || !isActive || revealedSeq === target.seq) return;
    const index = findWorkRevealIndex(rows, target.key, getWorkChunkItems);
    if (index < 0) return;
    const rowKey = rows[index]!.key;

    if (
      pendingReveal !== null &&
      pendingReveal.target.seq === target.seq &&
      pendingReveal.target.key === target.key &&
      pendingReveal.rowKey === rowKey &&
      pendingReveal.index === index
    ) {
      tryAlignPendingReveal();
      return;
    }

    const token = ++revealToken;
    follow = { ...follow, pinned: false };
    const hasMountedNodes = rowEls.has(rowKey) && revealEls.has(target.key);
    pendingReveal = {
      target,
      rowKey,
      index,
      token,
      scrolledToRow: !hasMountedNodes,
      measuring: false,
    };
    if (hasMountedNodes) {
      tryAlignPendingReveal();
    } else {
      list?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    }
  });

  const liveLastRowKey = computed(() => (props.live ? (props.rows.at(-1)?.key ?? null) : null));
  effect(() => {
    const ready = listReady();
    const lastKey = liveLastRowKey();
    if (!ready || lastKey === null) return;
    if (untracked(() => props.revealTarget != null) || !follow.pinned) return;
    list?.scrollToEnd({ animated: false });
  });

  const onScroll = (e: ScrollEvent) => {
    if (!list || !untracked(active) || untracked(restoring)) return;
    if (untracked(() => props.live === true)) {
      follow = nextEpisodeFollowState(follow, e.offset.y, e.contentSize.height, e.size.height);
      return;
    }
    const seq = ++measureSeq;
    const rows = untracked(() => props.rows);
    void list.measureScrollPosition().then(
      (pos) => {
        if (!pos || seq !== measureSeq || !untracked(active)) return;
        const rowKey = rows[pos.index]?.key;
        if (!rowKey || rowKey !== untracked(() => props.rows[pos.index]?.key)) return;
        rememberWorkPosition(foldKey, { threadId, rowKey, offset: pos.offset });
      },
      () => {
        // A recycled list may disappear before layout. Keep the last measured position.
      },
    );
  };

  const listHeight = computed(() =>
    estimateWorkListHeight(props.rows, episodeBodyMaxHeight(windowSize().height), compact()),
  );
  const estimatedItemSize = computed(() => estimateChunkHeight(HISTORY_WORK_CHUNK_SIZE, compact()));

  return (
    <List
      ref={(node) => {
        if (list !== node) cancelReveal(false);
        list = node;
        const ready = node !== undefined;
        if (ready !== untracked(listReady)) listReady.set(ready);
      }}
      each={props.rows}
      keyExtractor={(row) => row.key}
      estimatedItemSize={estimatedItemSize()}
      initialScrollIndex={initialPosition?.index}
      initialScrollAtEnd={untracked(() => props.live === true)}
      // NSH routes wheel observations to the nearest listener. Leave native scrolling here and cancel in-flight reveal.
      onWheel={(e) => {
        observeWheel(e);
        if (e.delta.y !== 0) cancelReveal(true);
      }}
      onScrollDragStart={() => cancelReveal(true)}
      onTouchStartCapture={() => restoring.set(null)}
      scrollEventThrottle={50}
      onScroll={onScroll}
      onViewableItemsChange={({ viewableItems }) => {
        if (!untracked(active)) return;
        const chunkKeys: string[] = [];
        for (const token of viewableItems) {
          if (token.item.kind === "chunk") chunkKeys.push(token.item.key);
        }
        store.setViewableChunks(chunkKeys, foldKey);
      }}
      style={{ height: listHeight() }}
      class="-mx-1.5"
      contentClass="gap-1.5 px-1.5"
    >
      {(row) => {
        const asChunk = () => {
          const current = row();
          return current.kind === "chunk" ? current : null;
        };
        const asOuter = () => {
          const current = row();
          return current.kind === "outer" ? current.data : null;
        };
        return (
          <View class="w-full" ref={trackRevealEl(() => row().key, registerRowEl, unregisterRowEl)}>
            <If when={asChunk()} else={<If when={asOuter()}>{(entry) => props.renderOuter(entry, helpers)}</If>}>
              {(chunk) => {
                const state = computed(() => {
                  version();
                  return store.getChunkState(chunk().key);
                });
                return (
                  <HistoryWorkChunkCell
                    chunk={chunk()}
                    compact={compact()}
                    active={active}
                    state={state}
                    onMount={(c) => store.mountChunk(c)}
                    onUnmount={(k) => store.unmountChunk(k)}
                    onRetry={(k) => store.retryChunk(k)}
                    registerRevealEl={helpers.registerRevealEl}
                    unregisterRevealEl={helpers.unregisterRevealEl}
                  />
                );
              }}
            </If>
          </View>
        );
      }}
    </List>
  );
}
