// The right panel's "改动" Tab: the project folder's uncommitted files (all, or the
// ones this conversation changed), each opening its diff, parallel edits with other conversations on top, and notes on
// diff lines that go to the agent as one message.
import { computed, effect, List, type ListRef, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { ChangedFile, Thread } from "@suco/protocol/client";
import {
  Button,
  PressSurface,
  Chevron,
  ErrorState,
  Hint,
  HOVER_REVEAL,
  Icon,
  IconButton,
  Tag,
  TooltipText,
} from "../../components/index.ts";
import { openFile } from "../workbench/openFile.ts";
import { type SegmentedItem, WorkbenchSegmentedControl } from "../workbench/WorkbenchSubBar.tsx";
import { draftDestination } from "../../stores/workbench.ts";
import { ownerId } from "../../stores/workbenchState.ts";
import { revealMain, showWorkbenchTab } from "../../layouts/panels.ts";
import { WorkspaceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { describeFailure } from "../../services/host.ts";
import { PatchView } from "./PatchView.tsx";
import {
  CHANGE_STATUS,
  type ChangesScope,
  type ConflictGroup,
  effectiveChangesScope,
  fileTouchers,
  otherTouchers,
  overlapEntries,
  type OverlapEntry,
  scopeFiles,
  threadConflicts,
} from "../../stores/changes.ts";
import { touchMapLru, touchSetLru } from "../../stores/boundedCache.ts";
import { restoreNotes, clearNotes, type DiffNote, notesMarkdown, notesOf } from "../../stores/diffNotes.ts";
import { orchestration } from "../../stores/host.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { rowDensity } from "../../stores/ui.ts";
import { showToast } from "../../stores/toast.ts";
import { insertInComposer } from "../../stores/composerPort.ts";
import { sendMessage } from "../session/actions.ts";
import { untitledSession } from "../../stores/sidebarModel.ts";
import {
  captureChanges,
  changesOf,
  changesScopeOf,
  noteState,
  refreshChanges,
  setChangesScope,
  watchChanges,
} from "./data.ts";
import { OverlapSessions } from "./ConflictNotice.tsx";

const TONE_CLASS = {
  neutral: "text-muted-foreground",
  success: "text-success",
  danger: "text-destructive",
  warning: "text-warning",
};

const titleOf = (threadId: string) => orchestration().threads.get(threadId)?.title || untitledSession();
const formatSessions = (list: readonly { threadId: string }[]) =>
  list.map((item) => t("changes.quotedTitle", { title: titleOf(item.threadId) })).join(t("changes.listSeparator"));

const OPEN_FILES_MAX_THREADS = 64;
const OPEN_FILES_MAX_PATHS_PER_THREAD = 128;

// Kept while the panel shows other conversations or Tabs (going there and back keeps what was open).
const openFiles = signal<ReadonlyMap<string, ReadonlySet<string>>>(new Map());

const isOpen = (threadId: string, path: string) => openFiles().get(threadId)?.has(path) ?? false;
function toggleFile(threadId: string, path: string) {
  const current = untracked(openFiles);
  const nextPaths = new Set(current.get(threadId) ?? []);
  const nextMap = new Map(current);
  if (nextPaths.delete(path)) {
    if (nextPaths.size === 0) {
      nextMap.delete(threadId);
    } else {
      touchMapLru(nextMap, threadId, nextPaths, OPEN_FILES_MAX_THREADS);
    }
  } else {
    touchSetLru(nextPaths, path, OPEN_FILES_MAX_PATHS_PER_THREAD);
    touchMapLru(nextMap, threadId, nextPaths, OPEN_FILES_MAX_THREADS);
  }
  openFiles.set(nextMap);
}

/**
 * The Tab's tools on the right panel's one top bar (beside its close button): the scope (all files, this session's,
 * and overlapping parallel edits when present), how many files, and refresh.
 */
export function ChangesBarTools(props: { thread: Thread }) {
  const threadId = () => props.thread.id;
  const load = () => changesOf(threadId());
  const ready = () => {
    const l = load();
    return l?.status === "ready" && l.changes.state === "ready" ? l.changes : null;
  };
  const conflicts = computed(() => threadConflicts(orchestration(), threadId(), Date.now()));
  const hasOverlaps = () => conflicts().length > 0;
  const scope = () => effectiveChangesScope(changesScopeOf(threadId()), hasOverlaps());
  const items = (): SegmentedItem<ChangesScope>[] =>
    hasOverlaps()
      ? [
          { id: "all", label: t("changes.scopeAllCompact") },
          { id: "thread", label: t("changes.scopeThread") },
          {
            id: "overlap",
            label: t("changes.scopeOverlap"),
            badge: conflicts().length,
            badgeTone: "warning",
            accessibilityLabel: tp(
              "changes.scopeOverlapA11y.one",
              "changes.scopeOverlapA11y.other",
              conflicts().length,
            ),
          },
        ]
      : [
          { id: "all", label: t("changes.scopeAll") },
          { id: "thread", label: t("changes.scopeThread") },
        ];
  const refreshing = () => {
    const l = load();
    return l?.status === "loading" || (l?.status === "ready" && l.manualRefreshing);
  };
  const countText = () => {
    const c = ready();
    if (scope() === "overlap") {
      return c
        ? tp("changes.fileCountRatio.one", "changes.fileCountRatio.other", c.summary.total, {
            mine: conflicts().length,
          })
        : tp("changes.fileCount.one", "changes.fileCount.other", conflicts().length);
    }
    if (!c) return null;
    return scope() === "all"
      ? tp("changes.fileCount.one", "changes.fileCount.other", c.summary.total)
      : tp("changes.fileCountRatio.one", "changes.fileCountRatio.other", c.summary.total, {
          mine: c.summary.mine,
        });
  };
  return (
    <>
      <WorkbenchSegmentedControl
        items={items()}
        value={scope()}
        accessibilityLabel={t("changes.scopeGroup")}
        onChange={(id) => setChangesScope(threadId(), id)}
      />
      <View class="min-w-0 flex-1 flex-row items-center justify-end">
        <If when={countText()}>
          {(label) => <Text class={`min-w-0 line-clamp-1 ${uiText("xs")} tabular-nums text-faint`}>{label()}</Text>}
        </If>
      </View>
      <IconButton
        icon="refresh"
        label={t("changes.refreshChanges")}
        size="xs"
        tooltip
        tooltipPlacement="bottom"
        tooltipAlign="end"
        disabled={refreshing()}
        onPress={() => void refreshChanges(threadId(), "manual")}
      />
    </>
  );
}

/** Under the right panel's top bar (its tools there: `ChangesBarTools`): the files and the notes. */
export function ChangesPanel(props: { thread: Thread }) {
  watchChanges(() => props.thread);
  const threadId = () => props.thread.id;
  const load = () => changesOf(threadId());
  const ready = () => {
    const l = load();
    return l?.status === "ready" && l.changes.state === "ready" ? l.changes : null;
  };
  const conflicts = computed(() => threadConflicts(orchestration(), threadId(), Date.now()));
  const scope = () => effectiveChangesScope(changesScopeOf(threadId()), conflicts().length > 0);
  const shown = computed(() => {
    const changes = ready();
    return changes ? scopeFiles(changes.files, scope()) : [];
  });
  const overlaps = computed(() => overlapEntries(conflicts(), ready()?.files ?? []));
  const conflictPaths = computed(() => new Set(conflicts().map((c) => c.path)));

  return (
    <View class="flex-1">
      <ChangesBody
        thread={props.thread}
        scope={scope()}
        files={shown()}
        overlaps={overlaps()}
        conflictPaths={conflictPaths()}
      />
      <NotesBar threadId={threadId()} />
    </View>
  );
}

/** Loading, no project, not a repository, nothing changed, failed or not allowed, or the files. */
function ChangesBody(props: {
  thread: Thread;
  scope: ChangesScope;
  files: ChangedFile[];
  overlaps: OverlapEntry[];
  conflictPaths: ReadonlySet<string>;
}) {
  const threadId = () => props.thread.id;
  const load = () => changesOf(threadId());
  let list: ListRef | undefined;
  const maxHeight = signal(420);
  // Keep the search field, diff and file heading inside the list viewport, even above the notes bar.
  const resize = (height: number) => maxHeight.set(Math.min(420, Math.max(120, height - 100)));
  const focusedFile = signal<string | null>(null);
  const currentFile = computed(() => {
    const open = openFiles().get(threadId());
    const focused = focusedFile();
    return focused && open?.has(focused) ? focused : open && [...open].at(-1);
  });
  const reveal = (index: number) => list?.scrollToIndex({ index, animated: false });
  return (
    <If
      when={(() => {
        const l = load();
        return l?.status === "ready" ? l : null;
      })()}
      else={
        <If
          when={(() => {
            const l = load();
            return l?.status === "failed" ? l : null;
          })()}
          else={<Hint text={t("common.loading")} class="px-4 py-6 text-center" />}
        >
          {(failed) => (
            <If
              when={!failed().forbidden}
              else={<ErrorState title={t("changes.forbidden")} error={describeFailure(failed().error)} />}
            >
              <ErrorState
                title={t("changes.loadFailed")}
                error={describeFailure(failed().error)}
                onRetry={() => void refreshChanges(threadId(), "manual")}
              />
            </If>
          )}
        </If>
      }
    >
      {(ready) => (
        <View class="flex-1">
          <If when={ready().backgroundError}>
            {(bgError) => (
              <View
                class="flex-row items-center gap-1.5 border-b border-border bg-warning/10 px-3 py-1"
                tooltip={<TooltipText text={describeFailure(bgError().error)} />}
              >
                <Icon name="warning" size={12} class="shrink-0 text-warning" />
                <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs")} text-warning`}>
                  {t("changes.staleResult")}
                </Text>
                <Button
                  label={t("common.retry")}
                  variant="ghost"
                  size="sm"
                  compact
                  disabled={ready().manualRefreshing}
                  onPress={() => void refreshChanges(threadId(), "manual")}
                />
              </View>
            )}
          </If>
          <If
            when={props.scope === "overlap" && props.overlaps.length > 0}
            else={
              <If
                when={(() => {
                  const c = ready().changes;
                  return c.state === "ready" ? c : null;
                })()}
                else={
                  <Hint
                    text={ready().changes.state === "noProject" ? t("changes.noProject") : t("changes.notGitRepo")}
                    class="px-4 py-6 text-center"
                  />
                }
              >
                {(changes) => (
                  <If
                    when={props.files.length > 0}
                    else={
                      <Hint
                        text={
                          props.scope === "thread"
                            ? changes().summary.mine === 0
                              ? t("changes.emptyThread")
                              : t("changes.truncatedList", { shown: changes().files.length, total: changes().total })
                            : t("changes.emptyAll")
                        }
                        class="px-4 py-6 text-center"
                      />
                    }
                  >
                    <List
                      ref={(node) => (list = node)}
                      onLayout={({ bounds }) => resize(bounds.size.height)}
                      each={props.files}
                      keyExtractor={(f) => f.path}
                      estimatedItemSize={rowDensity("list").minHeight + rowDensity("list").inset * 2}
                      class="flex-1"
                      contentStyle={{ paddingVertical: 6 - rowDensity("list").inset }}
                      footer={
                        changes().truncated ? (
                          <Hint
                            text={t("changes.truncatedList", { shown: changes().files.length, total: changes().total })}
                            class={`px-4 py-3 text-center ${uiText("xs")}`}
                          />
                        ) : undefined
                      }
                    >
                      {(file, index) => (
                        <FileRow
                          thread={props.thread}
                          file={file()}
                          conflicted={props.conflictPaths.has(file().path)}
                          current={currentFile() === file().path}
                          activate={() => focusedFile.set(file().path)}
                          maxHeight={maxHeight()}
                          reveal={() => reveal(index())}
                        />
                      )}
                    </List>
                  </If>
                )}
              </If>
            }
          >
            <List
              ref={(node) => (list = node)}
              onLayout={({ bounds }) => resize(bounds.size.height)}
              each={props.overlaps}
              keyExtractor={(entry) => entry.group.path}
              estimatedItemSize={rowDensity("list").minHeight + rowDensity("list").inset * 2 + 24}
              class="flex-1"
              contentStyle={{ paddingVertical: 6 - rowDensity("list").inset }}
            >
              {(entry, index) => (
                <If
                  when={entry().file}
                  else={
                    <OverlapFallbackRow
                      thread={props.thread}
                      group={entry().group}
                      showCleanStatus={(() => {
                        const c = ready().changes;
                        return c.state === "ready" && !c.truncated;
                      })()}
                    />
                  }
                >
                  {(file) => (
                    <FileRow
                      thread={props.thread}
                      file={file()}
                      conflicted
                      overlapOthers={entry().group.others}
                      current={currentFile() === file().path}
                      activate={() => focusedFile.set(file().path)}
                      maxHeight={maxHeight()}
                      reveal={() => reveal(index())}
                    />
                  )}
                </If>
              )}
            </List>
          </If>
        </View>
      )}
    </If>
  );
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

function FileRow(props: {
  current: boolean;
  maxHeight: number;
  activate: () => void;
  reveal: () => void;
  thread: Thread;
  file: ChangedFile;
  conflicted: boolean;
  overlapOthers?: readonly { threadId: string; touchedAt: number }[];
}) {
  const file = () => props.file;
  const menuOpen = signal(false);
  const threadId = () => props.thread.id;
  // Reset per-row menu visibility when `<List>` recycles a cell for a different file path.
  let lastPath = untracked(() => file().path);
  effect(() => {
    const nextPath = file().path;
    if (nextPath === lastPath) return;
    lastPath = nextPath;
    untracked(() => menuOpen.set(false));
  });
  const open = () => isOpen(threadId(), file().path);
  const status = () => CHANGE_STATUS[file().status];
  const others = () => props.overlapOthers ?? otherTouchers(file(), threadId(), orchestration());
  const othersText = () => formatSessions(others());
  const touchersText = () => {
    const all = fileTouchers(file(), orchestration());
    return formatSessions(all.length > 0 ? all : others());
  };
  const counts = () => {
    const f = file();
    return f.binary || f.added === null ? null : { added: f.added, removed: f.removed ?? 0 };
  };
  const label = () =>
    [
      file().path,
      status().label,
      ...(file().binary ? [t("changes.binary")] : []),
      ...(counts() ? [t("changes.diffStatsA11y", { added: counts()!.added, removed: counts()!.removed })] : []),
      ...(props.conflicted
        ? [t("changes.parallelEditTooltip", { others: othersText() })]
        : others().length > 0
          ? [t("changes.modifiedByTooltip", { others: touchersText() })]
          : []),
    ].join(", ");
  return (
    <View class="mx-2" onPressDown={props.activate} onFocusIn={props.activate}>
      <View class="group rounded-lg corner-squircle hover:bg-accent" style={rowDensity("list").style}>
        <View class="flex-row items-start pr-10">
          <BaseButton
            accessibilityLabel={label()}
            expanded={open()}
            onPress={() => toggleFile(threadId(), file().path)}
            class="h-8 w-7 items-center justify-center"
          >
            <Chevron open={open()} size={12} />
          </BaseButton>
          <PressSurface
            accessibilityLabel={label()}
            onPress={(e) => {
              if (!openFile(threadId(), file().path, e, undefined, true)) toggleFile(threadId(), file().path);
            }}
            class={`flex-1 rounded-lg corner-squircle py-[${rowDensity("list").padding}px]`}
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row items-center gap-1.5">
                <Text class={`line-clamp-1 min-w-0 shrink ${uiText("sm")} text-foreground`}>
                  {basename(file().path)}
                </Text>
                <Text class={`${uiText("xs")} ${TONE_CLASS[status().tone]}`}>{status().label}</Text>
                <View class="flex-1" />
                <If when={props.conflicted && !props.overlapOthers}>
                  <View tooltip={<TooltipText text={t("changes.parallelEditTooltip", { others: othersText() })} />}>
                    <Icon name="warning" size={12} class="text-warning" />
                  </View>
                </If>
                <If when={!props.conflicted && !props.overlapOthers && others().length > 0}>
                  <View tooltip={<TooltipText text={t("changes.modifiedByTooltip", { others: touchersText() })} />}>
                    <Icon name="chat" size={12} class="text-faint" />
                  </View>
                </If>
                <If when={file().binary}>
                  <Tag label={t("changes.binary")} />
                </If>
                <If when={counts()}>
                  {(n) => (
                    <View class="flex-row gap-1">
                      <Text class={`${uiText("xs")} tabular-nums text-success`}>{`+${n().added}`}</Text>
                      <Text class={`${uiText("xs")} tabular-nums text-destructive`}>{`−${n().removed}`}</Text>
                    </View>
                  )}
                </If>
              </View>
              <If when={folderOf(file().path) !== "" || file().oldPath !== null}>
                <Text class={`line-clamp-1 ${uiText("xs")} text-faint`}>
                  {file().oldPath !== null
                    ? t("changes.renamedFrom", { oldPath: file().oldPath! })
                    : folderOf(file().path)}
                </Text>
              </If>
            </View>
          </PressSurface>
        </View>
        <If when={props.overlapOthers?.length ? props.overlapOthers : null}>
          {(list) => (
            <View class="pb-1.5 pl-7 pr-3">
              <OverlapSessions others={list()} />
            </View>
          )}
        </If>
        <View
          class={`absolute right-1 top-1 flex-row ${menuOpen() ? "opacity-100" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}
          focusWithinStyle={{ opacity: 1 }}
        >
          <WorkspaceActionMenu
            source={{ surface: "changes_list", workspaceId: props.thread.workspaceId }}
            open={menuOpen()}
            onOpenChange={menuOpen.set}
            path={file().path}
            deleted={file().status === "deleted"}
          />
        </View>
      </View>
      <If when={open()}>
        <View class="mb-2 ml-5 mr-1 mt-0.5">
          <PatchView
            thread={props.thread}
            file={file()}
            current={props.current}
            maxHeight={props.maxHeight}
            onReveal={props.reveal}
          />
        </View>
      </If>
    </View>
  );
}

/** An overlapping file currently absent from the uncommitted Git list (e.g. already committed/reverted or non-Git). */
function OverlapFallbackRow(props: { thread: Thread; group: ConflictGroup; showCleanStatus: boolean }) {
  const menuOpen = signal(false);
  const threadId = () => props.thread.id;
  const path = () => props.group.path;
  let lastPath = untracked(path);
  effect(() => {
    const nextPath = path();
    if (nextPath === lastPath) return;
    lastPath = nextPath;
    untracked(() => menuOpen.set(false));
  });
  const othersText = () =>
    props.group.others
      .map((item) => t("changes.quotedTitle", { title: titleOf(item.threadId) }))
      .join(t("changes.listSeparator"));
  const label = () =>
    [
      path(),
      ...(props.showCleanStatus ? [t("changes.noUncommittedDiff")] : []),
      t("changes.parallelEditTooltip", { others: othersText() }),
    ].join(", ");
  return (
    <View class="mx-2">
      <View class="group rounded-lg corner-squircle hover:bg-accent" style={rowDensity("list").style}>
        <View class="flex-row items-start pr-10">
          <View class="h-8 w-7 items-center justify-center">
            <Icon name="file" size={12} class="text-faint" />
          </View>
          <PressSurface
            accessibilityLabel={label()}
            onPress={(e) => {
              openFile(threadId(), path(), e);
            }}
            class={`flex-1 rounded-lg corner-squircle py-[${rowDensity("list").padding}px]`}
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row items-center gap-1.5">
                <Text class={`line-clamp-1 min-w-0 shrink ${uiText("sm")} text-foreground`}>{basename(path())}</Text>
                <If when={props.showCleanStatus}>
                  <Text class={`${uiText("xs")} text-faint`}>{t("changes.noUncommittedDiff")}</Text>
                </If>
              </View>
              <If when={folderOf(path()) !== ""}>
                <Text class={`line-clamp-1 ${uiText("xs")} text-faint`}>{folderOf(path())}</Text>
              </If>
            </View>
          </PressSurface>
        </View>
        <View class="pb-1.5 pl-7 pr-3">
          <OverlapSessions others={props.group.others} />
        </View>
        <View
          class={`absolute right-1 top-1 flex-row ${menuOpen() ? "opacity-100" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}
          focusWithinStyle={{ opacity: 1 }}
        >
          <WorkspaceActionMenu
            source={{ surface: "changes_list", workspaceId: props.thread.workspaceId }}
            open={menuOpen()}
            onOpenChange={menuOpen.set}
            path={path()}
            deleted={false}
          />
        </View>
      </View>
    </View>
  );
}

function dropNotes(threadId: string, taken: readonly DiffNote[]) {
  noteState.set({ ...noteState(), drafts: clearNotes(noteState().drafts, threadId, taken) });
}

/** Conversations whose notes are being sent. */
const sendingNotes = signal<ReadonlySet<string>>(new Set());

/** The notes waiting for the agent: put into the composer, sent as a message, or cleared. */
export function NotesBar(props: { threadId: string }) {
  const notes = () => notesOf(noteState().drafts, props.threadId);
  // Each action keeps the conversation it started in: switching to another one meanwhile changes nothing of it.
  const insert = () => {
    const threadId = props.threadId;
    const owner = ownerId();
    const target = orchestration().threads.get(threadId);
    if (!owner || !target) return;
    const destination = draftDestination(owner, target);
    const taken = notes();
    insertInComposer(threadId, notesMarkdown(taken));
    dropNotes(threadId, taken);
    // The composer is under the drawer: it goes, so the text shows.
    if (destination) showWorkbenchTab(destination);
    else revealMain();
  };
  const send = async () => {
    const threadId = props.threadId;
    const taken = notes();
    sendingNotes.set(new Set(sendingNotes()).add(threadId));
    try {
      // A failed send keeps the notes (the send says why).
      if (await sendMessage(threadId, notesMarkdown(taken))) dropNotes(threadId, taken);
    } finally {
      const next = new Set(sendingNotes());
      next.delete(threadId);
      sendingNotes.set(next);
    }
  };
  const clear = () => {
    const threadId = props.threadId;
    const before = notes();
    const current = captureChanges(threadId);
    dropNotes(threadId, before);
    showToast(tp("changes.notesCleared.one", "changes.notesCleared.other", before.length), {
      action: {
        label: t("changes.undo"),
        run: () => {
          if (!current()) return;
          noteState.set(restoreNotes(noteState(), threadId, before));
        },
      },
    });
  };
  // Two lines, so the actions keep their full labels in the narrowest panel.
  return (
    <If when={notes().length > 0}>
      <View class="gap-1.5 border-t border-border bg-card px-3 py-2">
        <View class="flex-row items-center gap-2">
          <Text class={`min-w-0 flex-1 ${uiText("xs")} tabular-nums text-muted-foreground`}>
            {tp("changes.notesCount.one", "changes.notesCount.other", notes().length)}
          </Text>
          <Button label={t("changes.clearNotes")} variant="ghost-destructive" onPress={clear} class="min-h-7 px-2" />
        </View>
        <View class="flex-row gap-1.5">
          <Button label={t("changes.insertIntoComposer")} variant="secondary" onPress={insert} class="flex-1 px-2" />
          <Button
            label={t("changes.sendNotes")}
            variant="primary"
            icon="send"
            busy={sendingNotes().has(props.threadId)}
            onPress={() => void send()}
            class="flex-1 px-2"
          />
        </View>
      </View>
    </If>
  );
}

registerManagedCache({
  name: "changes.openFiles",
  estimatedBytes: () => {
    let entries = 0;
    for (const set of untracked(openFiles).values()) entries += set.size;
    return entries * 96;
  },
  onThreadDeleted(threadId) {
    const current = untracked(openFiles);
    if (current.has(threadId)) {
      const next = new Map(current);
      next.delete(threadId);
      openFiles.set(next);
    }
    const sending = untracked(sendingNotes);
    if (sending.has(threadId)) {
      const nextSending = new Set(sending);
      nextSending.delete(threadId);
      sendingNotes.set(nextSending);
    }
  },
  onReset(liveThreadIds) {
    if (!liveThreadIds) {
      openFiles.set(new Map());
      sendingNotes.set(new Set());
      return;
    }
    const current = untracked(openFiles);
    if (current.size > 0) {
      let changed = false;
      const next = new Map(current);
      for (const id of current.keys()) {
        if (!liveThreadIds.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      if (changed) openFiles.set(next);
    }
    const sending = untracked(sendingNotes);
    if (sending.size > 0) {
      let changed = false;
      const nextSending = new Set(sending);
      for (const id of sending) {
        if (!liveThreadIds.has(id)) {
          nextSending.delete(id);
          changed = true;
        }
      }
      if (changed) sendingNotes.set(nextSending);
    }
  },
  onClear() {
    openFiles.set(new Map());
    sendingNotes.set(new Set());
  },
  trim(level) {
    const current = untracked(openFiles);
    if (current.size === 0) return;
    const activeOwner = untracked(ownerId);
    if (level === "critical") {
      const kept =
        activeOwner && current.has(activeOwner) ? new Map([[activeOwner, current.get(activeOwner)!]]) : new Map();
      if (kept.size !== current.size) openFiles.set(kept);
      return;
    }
    if (level === "high" && current.size > 4) {
      const next = new Map<string, ReadonlySet<string>>();
      const entries = [...current.entries()];
      for (const [id, paths] of entries.slice(-4)) next.set(id, paths);
      if (activeOwner && current.has(activeOwner) && !next.has(activeOwner)) {
        next.set(activeOwner, current.get(activeOwner)!);
      }
      if (next.size < current.size) openFiles.set(next);
    }
  },
});
