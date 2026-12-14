// The right panel's "改动" Tab: the project folder's uncommitted files (all, or the
// ones this conversation changed), each opening its diff, parallel edits with other conversations on top, and notes on
// diff lines that go to the agent as one message.
import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, DiffView, type DiffLineRange, Input } from "nsh/base";
import type { ChangedFile, GitFileDiff, Thread } from "@suco/protocol";
import {
  Button,
  Chevron,
  ErrorState,
  Hint,
  HOVER_REVEAL,
  Icon,
  IconButton,
  Tag,
  TooltipText,
} from "../../components/index.ts";
import { compact } from "../../layouts/panels.ts";
import { WorkspaceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { codeFamily, uiEmphasis, uiText } from "../../platform/fonts.ts";
import { connection, describeFailure } from "../../services/host.ts";
import {
  CHANGE_STATUS,
  type ChangesScope,
  diffRows,
  LatestRequests,
  otherTouchers,
  patchLines,
  quoteLines,
  scopeFiles,
  threadConflicts,
} from "../../stores/changes.ts";
import {
  addNote,
  clearNotes,
  type DiffNote,
  editNote,
  noteLocation,
  notesMarkdown,
  notesOf,
  removeNote,
} from "../../stores/diffNotes.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { lineHeight } from "../../stores/typography.ts";
import { drawers, fontSmoothingClass, typography } from "../../stores/ui.ts";
import { insertInComposer } from "../session/Composer.tsx";
import { sendMessage } from "../session/actions.ts";
import { UNTITLED } from "../threads/ThreadList.tsx";
import { changesOf, loadChanges, noteDrafts, watchChanges } from "./data.ts";
import { ConflictList } from "./ConflictNotice.tsx";

const SCOPES: readonly { id: ChangesScope; label: string }[] = [
  { id: "all", label: "全部改动" },
  { id: "thread", label: "本会话" },
];
/** A diff is as tall as its rows up to this, then scrolls inside. */
const DIFF_MAX_HEIGHT = 420;
const TONE_CLASS = {
  neutral: "text-muted-foreground",
  success: "text-success",
  danger: "text-destructive",
  warning: "text-warning",
};

/** Code's size as picked (settings › appearance); rows as the view's own are to its 13pt (20pt). */
const codeSize = () => typography().code.size;
const titleOf = (threadId: string) => orchestration().threads.get(threadId)?.title || UNTITLED;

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
 * The Tab's button in the top bar: the icon with how many files have uncommitted changes, and an amber dot when the
 * conversation has parallel edits. It keeps the conversation's changes read while the conversation shows.
 */
export function ChangesTool(props: { threadId: string; selected: boolean; onPress: () => void }) {
  watchChanges(() => props.threadId);
  const files = () => {
    const load = changesOf(props.threadId);
    return load?.status === "ready" && load.changes.state === "ready" ? load.changes.total : 0;
  };
  const conflicts = computed(() => threadConflicts(orchestration(), props.threadId, Date.now()).length);
  const label = () =>
    [
      "改动",
      ...(files() > 0 ? [`${files()} 个文件`] : []),
      ...(conflicts() > 0 ? [`${conflicts()} 个文件并行修改`] : []),
    ].join("，");
  return (
    <BaseButton
      accessibilityLabel={label()}
      tooltip={<TooltipText text="改动" placement="bottom" align="end" />}
      selected={props.selected}
      onPress={props.onPress}
      class="group h-8 w-8 items-center justify-center rounded-lg hover:bg-accent selected:bg-accent"
    >
      <Icon
        name="diff"
        size={16}
        class="text-muted-foreground group-hover:text-foreground group-selected:text-foreground"
      />
      <If when={conflicts() > 0}>
        <View class="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-warning" />
      </If>
    </BaseButton>
  );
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
  const shownCount = () => {
    const changes = ready();
    return changes ? scopeFiles(changes.files, scope()).length : 0;
  };
  const refreshing = () => {
    const l = load();
    return l?.status === "loading" || (l?.status === "ready" && l.refreshing);
  };
  return (
    <>
      <View class="shrink-0 flex-row rounded-md bg-muted p-0.5" role="radiogroup" accessibilityLabel="范围">
        <Each of={SCOPES}>
          {(s) => (
            <BaseButton
              accessibilityLabel={s().label}
              selected={scope() === s().id}
              onPress={() => scopes.set(new Map(scopes()).set(threadId(), s().id))}
              class="group min-h-6 justify-center rounded px-2.5 selected:bg-card selected:shadow-sm"
            >
              <Text
                class={`${uiText("xs")} text-muted-foreground group-selected:${uiEmphasis()} group-selected:text-foreground`}
              >
                {s().label}
              </Text>
            </BaseButton>
          )}
        </Each>
      </View>
      <View class="min-w-0 flex-1 flex-row items-center justify-end">
        <If when={ready()}>
          {(c) => (
            <Text class={`min-w-0 line-clamp-1 ${uiText("xs")} tabular-nums text-faint`}>
              {scope() === "all" ? `${c().total} 个文件` : `${shownCount()} / ${c().total} 个文件`}
            </Text>
          )}
        </If>
      </View>
      <IconButton
        icon="refresh"
        label="刷新改动"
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
          else={<Hint text="读取中…" class="px-4 py-6 text-center" />}
        >
          {(failed) => (
            <If when={!failed().forbidden} else={<ErrorState title="无权查看这个会话的改动" error={failed().error} />}>
              <ErrorState title="读不到改动" error={failed().error} onRetry={() => void loadChanges(threadId())} />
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
              text={
                ready().changes.state === "noProject"
                  ? "这个会话未关联项目，无法查看改动"
                  : "项目文件夹不是 Git 仓库，无法查看改动"
              }
              class="px-4 py-6 text-center"
            />
          }
        >
          {(changes) => (
            <If
              when={props.files.length > 0}
              else={
                <Hint
                  text={changes().total === 0 ? "没有未提交的改动" : "本会话还没有改过文件"}
                  class="px-4 py-6 text-center"
                />
              }
            >
              <Scroll class="flex-1" contentClass="py-1.5">
                <Each of={props.files} key={(f) => f.path}>
                  {(file) => (
                    <FileRow thread={props.thread} file={file()} conflicted={props.conflictPaths.has(file().path)} />
                  )}
                </Each>
                <If when={changes().truncated}>
                  <Hint
                    text={`只列出前 ${changes().files.length} 个文件，共 ${changes().total} 个`}
                    class={`px-4 py-3 text-center ${uiText("xs")}`}
                  />
                </If>
              </Scroll>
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
  const open = () => isOpen(threadId(), file().path);
  const status = () => CHANGE_STATUS[file().status];
  const others = () => otherTouchers(file(), threadId(), orchestration());
  const othersText = () =>
    others()
      .map((t) => `「${titleOf(t.threadId)}」`)
      .join("、");
  const counts = () => {
    const f = file();
    return f.binary || f.added === null ? null : { added: f.added, removed: f.removed ?? 0 };
  };
  const label = () =>
    [
      file().path,
      status().label,
      ...(file().binary ? ["二进制"] : []),
      ...(counts() ? [`增加 ${counts()!.added} 行，删除 ${counts()!.removed} 行`] : []),
      ...(props.conflicted ? [`并行修改：${othersText()}`] : others().length > 0 ? [`也被${othersText()}修改`] : []),
    ].join("，");
  return (
    <View class="mx-2">
      <View class="group rounded-lg hover:bg-accent">
        <BaseButton
          accessibilityLabel={label()}
          expanded={open()}
          onPress={() => toggleFile(threadId(), file().path)}
          class="flex-row items-start gap-2 rounded-lg py-1.5 pl-2 pr-10"
        >
          <View class="h-5 justify-center">
            <Chevron open={open()} size={12} />
          </View>
          <View class="min-w-0 flex-1 gap-0.5">
            <View class="flex-row items-center gap-1.5">
              <Text class={`line-clamp-1 min-w-0 shrink ${uiText("sm")} text-foreground`}>{basename(file().path)}</Text>
              <Text class={`${uiText("xs")} ${TONE_CLASS[status().tone]}`}>{status().label}</Text>
              <View class="flex-1" />
              <If when={props.conflicted}>
                <View tooltip={<TooltipText text={`并行修改：${othersText()}`} />}>
                  <Icon name="warning" size={12} class="text-warning" />
                </View>
              </If>
              <If when={!props.conflicted && others().length > 0}>
                <View tooltip={<TooltipText text={`也被${othersText()}修改`} />}>
                  <Icon name="chat" size={12} class="text-faint" />
                </View>
              </If>
              <If when={file().binary}>
                <Tag label="二进制" />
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
                {file().oldPath !== null ? `由 ${file().oldPath} 重命名` : folderOf(file().path)}
              </Text>
            </If>
          </View>
        </BaseButton>
        <View
          class={`absolute right-1 top-1 flex-row ${menuOpen() ? "opacity-100" : "opacity-0 group-hover:opacity-100"} ${HOVER_REVEAL}`}
          focusWithinStyle={{ opacity: 1 }}
        >
          <WorkspaceActionMenu
            source={{ surface: "changes_list", workspaceId: props.thread.workspaceId }}
            onOpenChange={menuOpen.set}
            path={file().path}
            deleted={file().status === "deleted"}
          />
        </View>
      </View>
      <If when={open()}>
        <FileDiff thread={props.thread} file={file()} />
      </If>
    </View>
  );
}

type DiffLoad = { status: "loading" } | { status: "ready"; diff: GitFileDiff } | { status: "failed"; error: string };

const diffRequests = new LatestRequests();

/** A note being written: on lines (`start` from 1) or the whole file; `editing`: the note it rewrites. */
interface Draft {
  threadId: string;
  path: string;
  side: "old" | "new" | null;
  start: number | null;
  end: number | null;
  code: string | null;
  editing: string | null;
  body: string;
}

const draft = signal<Draft | null>(null);
const DRAFT_ID = "draft";
let noteCount = 0;

/** One file's diff, read when it opens and again whenever the folder's changes are read again. */
function FileDiff(props: { thread: Thread; file: ChangedFile }) {
  const threadId = () => props.thread.id;
  const path = () => props.file.path;
  const state = signal<DiffLoad>({ status: "loading" });
  const key = () => `${threadId()}\0${path()}`;
  const read = async (quiet: boolean) => {
    const k = untracked(key);
    const ask = diffRequests.next(k);
    if (!quiet || untracked(state).status !== "ready") state.set({ status: "loading" });
    try {
      const diff = await connection.request("git.fileDiff", {
        threadId: untracked(threadId),
        path: untracked(path),
        oldPath: untracked(() => props.file.oldPath),
      });
      if (diffRequests.isLatest(k, ask)) state.set({ status: "ready", diff });
    } catch (error) {
      if (diffRequests.isLatest(k, ask)) state.set({ status: "failed", error: describeFailure(error) });
    }
  };
  // Read again whenever the folder's changes are (a turn ended, `.git` changed, a refresh).
  effect(() => {
    const l = changesOf(threadId());
    const at = l?.status === "ready" ? l.readAt : 0;
    untracked(() => void read(at !== 0 && state().status === "ready"));
  });
  const ready = () => {
    const s = state();
    return s.status === "ready" ? s.diff : null;
  };
  const failed = () => {
    const s = state();
    return s.status === "failed" ? s.error : null;
  };
  const fileNotes = computed(() => notesOf(noteDrafts(), threadId()).filter((n) => n.path === path()));
  const wholeFileNotes = () => fileNotes().filter((n) => n.start === null && draft()?.editing !== n.id);
  const draftHere = () => {
    const d = draft();
    return d && d.threadId === threadId() && d.path === path() ? d : null;
  };
  return (
    <View class="mb-2 ml-5 mr-1 mt-0.5 min-w-0 gap-1.5 overflow-hidden">
      <If when={state().status === "loading"}>
        <Hint text="正在读取改动…" class={uiText("xs")} />
      </If>
      <If when={failed()}>
        {(error) => (
          <View class="flex-row items-center gap-2">
            <Text class={`min-w-0 flex-1 ${uiText("xs")} text-destructive`}>{`读不到这个文件的改动：${error()}`}</Text>
            <Button label="重试" variant="ghost" onPress={() => void read(false)} />
          </View>
        )}
      </If>
      <If when={ready()}>
        {(diff) => (
          <View class="gap-1.5">
            <If when={diff().binary}>
              <Hint text="二进制文件，无法显示内容" class={uiText("xs")} />
            </If>
            <If when={!diff().binary && diff().patch === "" && diff().truncated}>
              <Hint text="改动太大，无法在这里显示，请在编辑器中查看" class={uiText("xs")} />
            </If>
            <If when={!diff().binary && diff().patch === "" && !diff().truncated}>
              <Hint text="这个文件现在没有改动" class={uiText("xs")} />
            </If>
            <If when={!diff().binary && diff().patch !== ""}>
              <PatchView thread={props.thread} path={path()} patch={diff().patch} notes={fileNotes()} />
              <If when={diff().truncated}>
                <Hint text="改动太大，只显示前一部分" class={uiText("xs")} />
              </If>
            </If>
          </View>
        )}
      </If>
      <Each of={wholeFileNotes()} key={(n) => n.id}>
        {(note) => <NoteCard threadId={threadId()} note={note()} />}
      </Each>
      <If
        when={draftHere()?.start === null ? draftHere() : null}
        else={
          <If when={ready()}>
            <BaseButton
              accessibilityLabel="添加批注"
              onPress={() =>
                draft.set({
                  threadId: threadId(),
                  path: path(),
                  side: null,
                  start: null,
                  end: null,
                  code: null,
                  editing: null,
                  body: "",
                })
              }
              class="group -mx-1.5 flex-row items-center gap-1 self-start rounded-md px-1.5 py-0.5 hover:bg-accent"
            >
              <Icon name="plus" size={12} class="text-faint group-hover:text-foreground" />
              <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>添加批注</Text>
            </BaseButton>
          </If>
        }
      >
        <NoteForm threadId={threadId()} />
      </If>
    </View>
  );
}

/** The diff itself (unified, the code's face and size), with notes under their lines and a `+` to add one. */
function PatchView(props: { thread: Thread; path: string; patch: string; notes: readonly DiffNote[] }) {
  const threadId = () => props.thread.id;
  const rowHeight = () => lineHeight(codeSize(), 20 / 13);
  /** As tall as its rows (notes included, once laid out) up to the cap. */
  const measured = signal<number | null>(null);
  const height = () =>
    Math.min(DIFF_MAX_HEIGHT, Math.max(rowHeight() * 2, measured() ?? diffRows(props.patch) * rowHeight() + 4));
  const lines = computed(() => patchLines(props.patch));
  const annotations = () => {
    const list = props.notes
      .filter((n) => n.start !== null && n.side !== null)
      .map((n) => ({ id: n.id, side: n.side!, line: (n.end ?? n.start!) - 1 }));
    const d = draft();
    const here = d !== null && d.threadId === threadId() && d.path === props.path;
    if (here && d.start !== null && d.side !== null && d.editing === null) {
      list.push({ id: DRAFT_ID, side: d.side, line: (d.end ?? d.start) - 1 });
    }
    return list;
  };
  const start = (range: DiffLineRange) => {
    const from = range.start + 1;
    const to = range.end + 1;
    draft.set({
      threadId: threadId(),
      path: props.path,
      side: range.side,
      start: from,
      end: to,
      code: quoteLines(lines(), range.side, from, to),
      editing: null,
      body: "",
    });
  };
  return (
    <DiffView
      patch={props.patch}
      layout="unified"
      fontFamily={codeFamily()}
      fontSize={codeSize()}
      lineHeight={rowHeight()}
      annotations={annotations()}
      renderAnnotation={(a) => (
        <If
          when={a.id === DRAFT_ID || draft()?.editing === a.id}
          else={
            <If when={props.notes.find((n) => n.id === a.id)}>
              {(note) => <NoteCard threadId={threadId()} note={note()} inline />}
            </If>
          }
        >
          <NoteForm threadId={threadId()} inline />
        </If>
      )}
      renderAddAnnotation={(range) => (
        <BaseButton
          accessibilityLabel="添加批注"
          tooltip={<TooltipText text="添加批注" />}
          onPress={() => start(range)}
          class="h-4 w-4 items-center justify-center rounded bg-primary"
        >
          <Icon name="plus" size={12} class="text-primary-foreground" />
        </BaseButton>
      )}
      onScroll={({ contentSize }) => measured.set(contentSize.height + 2)}
      class={`w-full min-w-0 self-stretch overflow-hidden rounded-lg border border-border font-[${typography().code.weight}] ${fontSmoothingClass()}`}
      style={{ height: height() }}
    />
  );
}

/** A note as written, with editing and removing it. */
function NoteCard(props: { threadId: string; note: DiffNote; inline?: boolean }) {
  return (
    <View
      class={`flex-row items-start gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 ${props.inline ? "mx-2 my-1" : ""}`}
    >
      <Icon name="chat" size={12} class="mt-0.5 text-muted-foreground" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`${uiText("xs")} text-faint`}>{noteLocation(props.note)}</Text>
        <View selectable>
          <Text class={`${uiText(13)} text-foreground`}>{props.note.body}</Text>
        </View>
      </View>
      <IconButton
        icon="edit"
        label="编辑批注"
        size="xs"
        tooltip
        onPress={() =>
          draft.set({
            threadId: props.threadId,
            path: props.note.path,
            side: props.note.side,
            start: props.note.start,
            end: props.note.end,
            code: props.note.code,
            editing: props.note.id,
            body: props.note.body,
          })
        }
      />
      <IconButton
        icon="trash"
        label="删除批注"
        size="xs"
        tooltip
        onPress={() => noteDrafts.set(removeNote(noteDrafts(), props.threadId, props.note.id))}
      />
    </View>
  );
}

/** Writing a note, or rewriting one; saved with words only. */
function NoteForm(props: { threadId: string; inline?: boolean }) {
  const save = () => {
    const d = draft();
    if (!d || d.body.trim() === "") return;
    if (d.editing !== null) noteDrafts.set(editNote(noteDrafts(), props.threadId, d.editing, d.body));
    else {
      const { editing: _editing, threadId: _thread, ...note } = d;
      noteDrafts.set(addNote(noteDrafts(), props.threadId, { ...note, id: `note-${++noteCount}` }));
    }
    draft.set(null);
  };
  return (
    <If when={draft()}>
      {(d) => (
        <View class={`gap-1.5 rounded-md border border-border bg-card p-2 ${props.inline ? "mx-2 my-1" : ""}`}>
          <Text class={`${uiText("xs")} text-faint`}>
            {d().start === null ? "整个文件" : noteLocation({ ...d(), id: "", body: "" })}
          </Text>
          <Input
            accessibilityLabel="批注内容"
            placeholder="写下要 Agent 注意或修改的地方"
            value={d().body}
            multiline
            autoFocus
            onChange={({ value }) => {
              const current = draft();
              if (current) draft.set({ ...current, body: value });
            }}
            class={`min-h-14 rounded-md border border-input bg-background px-2 py-1.5 ${uiText(13)} text-foreground`}
          />
          <View class="flex-row justify-end gap-1.5">
            <Button label="取消" variant="secondary" onPress={() => draft.set(null)} />
            <Button label="保存" variant="primary" disabled={d().body.trim() === ""} onPress={save} />
          </View>
        </View>
      )}
    </If>
  );
}

/** The notes a message took (inserted or sent) leave the conversation's drafts; any written since stay. */
function dropNotes(threadId: string, taken: readonly DiffNote[]) {
  noteDrafts.set(
    clearNotes(
      noteDrafts(),
      threadId,
      taken.map((n) => n.id),
    ),
  );
}

/** Conversations whose notes are being sent. */
const sendingNotes = signal<ReadonlySet<string>>(new Set());

/** The notes waiting for the agent: put into the composer, sent as a message, or cleared. */
function NotesBar(props: { threadId: string }) {
  const notes = () => notesOf(noteDrafts(), props.threadId);
  // Each action keeps the conversation it started in: switching to another one meanwhile changes nothing of it.
  const insert = () => {
    const threadId = props.threadId;
    const taken = notes();
    insertInComposer(threadId, notesMarkdown(taken));
    dropNotes(threadId, taken);
    // The composer is under the drawer: it goes, so the text shows.
    if (compact()) drawers.set({ ...drawers(), right: false });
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
    noteDrafts.set(clearNotes(noteDrafts(), threadId));
    showToast(`已清空 ${before.length} 条批注`, {
      action: {
        label: "撤销",
        run: () => {
          let drafts = noteDrafts();
          for (const note of before) drafts = addNote(drafts, threadId, note);
          noteDrafts.set(drafts);
        },
      },
    });
  };
  // Two lines, so the actions keep their full labels in the narrowest panel.
  return (
    <If when={notes().length > 0}>
      <View class="gap-1.5 border-t border-border bg-card px-3 py-2">
        <View class="flex-row items-center gap-2">
          <Text
            class={`min-w-0 flex-1 ${uiText("xs")} tabular-nums text-muted-foreground`}
          >{`${notes().length} 条批注`}</Text>
          <Button label="清空批注" variant="ghost-destructive" onPress={clear} class="min-h-7 px-2" />
        </View>
        <View class="flex-row gap-1.5">
          <Button label="插入输入框" variant="secondary" onPress={insert} class="flex-1 px-2" />
          <Button
            label="发送批注"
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
  draft.set(null);
  sendingNotes.set(new Set());
});
