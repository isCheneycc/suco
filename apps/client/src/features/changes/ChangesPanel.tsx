// The right panel's "改动" Tab: the project folder's uncommitted files (all, or the
// ones this conversation changed), each opening its diff, parallel edits with other conversations on top, and notes on
// diff lines that go to the agent as one message.
import { computed, effect, List, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { ChangedFile, Thread } from "@suco/protocol";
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
import { draftDestination } from "../../stores/workbench.ts";
import { ownerId } from "../../stores/workbenchState.ts";
import { revealMain, showWorkbenchTab } from "../../layouts/panels.ts";
import { WorkspaceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { uiEmphasis, uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { describeFailure } from "../../services/host.ts";
import { PatchView } from "./PatchView.tsx";
import { CHANGE_STATUS, type ChangesScope, otherTouchers, scopeFiles, threadConflicts } from "../../stores/changes.ts";
import { restoreNotes, clearNotes, type DiffNote, notesMarkdown, notesOf } from "../../stores/diffNotes.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import { rowDensity } from "../../stores/ui.ts";
import { showToast } from "../../stores/toast.ts";
import { insertInComposer } from "../session/Composer.tsx";
import { sendMessage } from "../session/actions.ts";
import { untitledSession } from "../../stores/sidebarModel.ts";
import { captureChanges, changesOf, loadChanges, noteState, watchChanges } from "./data.ts";
import { ConflictList } from "./ConflictNotice.tsx";

const SCOPES: readonly { id: ChangesScope; labelKey: "changes.scopeAll" | "changes.scopeThread" }[] = [
  { id: "all", labelKey: "changes.scopeAll" },
  { id: "thread", labelKey: "changes.scopeThread" },
];
const TONE_CLASS = {
  neutral: "text-muted-foreground",
  success: "text-success",
  danger: "text-destructive",
  warning: "text-warning",
};

const titleOf = (threadId: string) => orchestration().threads.get(threadId)?.title || untitledSession();

// Kept while the panel shows other conversations or Tabs (going there and back keeps what was open).
const scopes = signal<ReadonlyMap<string, ChangesScope>>(new Map());
const openFiles = signal<ReadonlyMap<string, ReadonlySet<string>>>(new Map());

const scopeOf = (threadId: string) => scopes().get(threadId) ?? "all";
const isOpen = (threadId: string, path: string) => openFiles().get(threadId)?.has(path) ?? false;
function toggleFile(threadId: string, path: string) {
  const next = new Set(openFiles().get(threadId) ?? []);
  if (!next.delete(path)) next.add(path);
  openFiles.set(new Map(openFiles()).set(threadId, next));
}

/**
 * The Tab's tools on the right panel's one top bar (beside its close button): the scope (all files, or the ones this
 * conversation changed), how many files, and refresh.
 */
export function ChangesBarTools(props: { thread: Thread }) {
  const threadId = () => props.thread.id;
  const load = () => changesOf(threadId());
  const ready = () => {
    const l = load();
    return l?.status === "ready" && l.changes.state === "ready" ? l.changes : null;
  };
  const scope = () => scopeOf(threadId());
  const refreshing = () => {
    const l = load();
    return l?.status === "loading" || (l?.status === "ready" && l.refreshing);
  };
  return (
    <>
      <View
        class="shrink-0 flex-row rounded-md bg-muted p-0.5"
        role="radiogroup"
        accessibilityLabel={t("changes.scopeGroup")}
      >
        <Each of={SCOPES}>
          {(s) => (
            <BaseButton
              accessibilityLabel={t(s().labelKey)}
              selected={scope() === s().id}
              onPress={() => scopes.set(new Map(scopes()).set(threadId(), s().id))}
              class="group min-h-6 justify-center rounded px-2.5 selected:bg-card selected:shadow-sm"
            >
              <Text
                class={`${uiText("xs")} text-muted-foreground group-selected:${uiEmphasis()} group-selected:text-foreground`}
              >
                {t(s().labelKey)}
              </Text>
            </BaseButton>
          )}
        </Each>
      </View>
      <View class="min-w-0 flex-1 flex-row items-center justify-end">
        <If when={ready()}>
          {(c) => (
            <Text class={`min-w-0 line-clamp-1 ${uiText("xs")} tabular-nums text-faint`}>
              {scope() === "all"
                ? tp("changes.fileCount.one", "changes.fileCount.other", c().summary.total)
                : tp("changes.fileCountRatio.one", "changes.fileCountRatio.other", c().summary.total, {
                    mine: c().summary.mine,
                  })}
            </Text>
          )}
        </If>
      </View>
      <IconButton
        icon="refresh"
        label={t("changes.refreshChanges")}
        size="sm"
        tooltip
        tooltipPlacement="bottom"
        tooltipAlign="end"
        disabled={refreshing()}
        onPress={() => void loadChanges(threadId(), true)}
      />
    </>
  );
}

/** Under the right panel's top bar (its tools there: `ChangesBarTools`): parallel edits, the files, the notes. */
export function ChangesPanel(props: { thread: Thread }) {
  watchChanges(() => props.thread);
  const threadId = () => props.thread.id;
  const load = () => changesOf(threadId());
  const ready = () => {
    const l = load();
    return l?.status === "ready" && l.changes.state === "ready" ? l.changes : null;
  };
  const scope = () => scopeOf(threadId());
  const shown = computed(() => {
    const changes = ready();
    return changes ? scopeFiles(changes.files, scope()) : [];
  });
  const conflicts = computed(() => threadConflicts(orchestration(), threadId(), Date.now()));
  const conflictPaths = computed(() => new Set(conflicts().map((c) => c.path)));

  return (
    <View class="flex-1">
      <If when={conflicts().length > 0}>
        <ConflictList threadId={threadId()} groups={conflicts()} />
      </If>
      <ChangesBody thread={props.thread} files={shown()} conflictPaths={conflictPaths()} />
      <NotesBar threadId={threadId()} />
    </View>
  );
}

/** Loading, no project, not a repository, nothing changed, failed or not allowed, or the files. */
function ChangesBody(props: { thread: Thread; files: ChangedFile[]; conflictPaths: ReadonlySet<string> }) {
  const threadId = () => props.thread.id;
  const load = () => changesOf(threadId());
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
                onRetry={() => void loadChanges(threadId())}
              />
            </If>
          )}
        </If>
      }
    >
      {(ready) => (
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
                    changes().total === 0
                      ? t("changes.emptyAll")
                      : changes().summary.mine === 0
                        ? t("changes.emptyThread")
                        : t("changes.truncatedList", { shown: changes().files.length, total: changes().total })
                  }
                  class="px-4 py-6 text-center"
                />
              }
            >
              <List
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
                {(file) => (
                  <FileRow thread={props.thread} file={file()} conflicted={props.conflictPaths.has(file().path)} />
                )}
              </List>
            </If>
          )}
        </If>
      )}
    </If>
  );
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

function FileRow(props: { thread: Thread; file: ChangedFile; conflicted: boolean }) {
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
  const others = () => otherTouchers(file(), threadId(), orchestration());
  const othersText = () =>
    others()
      .map((item) => t("changes.quotedTitle", { title: titleOf(item.threadId) }))
      .join(t("changes.listSeparator"));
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
          ? [t("changes.alsoModifiedTooltip", { others: othersText() })]
          : []),
    ].join(", ");
  return (
    <View class="mx-2">
      <View class="group rounded-lg hover:bg-accent" style={rowDensity("list").style}>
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
            class={`flex-1 rounded-lg py-[${rowDensity("list").padding}px]`}
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row items-center gap-1.5">
                <Text class={`line-clamp-1 min-w-0 shrink ${uiText("sm")} text-foreground`}>
                  {basename(file().path)}
                </Text>
                <Text class={`${uiText("xs")} ${TONE_CLASS[status().tone]}`}>{status().label}</Text>
                <View class="flex-1" />
                <If when={props.conflicted}>
                  <View tooltip={<TooltipText text={t("changes.parallelEditTooltip", { others: othersText() })} />}>
                    <Icon name="warning" size={12} class="text-warning" />
                  </View>
                </If>
                <If when={!props.conflicted && others().length > 0}>
                  <View tooltip={<TooltipText text={t("changes.alsoModifiedTooltip", { others: othersText() })} />}>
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
          <PatchView thread={props.thread} file={file()} />
        </View>
      </If>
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

deviceCache.onClear(() => {
  scopes.set(new Map());
  openFiles.set(new Map());
  sendingNotes.set(new Set());
});
